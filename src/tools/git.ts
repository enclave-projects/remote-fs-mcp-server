// Git tools (F-2).
//
// All ops run inside an absolute repo dir (assertRemotePath).
// Read-only members: git_status, git_log, git_diff, git_branch.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SSHClientManager } from "../ssh-client.js";
import { fail, structured, shArg, fmtExec } from "../utils.js";
import { assertRemotePath } from "../path-guard.js";

const REPO_DIR = z.string().describe("Absolute remote path of the git repository");

export function registerGitTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── git_status ────────────────────────────────────────────────────────────

  const fileEntrySchema = z.object({
    path: z.string(),
    status: z.string().describe("Two-char porcelain status code"),
  });

  server.registerTool(
    "git_status",
    {
      title: "git status",
      description:
        "Branch, ahead/behind, dirty file list, all in one. Uses porcelain v1 output.\n\n" +
        "Example response:\n" +
        '  { branch:"main", ahead:0, behind:0, clean:false,\n' +
        '    files:[{path:"src/foo.ts", status:" M"}, {path:"new.txt", status:"??"}] }',
      inputSchema: z.object({ repoDir: REPO_DIR }),
      outputSchema: z.object({
        branch: z.string().optional(),
        upstream: z.string().optional(),
        ahead: z.number(),
        behind: z.number(),
        clean: z.boolean(),
        files: z.array(fileEntrySchema),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ repoDir }) => {
      try {
        const safe = assertRemotePath(repoDir, "repoDir");
        const cmd = `cd ${shArg(safe)} && git status --branch --porcelain=v1 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 15_000, maxBytes: 1 * 1024 * 1024 });
        if (!res.success) {
          return fail(new Error(`git status failed: ${fmtExec(res)}`), { tool: "git_status" });
        }
        const lines = res.stdout.split("\n");
        const headLine = lines[0] ?? "";
        // Parse "## main...origin/main [ahead 1, behind 2]"
        let branch: string | undefined;
        let upstream: string | undefined;
        let ahead = 0;
        let behind = 0;
        const headMatch = headLine.match(/^## ([^.\s]+)(?:\.\.\.([^\s]+))?(?:\s\[(.+)\])?/);
        if (headMatch) {
          branch = headMatch[1];
          upstream = headMatch[2];
          const ab = headMatch[3] ?? "";
          const aMatch = ab.match(/ahead (\d+)/);
          const bMatch = ab.match(/behind (\d+)/);
          if (aMatch) ahead = parseInt(aMatch[1], 10);
          if (bMatch) behind = parseInt(bMatch[1], 10);
        }
        const files = lines
          .slice(1)
          .filter(Boolean)
          .map((l) => ({ status: l.slice(0, 2), path: l.slice(3) }));
        const summary = {
          branch,
          upstream,
          ahead,
          behind,
          clean: files.length === 0,
          files,
        };
        const text = [
          `branch: ${branch ?? "(detached)"}${upstream ? ` → ${upstream}` : ""}`,
          `ahead: ${ahead}, behind: ${behind}`,
          summary.clean ? "clean working tree" : `${files.length} file(s) changed`,
          ...files.slice(0, 50).map((f) => `  ${f.status}  ${f.path}`),
          files.length > 50 ? `  …and ${files.length - 50} more` : null,
        ]
          .filter(Boolean)
          .join("\n");
        return structured(text, summary);
      } catch (e) {
        return fail(e, { tool: "git_status" });
      }
    },
  );

  // ─── git_log ───────────────────────────────────────────────────────────────

  server.registerTool(
    "git_log",
    {
      title: "git log",
      description: "Recent commits as structured JSON. Default 20 entries.",
      inputSchema: z.object({
        repoDir: REPO_DIR,
        limit: z.number().int().min(1).max(500).default(20),
        path: z.string().optional().describe("Restrict to a path"),
        since: z.string().optional().describe("e.g. '2.weeks.ago'"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ repoDir, limit, path: pathArg, since }) => {
      try {
        const safe = assertRemotePath(repoDir, "repoDir");
        // Use a unit separator field delimiter unlikely to appear in commit messages.
        const FS = "\x1f";
        const RS = "\x1e";
        const fmt = `%H${FS}%an${FS}%ae${FS}%aI${FS}%s${RS}`;
        const args = ["log", `--pretty=format:${fmt}`, `-n`, String(limit)];
        if (since) args.push(`--since=${shArg(since)}`);
        if (pathArg) args.push("--", shArg(pathArg));
        const cmd = `cd ${shArg(safe)} && git ${args.join(" ")} 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 20_000, maxBytes: 4 * 1024 * 1024 });
        if (!res.success) {
          return fail(new Error(`git log failed: ${fmtExec(res)}`), { tool: "git_log" });
        }
        const commits = res.stdout
          .split(RS)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((s) => {
            const parts = s.split(FS);
            return {
              sha: parts[0] ?? "",
              author: parts[1] ?? "",
              email: parts[2] ?? "",
              date: parts[3] ?? "",
              subject: parts[4] ?? "",
            };
          });
        const text = commits
          .map((c) => `${c.sha.slice(0, 8)}  ${c.date.slice(0, 10)}  ${c.author}  ${c.subject}`)
          .join("\n");
        return structured(text || "(no commits)", { commits, count: commits.length });
      } catch (e) {
        return fail(e, { tool: "git_log" });
      }
    },
  );

  // ─── git_diff ──────────────────────────────────────────────────────────────

  server.registerTool(
    "git_diff",
    {
      title: "git diff",
      description:
        "Unified diff for current changes.\n" +
        "• mode='unstaged' (default): working tree vs index.\n" +
        "• mode='staged': index vs HEAD.\n" +
        "• mode='range': diff between two refs (set 'from' and 'to').",
      inputSchema: z.object({
        repoDir: REPO_DIR,
        mode: z.enum(["unstaged", "staged", "range"]).default("unstaged"),
        from: z.string().regex(/^[A-Za-z0-9._/-]+$/).optional(),
        to: z.string().regex(/^[A-Za-z0-9._/-]+$/).optional(),
        path: z.string().optional(),
        statOnly: z.boolean().default(false).describe("--stat instead of full diff"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ repoDir, mode, from, to, path: pathArg, statOnly }) => {
      try {
        const safe = assertRemotePath(repoDir, "repoDir");
        const args = ["diff"];
        if (statOnly) args.push("--stat");
        if (mode === "staged") args.push("--cached");
        else if (mode === "range") {
          if (!from || !to) {
            return fail(new Error("mode='range' requires both 'from' and 'to'"), {
              tool: "git_diff",
            });
          }
          args.push(`${shArg(from)}...${shArg(to)}`);
        }
        if (pathArg) args.push("--", shArg(pathArg));
        const cmd = `cd ${shArg(safe)} && git ${args.join(" ")} 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 });
        if (!res.success && !res.stdout) {
          return fail(new Error(`git diff failed: ${fmtExec(res)}`), { tool: "git_diff" });
        }
        return structured(res.stdout || "(no diff)", {
          mode,
          truncated: res.truncated ?? false,
          empty: !res.stdout,
        });
      } catch (e) {
        return fail(e, { tool: "git_diff" });
      }
    },
  );

  // ─── git_branch ────────────────────────────────────────────────────────────

  server.registerTool(
    "git_branch",
    {
      title: "git branch list",
      description: "List local + remote branches with current marker.",
      inputSchema: z.object({
        repoDir: REPO_DIR,
        all: z.boolean().default(false).describe("Include remote branches"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ repoDir, all }) => {
      try {
        const safe = assertRemotePath(repoDir, "repoDir");
        const cmd = `cd ${shArg(safe)} && git branch ${all ? "-a" : ""} --no-color 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 10_000, maxBytes: 256 * 1024 });
        if (!res.success) {
          return fail(new Error(`git branch failed: ${fmtExec(res)}`), { tool: "git_branch" });
        }
        const branches = res.stdout
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => {
            const current = l.startsWith("* ");
            return { name: l.replace(/^\*\s+/, ""), current };
          });
        return structured(
          branches.map((b) => `${b.current ? "* " : "  "}${b.name}`).join("\n"),
          { branches, current: branches.find((b) => b.current)?.name },
        );
      } catch (e) {
        return fail(e, { tool: "git_branch" });
      }
    },
  );

  // ─── git_pull ──────────────────────────────────────────────────────────────

  server.registerTool(
    "git_pull",
    {
      title: "git pull",
      description: "Run `git pull` (optionally on a specific branch).",
      inputSchema: z.object({
        repoDir: REPO_DIR,
        remote: z.string().regex(/^[A-Za-z0-9._/-]+$/).default("origin"),
        branch: z.string().regex(/^[A-Za-z0-9._/-]+$/).optional(),
        rebase: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ repoDir, remote, branch, rebase }) => {
      try {
        const safe = assertRemotePath(repoDir, "repoDir");
        const args = ["pull"];
        if (rebase) args.push("--rebase");
        args.push(shArg(remote));
        if (branch) args.push(shArg(branch));
        const cmd = `cd ${shArg(safe)} && git ${args.join(" ")} 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 60_000, maxBytes: 1 * 1024 * 1024 });
        return structured(fmtExec(res), {
          repoDir: safe,
          success: res.success,
          stdout: res.stdout,
          stderr: res.stderr,
        });
      } catch (e) {
        return fail(e, { tool: "git_pull" });
      }
    },
  );

  // ─── git_clone ─────────────────────────────────────────────────────────────

  server.registerTool(
    "git_clone",
    {
      title: "git clone",
      description: "Clone a repo into an absolute remote directory.",
      inputSchema: z.object({
        repoUrl: z
          .string()
          .min(1)
          .regex(/^[A-Za-z0-9@:._/+\-~]+$/, "Invalid characters in repoUrl")
          .describe("Git URL (https or ssh)"),
        destDir: z.string().describe("Absolute target directory"),
        branch: z.string().regex(/^[A-Za-z0-9._/-]+$/).optional(),
        depth: z.number().int().min(1).max(10_000).optional(),
        recursive: z.boolean().default(false).describe("Recurse submodules"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ repoUrl, destDir, branch, depth, recursive }) => {
      try {
        const safeDest = assertRemotePath(destDir, "destDir");
        const args = ["clone"];
        if (branch) args.push("-b", shArg(branch));
        if (depth) args.push("--depth", String(depth));
        if (recursive) args.push("--recurse-submodules");
        args.push(shArg(repoUrl), shArg(safeDest));
        const cmd = `git ${args.join(" ")} 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 300_000, maxBytes: 2 * 1024 * 1024 });
        return structured(fmtExec(res), {
          destDir: safeDest,
          success: res.success,
          stdout: res.stdout,
          stderr: res.stderr,
        });
      } catch (e) {
        return fail(e, { tool: "git_clone" });
      }
    },
  );
}
