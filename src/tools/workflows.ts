// Workflow tools (T-6).
//
// Multi-step ops collapsed into a single tool call. Each one orchestrates
// SSH exec + SFTP transfer + path-guarded writes + progress notifications.
//
// Workflows live here (rather than mixing into existing tool files) to make
// them discoverable as "high-level" operations and keep their input/output
// schemas explicit.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";
import type { SSHClientManager } from "../ssh-client.js";
import { fail, structured, shArg, redact, fmtExec } from "../utils.js";
import { assertLocalPath, assertRemotePath } from "../path-guard.js";
import { makeThrottledProgress } from "../progress.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function buildNginxConfig(opts: {
  serverName: string;
  port: number;
  root: string;
  https: boolean;
  certPath?: string;
  keyPath?: string;
}): string {
  const lines: string[] = [];
  lines.push("server {");
  if (opts.https) {
    lines.push(`    listen ${opts.port} ssl;`);
    lines.push(`    listen [::]:${opts.port} ssl;`);
    if (opts.certPath) lines.push(`    ssl_certificate ${opts.certPath};`);
    if (opts.keyPath) lines.push(`    ssl_certificate_key ${opts.keyPath};`);
  } else {
    lines.push(`    listen ${opts.port};`);
    lines.push(`    listen [::]:${opts.port};`);
  }
  lines.push(`    server_name ${opts.serverName};`);
  lines.push(`    root ${opts.root};`);
  lines.push(`    index index.html index.htm;`);
  lines.push("");
  lines.push("    location / {");
  lines.push("        try_files $uri $uri/ =404;");
  lines.push("    }");
  lines.push("}");
  return lines.join("\n") + "\n";
}

function sudoWrap(cmd: string, password?: string): { wrapped: string; usePty: boolean } {
  if (password) {
    return { wrapped: `sudo -S -k -p '' ${cmd}`, usePty: true };
  }
  return { wrapped: `sudo -n ${cmd}`, usePty: false };
}

// ─── Registration ─────────────────────────────────────────────────────────────

