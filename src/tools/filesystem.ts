import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as path from "path";
import type { SFTPWrapper, Stats } from "ssh2";
import type { SSHClientManager } from "../ssh-client.js";
import type { DirEntry, FileStat } from "../types.js";
import {
  ok,
  fail,
  fmtExec,
  structured,
  shArg,
  parseOctalMode,
  modeToOctalString,
  modeToType,
  contentHash,
} from "../utils.js";
import { assertRemotePath } from "../path-guard.js";
import { formatDirEntries, formatStat } from "../format.js";
import { encodeCursor, decodeCursor } from "../cursor.js";

// ─── SFTP helpers ─────────────────────────────────────────────────────────────

function sftpStat(sftp: SFTPWrapper, p: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.lstat(p, (err, stats) => (err ? reject(err) : resolve(stats)));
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

function sftpRmdir(sftp: SFTPWrapper, p: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(p, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpMkdir(sftp: SFTPWrapper, p: string, mode?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const cb = (err: Error | null | undefined): void => (err ? reject(err) : resolve());
    if (mode !== undefined) sftp.mkdir(p, { mode }, cb);
    else sftp.mkdir(p, cb);
  });
}

function sftpChmod(sftp: SFTPWrapper, p: string, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.chmod(p, mode, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpSymlink(sftp: SFTPWrapper, target: string, linkPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.symlink(target, linkPath, (err) => (err ? reject(err) : resolve()));
  });
}

function sftpReadFile(sftp: SFTPWrapper, p: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    sftp.readFile(p, (err, data) => (err ? reject(err) : resolve(data)));
  });
}

function sftpWriteFile(
  sftp: SFTPWrapper,
  p: string,
  data: Buffer,
  flag: "w" | "a" = "w",
): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.writeFile(p, data, { flag }, (err) => (err ? reject(err) : resolve()));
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

function statsToFileStat(p: string, stats: Stats): FileStat {
  const type = modeToType(stats.mode);
  return {
    path: p,
    size: stats.size,
    mode: modeToOctalString(stats.mode),
    uid: stats.uid,
    gid: stats.gid,
    atime: new Date(stats.atime * 1000).toISOString(),
    mtime: new Date(stats.mtime * 1000).toISOString(),
    type,
    isDirectory: type === "directory",
    isFile: type === "file",
    isSymlink: type === "symlink",
  };
}

// ─── Registration ─────────────────────────────────────────────────────────────

