import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as fs from "fs";
import * as path from "path";
import type { SFTPWrapper, Stats } from "ssh2";
import type { SSHClientManager } from "../ssh-client.js";
import { ok, fail, structured, modeToOctalString, modeToType } from "../utils.js";
import { assertLocalPath, assertRemotePath } from "../path-guard.js";
import { formatDirEntries, formatStat, type Format } from "../format.js";
import { makeThrottledProgress } from "../progress.js";
import type { DirEntry, FileStat } from "../types.js";

// ─── SFTP Promise helpers ─────────────────────────────────────────────────────

function sftpStat(sftp: SFTPWrapper, p: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(p, (err, s) => (err ? reject(err) : resolve(s)));
  });
}

function sftpFastPut(sftp: SFTPWrapper, local: string, remote: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.fastPut(local, remote, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpFastGet(sftp: SFTPWrapper, remote: string, local: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.fastGet(remote, local, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpReaddir(
  sftp: SFTPWrapper,
  p: string,
): Promise<Array<{ filename: string; longname: string; attrs: Stats }>> {
  return new Promise((resolve, reject) => {
    sftp.readdir(p, (err, list) => (err ? reject(err) : resolve(list)));
  });
}

function sftpMkdir(sftp: SFTPWrapper, p: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(p, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpUnlink(sftp: SFTPWrapper, p: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(p, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpRename(sftp: SFTPWrapper, a: string, b: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(a, b, (err) => (err ? reject(err) : resolve()));
  });
}

async function ensureRemoteDir(sftp: SFTPWrapper, dir: string): Promise<void> {
  if (dir === "/" || dir === "" || dir === ".") return;
  try {
    const stats = await sftpStat(sftp, dir);
    if (stats.isDirectory()) return;
    throw new Error(`Path exists but is not a directory: ${dir}`);
  } catch {
    await ensureRemoteDir(sftp, path.posix.dirname(dir));
    try { await sftpMkdir(sftp, dir); } catch { /* may race with parallel mkdir */ }
  }
}

// ─── Registration ─────────────────────────────────────────────────────────────

export function registerSftpTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── sftp_upload (single file) ─────────────────────────────────────────────

  server.registerTool(
    "sftp_upload",
    {
      title: "SFTP Upload File",
      description: "Upload a local file to the remote server. Creates remote parent dirs by default.",
      inputSchema: z.object({
        localPath: z.string().describe("Absolute local file path"),
        remotePath: z.string().describe("Absolute remote destination"),
        mkdirp: z.boolean().default(true).describe("Create remote parent dirs"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ localPath, remotePath, mkdirp }) => {
      try {
        const safeLocal = assertLocalPath(localPath, "localPath");
        const safeRemote = assertRemotePath(remotePath, "remotePath");
        if (!fs.existsSync(safeLocal)) return fail(new Error(`Local file not found: ${safeLocal}`));
        const stats = fs.statSync(safeLocal);
        if (!stats.isFile()) {
          return fail(new Error(`${safeLocal} is a directory — use sftp_upload_dir`));
        }
        const sftp = await ssh.getSftp();
        if (mkdirp) await ensureRemoteDir(sftp, path.posix.dirname(safeRemote));
        await sftpFastPut(sftp, safeLocal, safeRemote);
        return ok(`Uploaded ${safeLocal} → ${safeRemote} (${stats.size} bytes)`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── sftp_upload_dir (NEW — recursive upload) ──────────────────────────────

  server.registerTool(
    "sftp_upload_dir",
    {
      title: "SFTP Upload Directory (Recursive)",
      description:
        "Upload a local directory tree to the remote server. Skips local symlinks by default. " +
        "Returns a count of files uploaded and bytes transferred.\n\n" +
        "Example:\n" +
        "• { localDir:'./build', remoteDir:'/var/www/app', ignore:['node_modules','.git'] }",
      inputSchema: z.object({
        localDir: z.string().describe("Absolute local directory"),
        remoteDir: z.string().describe("Absolute remote destination directory"),
        followSymlinks: z.boolean().default(false).describe("Follow local symlinks"),
        ignore: z
          .array(z.string())
          .default([])
          .describe("Substring patterns to skip (e.g. ['node_modules', '.git'])"),
        maxFiles: z.number().int().min(1).max(50_000).default(5000).describe("Hard cap on files"),
        dryRun: z.boolean().default(false).describe("Count files+bytes without transferring"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ localDir, remoteDir, followSymlinks, ignore, maxFiles, dryRun }, extra) => {
      try {
        const safeLocal = assertLocalPath(localDir, "localDir");
        const safeRemote = assertRemotePath(remoteDir, "remoteDir");
        if (!fs.existsSync(safeLocal)) return fail(new Error(`Local directory not found: ${safeLocal}`));

        // T-8: dry-run pass — count files + bytes without uploading
        if (dryRun) {
          let plannedFiles = 0;
          let plannedBytes = 0;
          const dryWalk = (lDir: string): void => {
            if (plannedFiles >= maxFiles) return;
            const entries = fs.readdirSync(lDir, { withFileTypes: true });
            for (const entry of entries) {
              if (plannedFiles >= maxFiles) break;
              const lPath = path.join(lDir, entry.name);
              const rel = path.relative(safeLocal, lPath);
              if (ignore.some((pat) => rel.includes(pat))) continue;
              try {
                const stat = followSymlinks ? fs.statSync(lPath) : fs.lstatSync(lPath);
                if (stat.isDirectory()) dryWalk(lPath);
                else if (stat.isFile()) {
                  plannedFiles += 1;
                  plannedBytes += stat.size;
                }
              } catch { /* skip unreadable */ }
            }
          };
          dryWalk(safeLocal);
          const summary = { dryRun: true, plannedFiles, plannedBytes, source: safeLocal, dest: safeRemote };
          const text =
            `DRY RUN — would upload ${plannedFiles} files (${plannedBytes} bytes) ` +
            `from ${safeLocal} → ${safeRemote}.\nRe-run with dryRun:false to apply.`;
          return { content: [{ type: "text", text }], structuredContent: summary };
        }

        const sftp = await ssh.getSftp();
        await ensureRemoteDir(sftp, safeRemote);

        // U-6: throttled progress reporter — only emits if caller passed progressToken
        const reportProgress = makeThrottledProgress(extra as Parameters<typeof makeThrottledProgress>[0]);

        // First-pass count for accurate `total` in progress notifications
        let totalFiles = 0;
        const countFirst = (lDir: string): void => {
          if (totalFiles >= maxFiles) return;
          const entries = fs.readdirSync(lDir, { withFileTypes: true });
          for (const entry of entries) {
            if (totalFiles >= maxFiles) break;
            const lPath = path.join(lDir, entry.name);
            const rel = path.relative(safeLocal, lPath);
            if (ignore.some((pat) => rel.includes(pat))) continue;
            try {
              const stat = followSymlinks ? fs.statSync(lPath) : fs.lstatSync(lPath);
              if (stat.isDirectory()) countFirst(lPath);
              else if (stat.isFile()) totalFiles += 1;
            } catch { /* skip */ }
          }
        };
        countFirst(safeLocal);

        let fileCount = 0;
        let byteCount = 0;
        const errors: string[] = [];
        const shouldSkip = (rel: string): boolean => ignore.some((pat) => rel.includes(pat));

        const walk = async (lDir: string, rDir: string): Promise<void> => {
          if (fileCount >= maxFiles) return;
          const entries = fs.readdirSync(lDir, { withFileTypes: true });
          for (const entry of entries) {
            if (fileCount >= maxFiles) break;
            const lPath = path.join(lDir, entry.name);
            const rPath = path.posix.join(rDir, entry.name);
            const rel = path.relative(safeLocal, lPath);
            if (shouldSkip(rel)) continue;

            let stat: fs.Stats;
            try {
              stat = followSymlinks ? fs.statSync(lPath) : fs.lstatSync(lPath);
            } catch (e) {
              errors.push(`stat ${lPath}: ${(e as Error).message}`);
              continue;
            }
            if (stat.isDirectory()) {
              await ensureRemoteDir(sftp, rPath);
              await walk(lPath, rPath);
            } else if (stat.isFile()) {
              try {
                await sftpFastPut(sftp, lPath, rPath);
                fileCount += 1;
                byteCount += stat.size;
                reportProgress(fileCount, totalFiles, `${fileCount}/${totalFiles} files`);
              } catch (e) {
                errors.push(`put ${lPath}: ${(e as Error).message}`);
              }
            }
          }
        };

        await walk(safeLocal, safeRemote);
        const truncated = fileCount >= maxFiles;
        const summary = {
          filesUploaded: fileCount,
          bytesTransferred: byteCount,
          errors: errors.length,
          truncated,
        };
        const text =
          `Uploaded ${fileCount} files (${byteCount} bytes) from ${safeLocal} → ${safeRemote}` +
          (errors.length ? `\nErrors:\n  ${errors.slice(0, 20).join("\n  ")}` : "") +
          (truncated ? `\n[stopped at maxFiles=${maxFiles}]` : "");
        return structured(text, summary);
      } catch (e) {
        return fail(e, { tool: "sftp_upload_dir" });
      }
    },
  );

  // ─── sftp_download (single file) ───────────────────────────────────────────

  server.registerTool(
    "sftp_download",
    {
      title: "SFTP Download File",
      description: "Download a single file from the remote server.",
      inputSchema: z.object({
        remotePath: z.string().describe("Absolute remote file path"),
        localPath: z.string().describe("Absolute local destination"),
        mkdirp: z.boolean().default(true).describe("Create local parent dirs"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ remotePath, localPath, mkdirp }) => {
      try {
        const safeRemote = assertRemotePath(remotePath, "remotePath");
        const safeLocal = assertLocalPath(localPath, "localPath");
        if (mkdirp) fs.mkdirSync(path.dirname(safeLocal), { recursive: true });
        const sftp = await ssh.getSftp();
        await sftpFastGet(sftp, safeRemote, safeLocal);
        const size = fs.statSync(safeLocal).size;
        return ok(`Downloaded ${safeRemote} → ${safeLocal} (${size} bytes)`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── sftp_download_dir (NEW — recursive) ───────────────────────────────────

  server.registerTool(
    "sftp_download_dir",
    {
      title: "SFTP Download Directory (Recursive)",
      description:
        "Download an entire remote directory tree to a local destination. Skips remote symlinks.",
      inputSchema: z.object({
        remoteDir: z.string().describe("Absolute remote directory"),
        localDir: z.string().describe("Absolute local destination"),
        ignore: z
          .array(z.string())
          .default([])
          .describe("Substring patterns to skip"),
        maxFiles: z.number().int().min(1).max(50_000).default(5000).describe("Hard cap on files"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ remoteDir, localDir, ignore, maxFiles }) => {
      try {
        const safeRemote = assertRemotePath(remoteDir, "remoteDir");
        const safeLocal = assertLocalPath(localDir, "localDir");
        const sftp = await ssh.getSftp();
        fs.mkdirSync(safeLocal, { recursive: true });

        let fileCount = 0;
        let byteCount = 0;
        const errors: string[] = [];
        const shouldSkip = (rel: string): boolean => ignore.some((pat) => rel.includes(pat));

        const walk = async (rDir: string, lDir: string): Promise<void> => {
          if (fileCount >= maxFiles) return;
          let entries: Awaited<ReturnType<typeof sftpReaddir>>;
          try {
            entries = await sftpReaddir(sftp, rDir);
          } catch (e) {
            errors.push(`readdir ${rDir}: ${(e as Error).message}`);
            return;
          }
          for (const entry of entries) {
            if (fileCount >= maxFiles) break;
            const rPath = path.posix.join(rDir, entry.filename);
            const lPath = path.join(lDir, entry.filename);
            const rel = path.posix.relative(safeRemote, rPath);
            if (shouldSkip(rel)) continue;

            const type = modeToType(entry.attrs.mode);
            if (type === "directory") {
              fs.mkdirSync(lPath, { recursive: true });
              await walk(rPath, lPath);
            } else if (type === "file") {
              try {
                await sftpFastGet(sftp, rPath, lPath);
                fileCount += 1;
                byteCount += entry.attrs.size;
              } catch (e) {
                errors.push(`get ${rPath}: ${(e as Error).message}`);
              }
            }
            // skip symlinks/specials.
          }
        };

        await walk(safeRemote, safeLocal);
        const truncated = fileCount >= maxFiles;
        const summary = {
          filesDownloaded: fileCount,
          bytesTransferred: byteCount,
          errors: errors.length,
          truncated,
        };
        const text =
          `Downloaded ${fileCount} files (${byteCount} bytes) from ${safeRemote} → ${safeLocal}` +
          (errors.length ? `\nErrors:\n  ${errors.slice(0, 20).join("\n  ")}` : "") +
          (truncated ? `\n[stopped at maxFiles=${maxFiles}]` : "");
        return structured(text, summary);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── sftp_list (compact format + outputSchema — T-1, T-3) ─────────────────

  const sftpDirEntrySchema = z.object({
    name: z.string(),
    type: z.enum(["file", "directory", "symlink", "other"]),
    size: z.number(),
    mode: z.string(),
    uid: z.number(),
    gid: z.number(),
    mtime: z.string(),
  });

  server.registerTool(
    "sftp_list",
    {
      title: "SFTP List Directory",
      description:
        "List a remote directory with full attributes (alternative to fs_list). Default " +
        "format is compact line-per-entry; format='detailed' returns the v2.1 JSON shape.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote directory"),
        format: z
          .enum(["compact", "detailed", "json"])
          .default("compact")
          .describe("Output format. compact = line per entry"),
      }),
      outputSchema: z.object({
        entries: z.array(sftpDirEntrySchema),
        count: z.number(),
        format: z.string(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: p, format }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const sftp = await ssh.getSftp();
        const list = await sftpReaddir(sftp, safe);
        const entries: DirEntry[] = list.map((e) => ({
          name: e.filename,
          type: modeToType(e.attrs.mode),
          size: e.attrs.size,
          mode: modeToOctalString(e.attrs.mode),
          uid: e.attrs.uid,
          gid: e.attrs.gid,
          mtime: new Date(e.attrs.mtime * 1000).toISOString(),
        }));
        return {
          content: [{ type: "text", text: formatDirEntries(entries, format as Format) }],
          structuredContent: { entries, count: entries.length, format },
        };
      } catch (e) {
        return fail(e, { tool: "sftp_list" });
      }
    },
  );

  // ─── sftp_mkdir ────────────────────────────────────────────────────────────

  server.registerTool(
    "sftp_mkdir",
    {
      title: "SFTP Create Directory",
      description: "Create a directory (single level) via SFTP. Use fs_mkdir for recursive.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote directory"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: p }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const sftp = await ssh.getSftp();
        await sftpMkdir(sftp, safe);
        return ok(`Directory created: ${safe}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── sftp_delete ───────────────────────────────────────────────────────────

  server.registerTool(
    "sftp_delete",
    {
      title: "SFTP Delete File",
      description: "Delete a single remote file.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote file path"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ path: p }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const sftp = await ssh.getSftp();
        await sftpUnlink(sftp, safe);
        return ok(`Deleted: ${safe}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── sftp_rename ───────────────────────────────────────────────────────────

  server.registerTool(
    "sftp_rename",
    {
      title: "SFTP Rename / Move",
      description: "Rename or move a remote file/directory.",
      inputSchema: z.object({
        oldPath: z.string().describe("Current remote path"),
        newPath: z.string().describe("New remote path"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ oldPath, newPath }) => {
      try {
        const safeOld = assertRemotePath(oldPath, "oldPath");
        const safeNew = assertRemotePath(newPath, "newPath");
        const sftp = await ssh.getSftp();
        await sftpRename(sftp, safeOld, safeNew);
        return ok(`Renamed: ${safeOld} → ${safeNew}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── sftp_stat (outputSchema + compact — T-1, T-3) ────────────────────────

  const sftpStatSchema = z.object({
    path: z.string(),
    size: z.number(),
    uid: z.number(),
    gid: z.number(),
    mode: z.string(),
    atime: z.string(),
    mtime: z.string(),
    type: z.enum(["file", "directory", "symlink", "other"]),
    isDirectory: z.boolean(),
    isFile: z.boolean(),
    isSymlink: z.boolean(),
  });

  server.registerTool(
    "sftp_stat",
    {
      title: "SFTP File Stat",
      description: "Get file attributes via SFTP (alternative to fs_stat). Compact single-line by default.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote path"),
        format: z
          .enum(["compact", "detailed", "json"])
          .default("compact")
          .describe("Output format"),
      }),
      outputSchema: sftpStatSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: p, format }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const sftp = await ssh.getSftp();
        const stats = await sftpStat(sftp, safe);
        const type = modeToType(stats.mode);
        const atimeSecs = (stats as unknown as { atime?: number }).atime ?? stats.mtime;
        const result: FileStat = {
          path: safe,
          size: stats.size,
          uid: stats.uid,
          gid: stats.gid,
          mode: modeToOctalString(stats.mode),
          atime: new Date(atimeSecs * 1000).toISOString(),
          mtime: new Date(stats.mtime * 1000).toISOString(),
          type,
          isDirectory: type === "directory",
          isFile: type === "file",
          isSymlink: type === "symlink",
        };
        return {
          content: [{ type: "text", text: formatStat(result, format as Format) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (e) {
        return fail(e, { tool: "sftp_stat" });
      }
    },
  );
}