export function registerWorkflowTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── deploy_static_site ────────────────────────────────────────────────────

  server.registerTool(
    "deploy_static_site",
    {
      title: "Deploy Static Site",
      description:
        "Single-call deploy: upload a local directory to the remote, optionally write an nginx " +
        "site config, optionally validate + reload nginx. Replaces the typical 6-step LLM flow " +
        "(upload + write conf + symlink + nginx -t + reload) with one round-trip.\n\n" +
        "Examples:\n" +
        "• Minimal:           { localDir:'./dist', remoteRoot:'/var/www/app' }\n" +
        "• With nginx config: { localDir:'./dist', remoteRoot:'/var/www/app',\n" +
        "                       nginxSite:{ serverName:'app.example.com', port:80,\n" +
        "                                   configPath:'/etc/nginx/sites-available/app',\n" +
        "                                   enableLink:'/etc/nginx/sites-enabled/app' },\n" +
        "                       sudoPassword:'…', reload:true }",
      inputSchema: z.object({
        localDir: z.string().describe("Absolute local directory to upload"),
        remoteRoot: z.string().describe("Absolute remote destination directory"),
        ignore: z.array(z.string()).default(["node_modules", ".git", ".env"]).describe("Paths to skip"),
        nginxSite: z
          .object({
            serverName: z.string().describe("Nginx server_name"),
            port: z.number().int().min(1).max(65535).default(80),
            configPath: z.string().describe("Where to write the site config (e.g. /etc/nginx/sites-available/app)"),
            enableLink: z.string().optional().describe("Symlink path under sites-enabled"),
            https: z.boolean().default(false),
            certPath: z.string().optional(),
            keyPath: z.string().optional(),
          })
          .optional(),
        reload: z.boolean().default(true).describe("Run `nginx -t` then `systemctl reload nginx` after deploy"),
        sudoPassword: z.string().optional().describe("Password for sudo if reload/config writes need it"),
        dryRun: z.boolean().default(false).describe("Plan only — no upload, no nginx changes"),
      }),
      outputSchema: z.object({
        filesUploaded: z.number(),
        bytesTransferred: z.number(),
        nginxConfigured: z.boolean(),
        nginxReloaded: z.boolean(),
        durationMs: z.number(),
        warnings: z.array(z.string()),
        dryRun: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ localDir, remoteRoot, ignore, nginxSite, reload, sudoPassword, dryRun }, extra) => {
      const start = Date.now();
      const warnings: string[] = [];
      try {
        const safeLocal = assertLocalPath(localDir, "localDir");
        const safeRemote = assertRemotePath(remoteRoot, "remoteRoot");
        if (!fs.existsSync(safeLocal)) {
          return fail(new Error(`Local directory not found: ${safeLocal}`), { tool: "deploy_static_site" });
        }

        // Plan: count files + bytes
        let plannedFiles = 0;
        let plannedBytes = 0;
        const dryWalk = (lDir: string): void => {
          for (const entry of fs.readdirSync(lDir, { withFileTypes: true })) {
            const lPath = path.join(lDir, entry.name);
            const rel = path.relative(safeLocal, lPath);
            if (ignore.some((pat) => rel.includes(pat))) continue;
            try {
              const stat = fs.lstatSync(lPath);
              if (stat.isDirectory()) dryWalk(lPath);
              else if (stat.isFile()) {
                plannedFiles += 1;
                plannedBytes += stat.size;
              }
            } catch { /* skip */ }
          }
        };
        dryWalk(safeLocal);

        if (dryRun) {
          const lines: string[] = [
            `DRY RUN — would upload ${plannedFiles} files (${plannedBytes} bytes) to ${safeRemote}`,
          ];
          if (nginxSite) {
            lines.push(`would write nginx config to ${nginxSite.configPath}`);
            if (nginxSite.enableLink) lines.push(`would symlink to ${nginxSite.enableLink}`);
          }
          if (reload) lines.push(`would run \`nginx -t\` and \`systemctl reload nginx\``);
          return structured(lines.join("\n"), {
            filesUploaded: 0,
            bytesTransferred: 0,
            nginxConfigured: false,
            nginxReloaded: false,
            durationMs: Date.now() - start,
            warnings,
            dryRun: true,
          });
        }

        // Actual deploy
        const reportProgress = makeThrottledProgress(extra as Parameters<typeof makeThrottledProgress>[0]);
        reportProgress(0, plannedFiles, "starting upload");

        const sftp = await ssh.getSftp();
        const ensureDir = async (dir: string): Promise<void> => {
          if (dir === "/" || dir === "") return;
          try {
            const s = await new Promise<unknown>((res, rej) => {
              sftp.stat(dir, (err, st) => (err ? rej(err) : res(st)));
            }).then((st) => (st as { isDirectory: () => boolean }).isDirectory()).catch(() => false);
            if (s) return;
          } catch { /* fallthrough */ }
          await ensureDir(path.posix.dirname(dir));
          await new Promise<void>((res) => sftp.mkdir(dir, () => res()));
        };

        await ensureDir(safeRemote);

        let fileCount = 0;
        let byteCount = 0;
        const walk = async (lDir: string, rDir: string): Promise<void> => {
          for (const entry of fs.readdirSync(lDir, { withFileTypes: true })) {
            const lPath = path.join(lDir, entry.name);
            const rPath = path.posix.join(rDir, entry.name);
            const rel = path.relative(safeLocal, lPath);
            if (ignore.some((pat) => rel.includes(pat))) continue;
            const stat = fs.lstatSync(lPath);
            if (stat.isDirectory()) {
              await ensureDir(rPath);
              await walk(lPath, rPath);
            } else if (stat.isFile()) {
              await new Promise<void>((res, rej) => {
                sftp.fastPut(lPath, rPath, (err) => (err ? rej(err) : res()));
              });
              fileCount += 1;
              byteCount += stat.size;
              reportProgress(fileCount, plannedFiles, `${fileCount}/${plannedFiles} files`);
            }
          }
        };
        await walk(safeLocal, safeRemote);

        // Nginx config
        let nginxConfigured = false;
        let nginxReloaded = false;
        if (nginxSite) {
          const safeConfPath = assertRemotePath(nginxSite.configPath, "nginxSite.configPath");
          const conf = buildNginxConfig({
            serverName: nginxSite.serverName,
            port: nginxSite.port,
            root: safeRemote,
            https: nginxSite.https,
            certPath: nginxSite.certPath,
            keyPath: nginxSite.keyPath,
          });
          // Write via tee-with-sudo for protected paths.
          const { wrapped, usePty } = sudoWrap(`tee ${shArg(safeConfPath)} > /dev/null`, sudoPassword);
          const writeRes = await ssh.exec(`echo ${shArg(conf)} | ${wrapped}`, {
            timeoutMs: 15_000,
            pty: usePty,
            sudoPassword,
          });
          if (!writeRes.success) warnings.push(`nginx config write: ${redact(fmtExec(writeRes), sudoPassword)}`);
          else nginxConfigured = true;

          if (nginxSite.enableLink && nginxConfigured) {
            const safeLink = assertRemotePath(nginxSite.enableLink, "nginxSite.enableLink");
            const linkCmd = sudoWrap(`ln -sf ${shArg(safeConfPath)} ${shArg(safeLink)}`, sudoPassword);
            const linkRes = await ssh.exec(linkCmd.wrapped, {
              timeoutMs: 10_000,
              pty: linkCmd.usePty,
              sudoPassword,
            });
            if (!linkRes.success) warnings.push(`symlink: ${redact(fmtExec(linkRes), sudoPassword)}`);
          }
        }

        // Reload nginx
        if (reload) {
          const validate = sudoWrap("nginx -t", sudoPassword);
          const validateRes = await ssh.exec(validate.wrapped, {
            timeoutMs: 15_000,
            pty: validate.usePty,
            sudoPassword,
          });
          if (!validateRes.success) {
            warnings.push(`nginx -t failed: ${redact(fmtExec(validateRes), sudoPassword)}`);
          } else {
            const reloadCmd = sudoWrap("systemctl reload nginx", sudoPassword);
            const reloadRes = await ssh.exec(reloadCmd.wrapped, {
              timeoutMs: 15_000,
              pty: reloadCmd.usePty,
              sudoPassword,
            });
            if (reloadRes.success) nginxReloaded = true;
            else warnings.push(`reload: ${redact(fmtExec(reloadRes), sudoPassword)}`);
          }
        }

        const summary = {
          filesUploaded: fileCount,
          bytesTransferred: byteCount,
          nginxConfigured,
          nginxReloaded,
          durationMs: Date.now() - start,
          warnings,
          dryRun: false,
        };
        const text = [
          `Deployed ${fileCount} files (${byteCount} bytes) to ${safeRemote}.`,
          nginxSite ? `nginx config: ${nginxConfigured ? "ok" : "FAILED"}` : null,
          reload ? `nginx reload: ${nginxReloaded ? "ok" : "FAILED"}` : null,
          warnings.length ? `Warnings:\n  ${warnings.join("\n  ")}` : null,
          `Duration: ${summary.durationMs}ms`,
        ].filter(Boolean).join("\n");
        return structured(text, summary);
      } catch (e) {
        return fail(e, { tool: "deploy_static_site" });
      }
    },
  );

  // ─── restart_app ───────────────────────────────────────────────────────────

  server.registerTool(
    "restart_app",
    {
      title: "Restart systemd Service + Tail Logs",
      description:
        "Single-call: `systemctl restart <service>`, wait briefly, fetch status + recent journal " +
        "logs. Saves the LLM 3+ separate tool calls.\n\n" +
        "Examples:\n" +
        "• { service:'nginx', sudoPassword:'…' }\n" +
        "• { service:'myapp', sudoPassword:'…', logLines:200, waitMs:5000 }",
      inputSchema: z.object({
        service: z
          .string()
          .regex(/^[A-Za-z0-9._@:-]+$/)
          .describe("systemd unit name"),
        sudoPassword: z.string().optional().describe("Password for sudo (omit for NOPASSWD)"),
        waitMs: z.number().int().min(0).max(30_000).default(2000).describe("Wait after restart before checking status"),
        logLines: z.number().int().min(1).max(2000).default(50).describe("How many journal lines to return"),
      }),
      outputSchema: z.object({
        service: z.string(),
        restarted: z.boolean(),
        active: z.boolean(),
        statusSummary: z.string(),
        recentLogs: z.string(),
        durationMs: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ service, sudoPassword, waitMs, logLines }) => {
      const start = Date.now();
      try {
        const restartCmd = sudoWrap(`systemctl restart ${shArg(service)}`, sudoPassword);
        const restartRes = await ssh.exec(restartCmd.wrapped, {
          timeoutMs: 30_000,
          pty: restartCmd.usePty,
          sudoPassword,
        });
        const restarted = restartRes.success;

        if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));

        const statusRes = await ssh.exec(`systemctl status ${shArg(service)} --no-pager -n 0`, {
          timeoutMs: 10_000,
        });
        // Parse `Active: active (running) since ...` or `Active: failed`
        const activeLine = statusRes.stdout.split("\n").find((l) => l.trim().startsWith("Active:")) ?? "";
        const active = /\bactive \((running|exited)\)/.test(activeLine);

        const logsRes = await ssh.exec(
          `journalctl -u ${shArg(service)} -n ${logLines} --no-pager`,
          { timeoutMs: 15_000, maxBytes: 256 * 1024 },
        );

        const summary = {
          service,
          restarted,
          active,
          statusSummary: activeLine.trim(),
          recentLogs: logsRes.stdout.trim(),
          durationMs: Date.now() - start,
        };
        const text = [
          `${service}: ${restarted ? "restart issued" : "restart FAILED"}; ${active ? "ACTIVE" : "NOT ACTIVE"}`,
          `Status: ${summary.statusSummary || "(no status line)"}`,
          ``,
          `Recent logs:`,
          summary.recentLogs || "(no logs)",
        ].join("\n");
        return structured(text, summary);
      } catch (e) {
        return fail(e, { tool: "restart_app" });
      }
    },
  );

  // ─── git_pull_and_restart ──────────────────────────────────────────────────

  server.registerTool(
    "git_pull_and_restart",
    {
      title: "Git Pull + (optional) Build + (optional) Restart",
      description:
        "Single-call: `git fetch && git pull` in repoDir, optionally run a build command, " +
        "optionally restart a systemd service and tail its journal.\n\n" +
        "Examples:\n" +
        "• Just pull:        { repoDir:'/srv/app' }\n" +
        "• Pull + restart:   { repoDir:'/srv/app', service:'myapp', sudoPassword:'…' }\n" +
        "• Pull + build:     { repoDir:'/srv/app', buildCmd:'npm ci && npm run build' }\n" +
        "• Full deploy flow: { repoDir:'/srv/app', branch:'main', buildCmd:'npm ci && npm run build',\n" +
        "                      service:'myapp', sudoPassword:'…', logLines:100 }",
      inputSchema: z.object({
        repoDir: z.string().describe("Absolute path to the repo root on the remote host"),
        branch: z.string().optional().describe("Branch to pull (default: current branch)"),
        buildCmd: z.string().optional().describe("Build command to run in repoDir after pull"),
        buildTimeout: z.number().int().min(1).max(3600).default(600).describe("Build timeout (seconds)"),
        service: z.string().regex(/^[A-Za-z0-9._@:-]+$/).optional().describe("systemd unit to restart after build"),
        sudoPassword: z.string().optional().describe("Sudo password if needed for service restart"),
        logLines: z.number().int().min(1).max(2000).default(50).describe("Journal lines after restart"),
      }),
      outputSchema: z.object({
        gitOutput: z.string(),
        gitOk: z.boolean(),
        buildRan: z.boolean(),
        buildOk: z.boolean().optional(),
        buildOutput: z.string().optional(),
        serviceRestarted: z.boolean().optional(),
        serviceActive: z.boolean().optional(),
        recentLogs: z.string().optional(),
        durationMs: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ repoDir, branch, buildCmd, buildTimeout, service, sudoPassword, logLines }) => {
      const start = Date.now();
      try {
        const safeRepo = assertRemotePath(repoDir, "repoDir");

        // Fetch first so the merge in pull is fast/local.
        const fetchCmd = `cd ${shArg(safeRepo)} && git fetch --all`;
        const fetchRes = await ssh.exec(fetchCmd, { timeoutMs: 60_000 });
        if (!fetchRes.success) {
          return structured(
            `git fetch failed:\n${fmtExec(fetchRes)}`,
            { gitOutput: fmtExec(fetchRes), gitOk: false, buildRan: false, durationMs: Date.now() - start },
          );
        }

        const pullCmd = branch
          ? `cd ${shArg(safeRepo)} && git pull origin ${shArg(branch)}`
          : `cd ${shArg(safeRepo)} && git pull`;
        const pullRes = await ssh.exec(pullCmd, { timeoutMs: 60_000 });
        const gitOk = pullRes.success;
        const gitOutput = `${fetchRes.stdout}\n${fmtExec(pullRes)}`.trim();
        if (!gitOk) {
          return structured(`git pull failed:\n${gitOutput}`, {
            gitOutput,
            gitOk: false,
            buildRan: false,
            durationMs: Date.now() - start,
          });
        }

        let buildRan = false;
        let buildOk: boolean | undefined;
        let buildOutput: string | undefined;
        if (buildCmd) {
          buildRan = true;
          const buildRes = await ssh.exec(`cd ${shArg(safeRepo)} && ${buildCmd}`, {
            timeoutMs: buildTimeout * 1000,
            maxBytes: 4 * 1024 * 1024,
          });
          buildOk = buildRes.success;
          buildOutput = fmtExec(buildRes);
          if (!buildOk) {
            return structured(`Build failed:\n${buildOutput}`, {
              gitOutput,
              gitOk: true,
              buildRan: true,
              buildOk: false,
              buildOutput,
              durationMs: Date.now() - start,
            });
          }
        }

        let serviceRestarted: boolean | undefined;
        let serviceActive: boolean | undefined;
        let recentLogs: string | undefined;
        if (service) {
          const restartCmd = sudoWrap(`systemctl restart ${shArg(service)}`, sudoPassword);
          const restartRes = await ssh.exec(restartCmd.wrapped, {
            timeoutMs: 30_000,
            pty: restartCmd.usePty,
            sudoPassword,
          });
          serviceRestarted = restartRes.success;
          await new Promise((r) => setTimeout(r, 1500));
          const statusRes = await ssh.exec(`systemctl status ${shArg(service)} --no-pager -n 0`, {
            timeoutMs: 10_000,
          });
          const activeLine = statusRes.stdout.split("\n").find((l) => l.trim().startsWith("Active:")) ?? "";
          serviceActive = /\bactive \((running|exited)\)/.test(activeLine);
          const logsRes = await ssh.exec(
            `journalctl -u ${shArg(service)} -n ${logLines} --no-pager`,
            { timeoutMs: 15_000, maxBytes: 256 * 1024 },
          );
          recentLogs = logsRes.stdout.trim();
        }

        const summary = {
          gitOutput,
          gitOk: true,
          buildRan,
          buildOk,
          buildOutput,
          serviceRestarted,
          serviceActive,
          recentLogs,
          durationMs: Date.now() - start,
        };
        const lines = [
          `git pull: ok`,
          buildRan ? `build: ${buildOk ? "ok" : "FAILED"}` : null,
          service ? `${service}: ${serviceRestarted ? "restarted" : "RESTART FAILED"}; ${serviceActive ? "ACTIVE" : "NOT ACTIVE"}` : null,
          `Duration: ${summary.durationMs}ms`,
        ].filter(Boolean);
        return structured(lines.join("\n"), summary);
      } catch (e) {
        return fail(e, { tool: "git_pull_and_restart" });
      }
    },
  );

  // ─── deploy_compose (F-10) ─────────────────────────────────────────────────

  server.registerTool(
    "deploy_compose",
    {
      title: "Deploy Docker Compose Project",
      description:
        "Single-call deploy: SFTP-upload a docker-compose.yml (and optional .env) to a remote " +
        "directory, optionally `docker compose pull`, then `docker compose up -d`, then return " +
        "container status. Replaces the typical 4-5 step LLM flow.\n\n" +
        "Examples:\n" +
        "• Minimal:        { localComposeFile:'./compose.yml', remoteWorkdir:'/srv/app' }\n" +
        "• With env+pull:  { localComposeFile:'./compose.yml', remoteWorkdir:'/srv/app',\n" +
        "                    envFile:'./prod.env', pull:true }\n" +
        "• Dry-run:        { localComposeFile:'./compose.yml', remoteWorkdir:'/srv/app',\n" +
        "                    dryRun:true }",
      inputSchema: z.object({
        localComposeFile: z.string().describe("Absolute local path to docker-compose.yml"),
        remoteWorkdir: z.string().describe("Absolute remote directory to deploy into"),
        envFile: z.string().optional().describe("Absolute local path to a .env file (uploaded as <remoteWorkdir>/.env)"),
        pull: z.boolean().default(false).describe("Run `docker compose pull` before up"),
        build: z.boolean().default(false).describe("Pass --build to compose up"),
        timeout: z.number().int().min(30).max(1800).default(300).describe("compose up timeout (seconds)"),
        dryRun: z.boolean().default(false),
      }),
      outputSchema: z.object({
        filesUploaded: z.number(),
        composeCmd: z.string(),
        pulled: z.boolean(),
        upOk: z.boolean(),
        containers: z.array(z.record(z.string(), z.string())).optional(),
        durationMs: z.number(),
        warnings: z.array(z.string()),
        dryRun: z.boolean(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ localComposeFile, remoteWorkdir, envFile, pull, build, timeout, dryRun }, extra) => {
      const start = Date.now();
      const warnings: string[] = [];
      try {
        const safeLocal = assertLocalPath(localComposeFile, "localComposeFile");
        const safeWork = assertRemotePath(remoteWorkdir, "remoteWorkdir");
        const safeEnv = envFile ? assertLocalPath(envFile, "envFile") : undefined;

        if (!fs.existsSync(safeLocal)) {
          return fail(new Error(`Compose file not found: ${safeLocal}`), { tool: "deploy_compose" });
        }
        if (safeEnv && !fs.existsSync(safeEnv)) {
          return fail(new Error(`Env file not found: ${safeEnv}`), { tool: "deploy_compose" });
        }

        if (dryRun) {
          const text = [
            `DRY RUN — would deploy to ${safeWork}:`,
            `  upload ${safeLocal} → ${safeWork}/docker-compose.yml`,
            safeEnv ? `  upload ${safeEnv} → ${safeWork}/.env` : null,
            pull ? `  docker compose pull` : null,
            `  docker compose up -d${build ? " --build" : ""}`,
          ].filter(Boolean).join("\n");
          return structured(text, {
            filesUploaded: 0,
            composeCmd: "(dry-run)",
            pulled: false,
            upOk: false,
            durationMs: Date.now() - start,
            warnings,
            dryRun: true,
          });
        }

        const reportProgress = makeThrottledProgress(extra as Parameters<typeof makeThrottledProgress>[0]);
        const totalSteps = 1 + (safeEnv ? 1 : 0) + (pull ? 1 : 0) + 1 + 1; // ensure+upload+(env)+(pull)+up+ps
        let stepIdx = 0;

        // 1. Ensure remote dir + upload compose file
        const sftp = await ssh.getSftp();
        const ensureDir = async (dir: string): Promise<void> => {
          if (dir === "/" || dir === "") return;
          await new Promise<void>((res) => {
            sftp.stat(dir, (err) => {
              if (!err) {
                res();
              } else {
                ensureDir(path.posix.dirname(dir)).then(() =>
                  new Promise<void>((r2) => sftp.mkdir(dir, () => r2())).then(() => res()),
                );
              }
            });
          });
        };
        await ensureDir(safeWork);
        const remoteComposePath = path.posix.join(safeWork, "docker-compose.yml");
        await new Promise<void>((res, rej) => {
          sftp.fastPut(safeLocal, remoteComposePath, (err) => (err ? rej(err) : res()));
        });
        let filesUploaded = 1;
        reportProgress(++stepIdx, totalSteps, "uploaded docker-compose.yml");

        // 2. Optional env file
        if (safeEnv) {
          const remoteEnvPath = path.posix.join(safeWork, ".env");
          await new Promise<void>((res, rej) => {
            sftp.fastPut(safeEnv, remoteEnvPath, (err) => (err ? rej(err) : res()));
          });
          filesUploaded += 1;
          reportProgress(++stepIdx, totalSteps, "uploaded .env");
        }

        // 3. Detect compose binary form (plugin vs legacy)
        const cc = await (async (): Promise<string> => {
          const r1 = await ssh.exec("docker compose version 2>/dev/null", { timeoutMs: 5_000 });
          if (r1.success) return "docker compose";
          const r2 = await ssh.exec("docker-compose version 2>/dev/null", { timeoutMs: 5_000 });
          if (r2.success) return "docker-compose";
          return "docker compose";
        })();

        // 4. Optional pull
        let pulled = false;
        if (pull) {
          const pullRes = await ssh.exec(`cd ${shArg(safeWork)} && ${cc} pull 2>&1`, {
            timeoutMs: timeout * 1000,
            maxBytes: 4 * 1024 * 1024,
          });
          pulled = pullRes.success;
          if (!pullRes.success) warnings.push(`compose pull: ${fmtExec(pullRes)}`);
          reportProgress(++stepIdx, totalSteps, pulled ? "pulled images" : "pull failed");
        }

        // 5. Up
        const upFlags = `up -d${build ? " --build" : ""}`;
        const upRes = await ssh.exec(`cd ${shArg(safeWork)} && ${cc} ${upFlags} 2>&1`, {
          timeoutMs: timeout * 1000,
          maxBytes: 4 * 1024 * 1024,
        });
        const upOk = upRes.success;
        if (!upOk) warnings.push(`compose up: ${fmtExec(upRes)}`);
        reportProgress(++stepIdx, totalSteps, upOk ? "started containers" : "up failed");

        // 6. Status
        let containers: Array<Record<string, string>> | undefined;
        if (upOk) {
          const psRes = await ssh.exec(
            `cd ${shArg(safeWork)} && ${cc} ps --format json 2>&1`,
            { timeoutMs: 15_000, maxBytes: 1 * 1024 * 1024 },
          );
          if (psRes.success) {
            const trimmed = psRes.stdout.trim();
            try {
              if (trimmed.startsWith("[")) {
                containers = JSON.parse(trimmed) as Array<Record<string, string>>;
              } else if (trimmed) {
                containers = trimmed
                  .split("\n")
                  .filter(Boolean)
                  .map((l) => JSON.parse(l) as Record<string, string>);
              }
            } catch {
              warnings.push("compose ps json parse failed");
            }
          } else {
            warnings.push(`compose ps: ${fmtExec(psRes)}`);
          }
        }
        reportProgress(++stepIdx, totalSteps, "done");

        const summary = {
          filesUploaded,
          composeCmd: cc,
          pulled,
          upOk,
          containers,
          durationMs: Date.now() - start,
          warnings,
          dryRun: false,
        };
        const text = [
          `Uploaded ${filesUploaded} file(s) to ${safeWork}.`,
          `Compose: ${cc}`,
          pull ? `pull: ${pulled ? "ok" : "FAILED"}` : null,
          `up: ${upOk ? "ok" : "FAILED"}`,
          containers ? `containers: ${containers.length}` : null,
          warnings.length ? `Warnings:\n  ${warnings.join("\n  ")}` : null,
          `Duration: ${summary.durationMs}ms`,
        ].filter(Boolean).join("\n");
        return structured(text, summary);
      } catch (e) {
        return fail(e, { tool: "deploy_compose" });
      }
    },
  );
}