export function registerFilesystemTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── fs_list ───────────────────────────────────────────────────────────────

  // Output schema (T-3): clients with outputSchema support can read
  // structuredContent and skip the redundant text payload.
  const dirEntrySchema = z.object({
    name: z.string(),
    type: z.enum(["file", "directory", "symlink", "other"]),
    size: z.number(),
    mode: z.string(),
    uid: z.number(),
    gid: z.number(),
    mtime: z.string(),
  });

  server.registerTool(
    "fs_list",
    {
      title: "List Directory",
      description:
        "List a remote directory via SFTP. Returns line-per-entry compact text by default " +
        "(name, type-flag, size, mtime) — ~3x fewer tokens than detailed JSON. Set " +
        "format='detailed' for the v2.1 JSON shape. Use the returned `nextCursor` to paginate.\n\n" +
        "Examples:\n" +
        "• { path:'/var/www' }                                — first page, compact\n" +
        "• { path:'/var/www', cursor:'<prev nextCursor>' }     — next page\n" +
        "• { path:'/etc', format:'detailed', recursive:true }  — full JSON, walk subdirs\n" +
        "• { path:'/home/ubuntu', showHidden:true, limit:200 }",
      inputSchema: z.object({
        path: z.string().default("/").describe("Absolute remote path"),
        showHidden: z.boolean().default(false).describe("Include dot files"),
        recursive: z.boolean().default(false).describe("Walk subdirectories (compact format only)"),
        limit: z.number().int().min(1).max(50_000).default(500).describe("Max entries per page"),
        cursor: z.string().optional().describe("Opaque pagination cursor from a previous response"),
        format: z
          .enum(["compact", "detailed", "json"])
          .default("compact")
          .describe("Output format. compact = line per entry (~3x fewer tokens)"),
      }),
      outputSchema: z.object({
        entries: z.array(dirEntrySchema),
        count: z.number(),
        total: z.number().optional(),
        truncated: z.boolean(),
        nextCursor: z.string().nullable(),
        format: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: rootPath, showHidden, recursive, limit, cursor, format }) => {
      try {
        const safe = assertRemotePath(rootPath, "path");
        const sftp = await ssh.getSftp();
        const all: DirEntry[] = [];

        const walk = async (dir: string): Promise<void> => {
          const list = await sftpReaddir(sftp, dir);
          // Sort for stable cursor pagination across calls.
          list.sort((a, b) => a.filename.localeCompare(b.filename));
          for (const item of list) {
            if (!showHidden && item.filename.startsWith(".")) continue;
            const full = path.posix.join(dir, item.filename);
            const type = modeToType(item.attrs.mode);
            all.push({
              name: recursive ? full : item.filename,
              type,
              size: item.attrs.size,
              mode: modeToOctalString(item.attrs.mode),
              uid: item.attrs.uid,
              gid: item.attrs.gid,
              mtime: new Date(item.attrs.mtime * 1000).toISOString(),
            });
            if (recursive && type === "directory") {
              await walk(full).catch(() => { /* skip unreadable subdirs */ });
            }
          }
        };

        await walk(safe);

        // Apply cursor + limit AFTER full collection (SFTP doesn't resume).
        const startOffset = decodeCursor(cursor)?.offset ?? 0;
        const slice = all.slice(startOffset, startOffset + limit);
        const endOffset = startOffset + slice.length;
        const truncated = endOffset < all.length;
        const nextCursor = truncated ? encodeCursor({ offset: endOffset }) : null;

        const text = formatDirEntries(slice, format);
        const tail = truncated
          ? `\n[${slice.length}/${all.length} entries; nextCursor=${nextCursor}]`
          : "";
        return {
          content: [{ type: "text", text: text + tail }],
          structuredContent: {
            entries: slice,
            count: slice.length,
            total: all.length,
            truncated,
            nextCursor,
            format,
          },
        };
      } catch (e) {
        return fail(e, { tool: "fs_list" });
      }
    },
  );

  // ─── fs_read (with `since` for change-detection — T-4) ────────────────────

  server.registerTool(
    "fs_read",
    {
      title: "Read File",
      description:
        "Read a remote file via SFTP. Returns content + a content `hash`. Pass that hash back " +
        "as `since` on subsequent calls — when content is unchanged the response is just " +
        "{ unchanged: true, hash } (~30 bytes), saving tokens on polling loops.\n\n" +
        "Examples:\n" +
        "• { path:'/etc/nginx/nginx.conf' }\n" +
        "• { path:'/var/log/syslog', lineStart:1, lineEnd:50 }\n" +
        "• { path:'/var/log/syslog', since:'sha256:abcd1234abcd1234' }   ← polling\n" +
        "• { path:'/usr/bin/some.bin', encoding:'base64', maxBytes:65536 }",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote file path"),
        encoding: z.enum(["text", "base64"]).default("text").describe("Output encoding"),
        lineStart: z.number().int().min(1).optional().describe("First line (1-indexed)"),
        lineEnd: z.number().int().min(1).optional().describe("Last line (inclusive)"),
        maxBytes: z
          .number()
          .int()
          .min(1)
          .max(8 * 1024 * 1024)
          .default(1_048_576)
          .describe("Hard byte cap (default 1 MiB, max 8 MiB)"),
        since: z
          .string()
          .optional()
          .describe("Hash from a previous call. When unchanged, returns { unchanged: true, hash }"),
      }),
      outputSchema: z.object({
        content: z.string().optional(),
        hash: z.string(),
        unchanged: z.boolean(),
        truncated: z.boolean().optional(),
        encoding: z.enum(["text", "base64"]).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: filePath, encoding, lineStart, lineEnd, maxBytes, since }) => {
      try {
        const safe = assertRemotePath(filePath, "path");
        const sftp = await ssh.getSftp();
        const buf = await sftpReadFile(sftp, safe);
        const truncated = buf.length > maxBytes;
        const capped = truncated ? buf.subarray(0, maxBytes) : buf;
        const hash = contentHash(capped);

        if (since && since === hash) {
          return {
            content: [{ type: "text", text: `(unchanged; hash=${hash})` }],
            structuredContent: { hash, unchanged: true },
          };
        }

        let bodyText: string;
        if (encoding === "base64") {
          bodyText = capped.toString("base64");
        } else {
          let text = capped.toString("utf8");
          if (lineStart !== undefined || lineEnd !== undefined) {
            const lines = text.split("\n");
            const start = (lineStart ?? 1) - 1;
            const end = lineEnd ?? lines.length;
            text = lines.slice(start, end).join("\n");
          }
          bodyText = text;
        }
        const tail = truncated ? `\n[truncated at ${maxBytes} bytes; hash=${hash}]` : `\n[hash=${hash}]`;
        return {
          content: [{ type: "text", text: bodyText + tail }],
          structuredContent: {
            content: bodyText,
            hash,
            unchanged: false,
            truncated,
            encoding,
          },
        };
      } catch (e) {
        return fail(e, { tool: "fs_read" });
      }
    },
  );

  // ─── fs_write ──────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_write",
    {
      title: "Write File",
      description:
        "Write/overwrite a file via SFTP. Use fs_append for append. encoding=base64 lets you " +
        "write binary data. mkdirp creates parent directories if needed.\n\n" +
        "Examples:\n" +
        "• { path:'/etc/nginx/sites-available/app.conf', content:'server {\\n  listen 80;\\n}\\n' }\n" +
        "• { path:'/tmp/blob.bin', encoding:'base64', content:'<base64>' }",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote path"),
        content: z.string().describe("File contents"),
        encoding: z.enum(["text", "base64"]).default("text").describe("Interpretation of `content`"),
        mkdirp: z.boolean().default(true).describe("Create parent directories"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: filePath, content, encoding, mkdirp }) => {
      try {
        const safe = assertRemotePath(filePath, "path");
        const sftp = await ssh.getSftp();
        if (mkdirp) await ensureRemoteDir(sftp, path.posix.dirname(safe));
        const buf = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
        await sftpWriteFile(sftp, safe, buf, "w");
        return ok(`Written ${buf.length} bytes to ${safe}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_append ─────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_append",
    {
      title: "Append to File",
      description: "Append to a remote file via SFTP. Creates the file if it doesn't exist.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote file path"),
        content: z.string().describe("Content to append"),
        encoding: z.enum(["text", "base64"]).default("text").describe("Interpretation of `content`"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ path: filePath, content, encoding }) => {
      try {
        const safe = assertRemotePath(filePath, "path");
        const sftp = await ssh.getSftp();
        const buf = encoding === "base64" ? Buffer.from(content, "base64") : Buffer.from(content, "utf8");
        await sftpWriteFile(sftp, safe, buf, "a");
        return ok(`Appended ${buf.length} bytes to ${safe}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_delete ─────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_delete",
    {
      title: "Delete File",
      description: "Delete a single file via SFTP. Use fs_rmdir for directories.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote file path"),
        force: z.boolean().default(false).describe("Don't error if missing"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ path: filePath, force }) => {
      try {
        const safe = assertRemotePath(filePath, "path");
        const sftp = await ssh.getSftp();
        try {
          await sftpUnlink(sftp, safe);
        } catch (e) {
          if (force) return ok(`(no-op: ${safe})`);
          throw e;
        }
        return ok(`Deleted: ${safe}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_move ───────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_move",
    {
      title: "Move / Rename",
      description: "Move or rename via SFTP. Cross-filesystem moves may fail; use fs_copy + fs_delete in that case.",
      inputSchema: z.object({
        src: z.string().describe("Source path"),
        dest: z.string().describe("Destination path"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ src, dest }) => {
      try {
        const safeSrc = assertRemotePath(src, "src");
        const safeDest = assertRemotePath(dest, "dest");
        const sftp = await ssh.getSftp();
        await sftpRename(sftp, safeSrc, safeDest);
        return ok(`Moved: ${safeSrc} → ${safeDest}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_copy ───────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_copy",
    {
      title: "Copy File or Directory",
      description: "Copy on the remote host using `cp`. May overwrite the destination.",
      inputSchema: z.object({
        src: z.string().describe("Source path"),
        dest: z.string().describe("Destination path"),
        recursive: z.boolean().default(true).describe("Copy directories recursively"),
        preserve: z.boolean().default(false).describe("Preserve mode/ownership/timestamps (cp -p)"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ src, dest, recursive, preserve }) => {
      try {
        const safeSrc = assertRemotePath(src, "src");
        const safeDest = assertRemotePath(dest, "dest");
        const flags = [recursive ? "-r" : "", preserve ? "-p" : ""].filter(Boolean).join("");
        const cmd = `cp ${flags ? flags + " " : ""}-- ${shArg(safeSrc)} ${shArg(safeDest)}`;
        const result = await ssh.exec(cmd);
        if (result.success) return ok(`Copied: ${safeSrc} → ${safeDest}`);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_mkdir ──────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_mkdir",
    {
      title: "Create Directory",
      description: "Create a directory and all parents via SFTP.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote directory path"),
        mode: z.string().regex(/^[0-7]{3,4}$/).optional().describe("Octal permissions, e.g. 755"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: dirPath, mode }) => {
      try {
        const safe = assertRemotePath(dirPath, "path");
        const sftp = await ssh.getSftp();
        await ensureRemoteDir(sftp, safe);
        if (mode) {
          const m = parseOctalMode(mode);
          if (m !== undefined) await sftpChmod(sftp, safe, m);
        }
        return ok(`Created: ${safe}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_rmdir (with dryRun for recursive — T-8) ────────────────────────────

  server.registerTool(
    "fs_rmdir",
    {
      title: "Remove Directory",
      description:
        "Remove a directory. SFTP rmdir for empty dirs; recursive=true uses `rm -rf` on the remote. " +
        "Pass dryRun=true with recursive=true to preview file count + size without deleting.\n\n" +
        "Examples:\n" +
        "• { path:'/tmp/empty' }                                — fails if non-empty\n" +
        "• { path:'/tmp/old-cache', recursive:true }            — actual delete\n" +
        "• { path:'/var/log/old', recursive:true, dryRun:true } — preview only",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote directory path"),
        recursive: z.boolean().default(false).describe("Remove non-empty directories"),
        force: z.boolean().default(false).describe("Don't error if missing"),
        dryRun: z.boolean().default(false).describe("Preview the recursive delete without applying"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ path: dirPath, recursive, force, dryRun }) => {
      try {
        const safe = assertRemotePath(dirPath, "path");
        if (dryRun && recursive) {
          // Preview: count files and report disk usage
          const findCmd = `find ${shArg(safe)} -type f 2>/dev/null | wc -l`;
          const duCmd = `du -sh ${shArg(safe)} 2>/dev/null | cut -f1`;
          const [findRes, duRes] = await Promise.all([
            ssh.exec(findCmd, { timeoutMs: 30_000 }),
            ssh.exec(duCmd, { timeoutMs: 30_000 }),
          ]);
          const fileCount = parseInt(findRes.stdout.trim(), 10) || 0;
          const totalSize = duRes.stdout.trim() || "(unknown)";
          const text =
            `DRY RUN — would remove ${safe} (${fileCount} files, ${totalSize}).\n` +
            `Re-run with dryRun:false to apply.`;
          return {
            content: [{ type: "text", text }],
            structuredContent: { dryRun: true, path: safe, fileCount, totalSize },
          };
        }
        if (recursive) {
          const flags = force ? "-rf" : "-r";
          const result = await ssh.exec(`rm ${flags} -- ${shArg(safe)}`);
          if (result.success) return ok(`Removed: ${safe}`);
          return ok(fmtExec(result));
        }
        const sftp = await ssh.getSftp();
        try {
          await sftpRmdir(sftp, safe);
        } catch (e) {
          if (force) return ok(`(no-op: ${safe})`);
          throw e;
        }
        return ok(`Removed: ${safe}`);
      } catch (e) {
        return fail(e, { tool: "fs_rmdir" });
      }
    },
  );

  // ─── fs_stat (compact format default — T-1, T-3) ──────────────────────────

  const fileStatSchema = z.object({
    path: z.string(),
    size: z.number(),
    mode: z.string(),
    uid: z.number(),
    gid: z.number(),
    atime: z.string(),
    mtime: z.string(),
    type: z.enum(["file", "directory", "symlink", "other"]),
    isDirectory: z.boolean(),
    isFile: z.boolean(),
    isSymlink: z.boolean(),
  });

  server.registerTool(
    "fs_stat",
    {
      title: "File / Directory Info",
      description:
        "Get metadata for a path via SFTP. Returns size, mode, uid, gid, atime, mtime, type. " +
        "Default format is one-line compact text; format='detailed' returns pretty JSON.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote path"),
        format: z
          .enum(["compact", "detailed", "json"])
          .default("compact")
          .describe("Output format. compact = single line"),
      }),
      outputSchema: fileStatSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: p, format }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const sftp = await ssh.getSftp();
        const stats = await sftpStat(sftp, safe);
        const result: FileStat = statsToFileStat(safe, stats);
        return {
          content: [{ type: "text", text: formatStat(result, format) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (e) {
        return fail(e, { tool: "fs_stat" });
      }
    },
  );

  // ─── fs_chmod ──────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_chmod",
    {
      title: "Change Permissions",
      description:
        "Change permissions via SFTP. Recursive uses `chmod -R` on the remote.\n\n" +
        "Examples:\n" +
        "• { path:'/var/www/uploads', mode:'755' }\n" +
        "• { path:'/etc/myapp', mode:'600', recursive:true }",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote path"),
        mode: z.string().regex(/^[0-7]{3,4}$/).describe("Octal permissions, e.g. 755"),
        recursive: z.boolean().default(false).describe("Apply recursively"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: p, mode, recursive }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const m = parseOctalMode(mode);
        if (m === undefined) return fail(new Error(`Invalid octal mode: ${mode}`));
        if (recursive) {
          const result = await ssh.exec(`chmod -R ${shArg(mode)} -- ${shArg(safe)}`);
          if (!result.success) return ok(fmtExec(result));
        } else {
          const sftp = await ssh.getSftp();
          await sftpChmod(sftp, safe, m);
        }
        return ok(`chmod ${mode} applied to ${safe}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_chown ──────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_chown",
    {
      title: "Change Ownership",
      description: "Change ownership via `chown`. Owner can be 'user' or 'user:group'.",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote path"),
        owner: z.string().describe("'user' or 'user:group'"),
        recursive: z.boolean().default(false).describe("Apply recursively"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: p, owner, recursive }) => {
      try {
        const safe = assertRemotePath(p, "path");
        if (!/^[A-Za-z0-9._:+-]+$/.test(owner)) {
          return fail(new Error("Invalid owner specification"));
        }
        const flags = recursive ? "-R " : "";
        const result = await ssh.exec(`chown ${flags}${shArg(owner)} -- ${shArg(safe)}`);
        if (result.success) return ok(`chown ${owner} applied to ${safe}`);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_find ───────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_find",
    {
      title: "Find Files",
      description:
        "Search for files/directories using `find`.\n\n" +
        "Examples:\n" +
        "• { path:'/var/log', name:'*.log', mtime:7 }\n" +
        "• { path:'/var/www', type:'f', size:'+10M' }\n" +
        "• { path:'/tmp', maxDepth:2, limit:100 }",
      inputSchema: z.object({
        path: z.string().describe("Root directory to search"),
        name: z.string().optional().describe("Filename glob, e.g. '*.log'"),
        type: z.enum(["f", "d", "l"]).optional().describe("f=file, d=directory, l=symlink"),
        mtime: z.number().int().optional().describe("Modified within last N days"),
        size: z.string().regex(/^[+-]?\d+[ckMG]?$/).optional().describe("e.g. '+100M', '-1k'"),
        maxDepth: z.number().int().min(1).optional().describe("Max search depth"),
        limit: z.number().int().min(1).max(10_000).default(1000).describe("Max results"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: p, name, type, mtime, size, maxDepth, limit }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const parts = [`find ${shArg(safe)}`];
        if (maxDepth) parts.push(`-maxdepth ${maxDepth}`);
        if (type) parts.push(`-type ${type}`);
        if (name) parts.push(`-name ${shArg(name)}`);
        if (mtime !== undefined) parts.push(`-mtime -${mtime}`);
        if (size) parts.push(`-size ${size}`);
        const cmd = `${parts.join(" ")} 2>/dev/null | head -n ${limit}`;
        const result = await ssh.exec(cmd);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_grep ───────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_grep",
    {
      title: "Grep Files",
      description:
        "Search file contents on the remote host using `grep -rn`. Returns matching lines " +
        "with file:line:text. Use `include` to limit to a file glob.\n\n" +
        "Examples:\n" +
        "• { path:'/etc/nginx', pattern:'server_name', include:'*.conf' }\n" +
        "• { path:'/var/log', pattern:'ERROR', ignoreCase:true, contextLines:2 }\n" +
        "• { path:'/srv/app', pattern:'TODO', fixedString:true, exclude:'node_modules' }",
      inputSchema: z.object({
        path: z.string().describe("Root path to search in"),
        pattern: z.string().describe("Pattern (regex unless fixedString=true)"),
        include: z.string().optional().describe("Only search files matching this glob, e.g. '*.ts'"),
        exclude: z.string().optional().describe("Skip files matching this glob"),
        ignoreCase: z.boolean().default(false).describe("Case-insensitive"),
        fixedString: z.boolean().default(false).describe("Treat pattern as literal (-F)"),
        maxResults: z.number().int().min(1).max(10_000).default(500).describe("Cap on matches"),
        contextLines: z.number().int().min(0).max(20).default(0).describe("Context lines (-C)"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: p, pattern, include, exclude, ignoreCase, fixedString, maxResults, contextLines }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const flags: string[] = ["-rn", "--color=never", "-D", "skip"];
        if (ignoreCase) flags.push("-i");
        if (fixedString) flags.push("-F");
        if (contextLines > 0) flags.push(`-C ${contextLines}`);
        if (include) flags.push(`--include=${shArg(include)}`);
        if (exclude) flags.push(`--exclude=${shArg(exclude)}`);
        const cmd = `grep ${flags.join(" ")} -- ${shArg(pattern)} ${shArg(safe)} 2>/dev/null | head -n ${maxResults}`;
        const result = await ssh.exec(cmd);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_disk_usage ─────────────────────────────────────────────────────────

  server.registerTool(
    "fs_disk_usage",
    {
      title: "Disk Usage",
      description:
        "Show df + du. By default `du -x` stays on a single filesystem. When path='/' summary " +
        "is forced unless explicitly disabled, since a full / walk can take minutes.",
      inputSchema: z.object({
        path: z.string().default("/").describe("Path to check"),
        summary: z.boolean().optional().describe("Force summary (du -sh). Defaults to true when path='/'"),
        crossFilesystems: z.boolean().default(false).describe("Cross filesystem boundaries (omit -x)"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ path: p, summary, crossFilesystems }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const useSummary = summary ?? safe === "/";
        const xFlag = crossFilesystems ? "" : "-x ";
        const dfResult = await ssh.exec("df -h", { timeoutMs: 15_000 });
        const duCmd = useSummary
          ? `du ${xFlag}-sh -- ${shArg(safe)}`
          : `du ${xFlag}-h --max-depth=1 -- ${shArg(safe)} 2>/dev/null | sort -rh | head -30`;
        const duResult = await ssh.exec(duCmd, { timeoutMs: 60_000 });
        const text =
          `=== Filesystem Usage ===\n${dfResult.stdout}\n\n=== Path Usage: ${safe} ===\n${duResult.stdout}` +
          (duResult.timedOut ? "\n[du timed out]" : "");
        return ok(text);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── fs_symlink ────────────────────────────────────────────────────────────

  server.registerTool(
    "fs_symlink",
    {
      title: "Create Symlink",
      description: "Create a symlink via SFTP. With force=true, removes any existing symlink at linkPath first.",
      inputSchema: z.object({
        target: z.string().describe("What the symlink points to"),
        linkPath: z.string().describe("Path of the new symlink"),
        force: z.boolean().default(false).describe("Replace existing symlink"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ target, linkPath, force }) => {
      try {
        // target may be relative; only validate linkPath against allowlist.
        const safeLink = assertRemotePath(linkPath, "linkPath");
        const sftp = await ssh.getSftp();
        if (force) {
          try { await sftpUnlink(sftp, safeLink); } catch { /* nothing to remove */ }
        }
        await sftpSymlink(sftp, target, safeLink);
        return ok(`Symlink created: ${safeLink} → ${target}`);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
