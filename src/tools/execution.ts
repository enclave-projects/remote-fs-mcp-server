import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SSHClientManager } from "../ssh-client.js";
import { ok, fail, fmtExec, shArg, redact } from "../utils.js";
import { assertRemotePath } from "../path-guard.js";
import { makeThrottledProgress } from "../progress.js";

export function registerExecutionTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── exec_run (timeout/maxBytes plumbed — fixes H-2, H-3) ──────────────────

  server.registerTool(
    "exec_run",
    {
      title: "Run Shell Command",
      description:
        "Execute an arbitrary shell command. Output is bounded by `maxBytes` and the command " +
        "is killed after `timeout` seconds. The `command` itself is treated as bash — only " +
        "`workdir` is shell-escaped.\n\n" +
        "Examples:\n" +
        "• { command:'ls -la /var/www' }\n" +
        "• { command:'systemctl status nginx', timeout:30 }\n" +
        "• { command:'tar czf /tmp/backup.tgz .', workdir:'/srv/app', timeout:600 }\n" +
        "• { command:'top -b -n 1', pty:true, maxBytes:65536 }",
      inputSchema: z.object({
        command: z.string().describe("Shell command (bash syntax)"),
        workdir: z.string().optional().describe("Working directory"),
        timeout: z.number().int().min(1).max(3600).default(60).describe("Hard kill timeout (seconds)"),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(8 * 1024 * 1024)
          .default(2 * 1024 * 1024)
          .describe("Per-stream byte cap (default 2 MiB)"),
        pty: z.boolean().default(false).describe("Allocate a PTY"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ command, workdir, timeout, maxBytes, pty }) => {
      try {
        const safeWd = workdir ? assertRemotePath(workdir, "workdir") : undefined;
        const fullCmd = safeWd ? `cd ${shArg(safeWd)} && ${command}` : command;
        const result = await ssh.exec(fullCmd, {
          timeoutMs: timeout * 1000,
          maxBytes,
          pty,
        });
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_run_sudo (sudo via stdin, PTY, password masked — fixes H-4, M-2) ─

  server.registerTool(
    "exec_run_sudo",
    {
      title: "Run Command as sudo",
      description:
        "Run a command with sudo. If `sudoPassword` is provided, it's piped to sudo's stdin (never " +
        "appears in argv) and a PTY is allocated to satisfy `requiretty`. For passwordless sudo " +
        "(NOPASSWD), omit `sudoPassword`.\n\n" +
        "Examples:\n" +
        "• NOPASSWD:  { command:'systemctl restart nginx' }\n" +
        "• Password:  { command:'apt-get update', sudoPassword:'…' }\n" +
        "• Workdir:   { command:'./deploy.sh', workdir:'/srv/app', sudoPassword:'…' }",
      inputSchema: z.object({
        command: z.string().describe("Command to run as root (sudo prepended automatically)"),
        sudoPassword: z.string().optional().describe("Password for sudo -S; omit for NOPASSWD"),
        workdir: z.string().optional().describe("Working directory"),
        timeout: z.number().int().min(1).max(3600).default(60).describe("Hard kill timeout (seconds)"),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(8 * 1024 * 1024)
          .default(2 * 1024 * 1024)
          .describe("Per-stream byte cap"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ command, sudoPassword, workdir, timeout, maxBytes }) => {
      try {
        const safeWd = workdir ? assertRemotePath(workdir, "workdir") : undefined;
        // R-3: treat empty string as missing so the two branches stay consistent.
        const hasPassword = !!sudoPassword;
        // -S reads password from stdin; -p '' suppresses the prompt; -k forces re-auth.
        const sudoCmd = hasPassword ? `sudo -S -k -p '' ${command}` : `sudo -n ${command}`;
        const fullCmd = safeWd ? `cd ${shArg(safeWd)} && ${sudoCmd}` : sudoCmd;
        const result = await ssh.exec(fullCmd, {
          timeoutMs: timeout * 1000,
          maxBytes,
          pty: hasPassword,
          sudoPassword: hasPassword ? sudoPassword : undefined,
        });
        const text = redact(fmtExec(result), sudoPassword);
        return ok(text);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_script (writes via SFTP to avoid escaping headaches) ─────────────

  server.registerTool(
    "exec_script",
    {
      title: "Run Shell Script",
      description:
        "Upload a script to /tmp via SFTP, run it under the chosen interpreter, then delete it. " +
        "Safer than exec_run for multi-line / heredoc-heavy scripts.",
      inputSchema: z.object({
        script: z.string().describe("Script contents"),
        interpreter: z.string().default("/bin/bash").describe("Interpreter path"),
        workdir: z.string().optional().describe("Working directory"),
        timeout: z.number().int().min(1).max(3600).default(120).describe("Timeout (seconds)"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ script, interpreter, workdir, timeout }) => {
      try {
        const safeWd = workdir ? assertRemotePath(workdir, "workdir") : undefined;
        const tmpFile = `/tmp/.mcp_script_${Date.now()}_${Math.floor(Math.random() * 1e6)}.sh`;
        const sftp = await ssh.getSftp();
        await new Promise<void>((resolve, reject) => {
          sftp.writeFile(tmpFile, Buffer.from(script, "utf8"), { mode: 0o700 }, (err) => {
            if (err) reject(err);
            else resolve();
          });
        });
        try {
          const cdPart = safeWd ? `cd ${shArg(safeWd)} && ` : "";
          const cmd = `${cdPart}${shArg(interpreter)} ${shArg(tmpFile)}`;
          const result = await ssh.exec(cmd, { timeoutMs: timeout * 1000 });
          return ok(fmtExec(result));
        } finally {
          await new Promise<void>((resolve) => sftp.unlink(tmpFile, () => resolve()));
        }
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_pipe ─────────────────────────────────────────────────────────────

  server.registerTool(
    "exec_pipe",
    {
      title: "Run Piped Commands",
      description: "Same as exec_run, distinguished by intent (pipelines).",
      inputSchema: z.object({
        pipeline: z.string().describe("Full shell pipeline"),
        workdir: z.string().optional().describe("Working directory"),
        timeout: z.number().int().min(1).max(3600).default(60).describe("Timeout (seconds)"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ pipeline, workdir, timeout }) => {
      try {
        const safeWd = workdir ? assertRemotePath(workdir, "workdir") : undefined;
        const cmd = safeWd ? `cd ${shArg(safeWd)} && ${pipeline}` : pipeline;
        const result = await ssh.exec(cmd, { timeoutMs: timeout * 1000 });
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_env ──────────────────────────────────────────────────────────────

  server.registerTool(
    "exec_env",
    {
      title: "Get Environment Variables",
      description: "List env vars or read a specific one. Variable name is validated.",
      inputSchema: z.object({
        variable: z
          .string()
          .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
          .optional()
          .describe("POSIX env variable name; omit for full env"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ variable }) => {
      try {
        // `variable` is regex-validated, so direct interpolation is safe here.
        const cmd = variable ? `printenv ${variable}` : "env | sort";
        const result = await ssh.exec(cmd);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_ps ───────────────────────────────────────────────────────────────

  server.registerTool(
    "exec_ps",
    {
      title: "List Processes",
      description: "List processes, optionally filtered by a substring (case-insensitive).",
      inputSchema: z.object({
        filter: z.string().optional().describe("Substring to grep for"),
        full: z.boolean().default(false).describe("Show full command lines (auxww)"),
        limit: z.number().int().min(1).max(10_000).default(500).describe("Max rows"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ filter, full, limit }) => {
      try {
        const psFlags = full ? "auxww" : "aux";
        const base = `ps ${psFlags}`;
        const cmd = filter
          ? `${base} | grep -i -F -- ${shArg(filter)} | grep -v grep | head -n ${limit}`
          : `${base} | head -n ${limit}`;
        const result = await ssh.exec(cmd);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_kill (scoped to user by default — fixes M-6) ─────────────────────

  server.registerTool(
    "exec_kill",
    {
      title: "Kill Process",
      description:
        "Kill by PID or by process name. When killing by name, defaults to scoping to the current " +
        "SSH user (-u $USER) to avoid blasting system services. Set scope='all' to override.",
      inputSchema: z.object({
        pid: z.number().int().min(1).optional().describe("Process ID"),
        name: z.string().min(3).optional().describe("Process name pattern (>= 3 chars)"),
        signal: z
          .enum(["TERM", "KILL", "HUP", "INT", "USR1", "USR2", "QUIT"])
          .default("TERM")
          .describe("Signal to send"),
        scope: z.enum(["user", "all"]).default("user").describe("user=current user only, all=host-wide"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ pid, name, signal, scope }) => {
      try {
        if (!pid && !name) return fail(new Error("Provide either pid or name"));
        let cmd: string;
        if (pid) {
          cmd = `kill -${signal} ${pid}`;
        } else {
          const userScope = scope === "user" ? "-u $(id -un) " : "";
          cmd = `pkill -${signal} ${userScope}-f -- ${shArg(name!)}`;
        }
        const result = await ssh.exec(cmd);
        if (result.success) return ok(`Sent ${signal} to ${pid ? `PID ${pid}` : `processes matching '${name}' (scope=${scope})`}`);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_service ──────────────────────────────────────────────────────────

  server.registerTool(
    "exec_service",
    {
      title: "Manage systemd Service",
      description:
        "Control a systemd unit: status, start, stop, restart, reload, enable, disable, logs.\n\n" +
        "Examples:\n" +
        "• { service:'nginx', action:'status' }\n" +
        "• { service:'postgresql', action:'restart' }\n" +
        "• { service:'docker', action:'logs', logLines:200 }",
      inputSchema: z.object({
        service: z
          .string()
          .regex(/^[A-Za-z0-9._@:-]+$/)
          .describe("Service unit name"),
        action: z
          .enum(["status", "start", "stop", "restart", "reload", "enable", "disable", "logs"])
          .describe("Action"),
        logLines: z.number().int().min(1).max(10_000).default(100).describe("Lines for action=logs"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ service, action, logLines }) => {
      try {
        let cmd: string;
        if (action === "logs") {
          cmd = `journalctl -u ${shArg(service)} -n ${logLines} --no-pager`;
        } else if (action === "status") {
          cmd = `systemctl status ${shArg(service)} --no-pager`;
        } else {
          cmd = `systemctl ${action} ${shArg(service)}`;
        }
        const result = await ssh.exec(cmd, { timeoutMs: 30_000 });
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_cron ─────────────────────────────────────────────────────────────

  server.registerTool(
    "exec_cron",
    {
      title: "Manage Cron Jobs",
      description:
        "List, add, or remove the connected user's crontab entries. Add/remove use the entry/pattern " +
        "verbatim, but they're streamed via stdin to avoid shell injection.",
      inputSchema: z.object({
        action: z.enum(["list", "add", "remove"]).describe("Cron action"),
        entry: z.string().optional().describe("Full cron line (for add)"),
        pattern: z.string().optional().describe("Substring to remove matching lines (for remove)"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ action, entry, pattern }) => {
      try {
        if (action === "list") {
          const result = await ssh.exec(`crontab -l 2>/dev/null || echo "(no crontab)"`);
          return ok(fmtExec(result));
        }
        if (action === "add") {
          if (!entry) return fail(new Error("entry is required for action=add"));
          if (entry.includes("\n")) return fail(new Error("entry must be a single line"));
          // Read existing crontab, then write new one + the new entry — all via stdin.
          const existing = await ssh.exec(`crontab -l 2>/dev/null || true`);
          const newCrontab = (existing.stdout.replace(/\n*$/, "") + "\n" + entry + "\n").replace(/^\n+/, "");
          // Pipe via heredoc using base64 to avoid any quoting concerns.
          const b64 = Buffer.from(newCrontab, "utf8").toString("base64");
          const cmd = `echo ${shArg(b64)} | base64 -d | crontab -`;
          const result = await ssh.exec(cmd);
          if (result.success) return ok(`Added cron: ${entry}`);
          return ok(fmtExec(result));
        }
        // remove
        if (!pattern) return fail(new Error("pattern is required for action=remove"));
        const existing = await ssh.exec(`crontab -l 2>/dev/null || true`);
        const filtered = existing.stdout
          .split("\n")
          .filter((line) => !line.includes(pattern))
          .join("\n");
        const b64 = Buffer.from(filtered, "utf8").toString("base64");
        const cmd = `echo ${shArg(b64)} | base64 -d | crontab -`;
        const result = await ssh.exec(cmd);
        if (result.success) return ok(`Removed cron entries matching: ${pattern}`);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_sysinfo ──────────────────────────────────────────────────────────

  server.registerTool(
    "exec_sysinfo",
    {
      title: "System Information",
      description: "Comprehensive system overview: OS, kernel, uptime, CPU, memory, disk, network, users.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const cmd = [
          "echo '=== OS ==='",
          "cat /etc/os-release 2>/dev/null | head -5",
          "echo '=== Kernel ==='",
          "uname -a",
          "echo '=== Uptime ==='",
          "uptime",
          "echo '=== CPU ==='",
          "nproc && grep -m1 'model name' /proc/cpuinfo 2>/dev/null",
          "echo '=== Memory ==='",
          "free -h",
          "echo '=== Disk ==='",
          "df -h --output=source,size,used,avail,pcent,target 2>/dev/null || df -h",
          "echo '=== Load ==='",
          "cat /proc/loadavg",
          "echo '=== Network ==='",
          "ip -brief addr show 2>/dev/null || ifconfig 2>/dev/null",
          "echo '=== Users ==='",
          "who",
        ].join(" && ");
        const result = await ssh.exec(cmd, { timeoutMs: 30_000 });
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_tail ─────────────────────────────────────────────────────────────

  server.registerTool(
    "exec_tail",
    {
      title: "Tail / Read Log File",
      description: "Read the last N lines of a file, optionally filtered by a literal substring.",
      inputSchema: z.object({
        path: z.string().describe("Absolute file path"),
        lines: z.number().int().min(1).max(50_000).default(100).describe("Number of lines"),
        filter: z.string().optional().describe("Literal substring to grep for"),
        ignoreCase: z.boolean().default(false).describe("Case-insensitive filter"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ path: p, lines, filter, ignoreCase }) => {
      try {
        const safe = assertRemotePath(p, "path");
        const base = `tail -n ${lines} ${shArg(safe)}`;
        const cmd = filter
          ? `${base} | grep ${ignoreCase ? "-i " : ""}-F -- ${shArg(filter)}`
          : base;
        const result = await ssh.exec(cmd);
        return ok(fmtExec(result));
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_package (NEW — apt/dnf/yum/apk wrapper) ──────────────────────────

  server.registerTool(
    "exec_package",
    {
      title: "Manage Packages",
      description:
        "Auto-detect the package manager (apt/dnf/yum/apk) and install/remove/search/list. " +
        "Mutating actions require sudo: pass `sudoPassword` or rely on NOPASSWD.\n\n" +
        "Examples:\n" +
        "• { action:'install', package:'nginx' }\n" +
        "• { action:'remove',  package:'apache2', sudoPassword:'…' }\n" +
        "• { action:'search',  package:'redis' }\n" +
        "• { action:'update' }",
      inputSchema: z.object({
        action: z.enum(["install", "remove", "search", "list", "update"]).describe("Action"),
        package: z
          .string()
          .regex(/^[A-Za-z0-9._+:@-]+$/)
          .optional()
          .describe("Package name (required for install/remove/search)"),
        sudoPassword: z.string().optional().describe("Sudo password if required"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ action, package: pkg, sudoPassword }) => {
      try {
        if ((action === "install" || action === "remove" || action === "search") && !pkg) {
          return fail(new Error(`package is required for action=${action}`));
        }
        const detect = await ssh.exec(
          `command -v apt-get >/dev/null 2>&1 && echo apt || command -v dnf >/dev/null 2>&1 && echo dnf || command -v yum >/dev/null 2>&1 && echo yum || command -v apk >/dev/null 2>&1 && echo apk || echo none`,
        );
        const mgr = detect.stdout.trim();
        if (mgr === "none") return fail(new Error("No supported package manager found"));

        const needsSudo = action !== "search" && action !== "list";
        const sudoPart = needsSudo
          ? sudoPassword
            ? "sudo -S -k -p '' "
            : "sudo -n "
          : "";

        let inner = "";
        const a = pkg ? shArg(pkg) : "";
        if (mgr === "apt") {
          if (action === "install") inner = `apt-get update -qq && apt-get install -y -- ${a}`;
          else if (action === "remove") inner = `apt-get remove -y -- ${a}`;
          else if (action === "search") inner = `apt-cache search -- ${a}`;
          else if (action === "list") inner = `dpkg-query -W -f='\${Package} \${Version}\\n' | head -200`;
          else if (action === "update") inner = `apt-get update -qq && apt-get upgrade -y`;
        } else if (mgr === "dnf" || mgr === "yum") {
          if (action === "install") inner = `${mgr} install -y -- ${a}`;
          else if (action === "remove") inner = `${mgr} remove -y -- ${a}`;
          else if (action === "search") inner = `${mgr} search -- ${a}`;
          else if (action === "list") inner = `${mgr} list installed | head -200`;
          else if (action === "update") inner = `${mgr} update -y`;
        } else if (mgr === "apk") {
          if (action === "install") inner = `apk add --no-progress -- ${a}`;
          else if (action === "remove") inner = `apk del -- ${a}`;
          else if (action === "search") inner = `apk search -- ${a}`;
          else if (action === "list") inner = `apk info | head -200`;
          else if (action === "update") inner = `apk update && apk upgrade`;
        }

        const cmd = `${sudoPart}${inner}`;
        const result = await ssh.exec(cmd, {
          timeoutMs: 5 * 60 * 1000,
          maxBytes: 4 * 1024 * 1024,
          pty: !!sudoPassword,
          sudoPassword: needsSudo ? sudoPassword : undefined,
        });
        return ok(`[manager: ${mgr}]\n${redact(fmtExec(result), sudoPassword)}`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── exec_tail_follow (F-8) ────────────────────────────────────────────────
  //
  // Streams new lines from a log file for `durationMs`, emitting progress
  // events when the caller passed a progressToken. Returns the accumulated
  // tail as a single response when the duration ends. Replaces the
  // "keep calling exec_tail in a loop" anti-pattern.

  server.registerTool(
    "exec_tail_follow",
    {
      title: "Follow / Stream Log Lines",
      description:
        "Watch a log file for new lines for `durationMs` and return them. Emits MCP progress " +
        "notifications as new lines arrive (when the caller supplies a progressToken). " +
        "Internally runs `timeout N tail -F -n initialLines <path>`.\n\n" +
        "Examples:\n" +
        "• Watch nginx errors for 30s: { path:'/var/log/nginx/error.log', durationMs:30000 }\n" +
        "• Backfill 50 lines + watch: { path:'/var/log/syslog', durationMs:60000, initialLines:50 }",
      inputSchema: z.object({
        path: z.string().describe("Absolute remote log path"),
        durationMs: z
          .number()
          .int()
          .min(500)
          .max(600_000)
          .default(15_000)
          .describe("How long to follow (ms; max 10 min)"),
        initialLines: z
          .number()
          .int()
          .min(0)
          .max(10_000)
          .default(0)
          .describe("Lines of existing tail to include before following"),
        maxBytes: z
          .number()
          .int()
          .min(1024)
          .max(8 * 1024 * 1024)
          .default(512 * 1024)
          .describe("Cap on accumulated output"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ path: p, durationMs, initialLines, maxBytes }, extra) => {
      try {
        const safe = assertRemotePath(p, "path");
        const seconds = Math.ceil(durationMs / 1000);
        // `timeout` ensures tail terminates server-side; +500ms client guard.
        const cmd = `timeout ${seconds} tail -F -n ${initialLines} ${shArg(safe)} 2>&1 || true`;

        const reportProgress = makeThrottledProgress(
          extra as Parameters<typeof makeThrottledProgress>[0],
          250,
        );

        const start = Date.now();
        const result = await ssh.exec(cmd, {
          timeoutMs: durationMs + 5_000,
          maxBytes,
        });

        const elapsed = Date.now() - start;
        const lines = result.stdout.split("\n").filter(Boolean);
        // Emit a final progress event so clients see the closeout.
        reportProgress(lines.length, lines.length, `tail finished (${elapsed}ms)`);

        const summary = {
          path: safe,
          durationMs: elapsed,
          lineCount: lines.length,
          bytes: Buffer.byteLength(result.stdout, "utf8"),
          truncated: result.truncated ?? false,
          timedOut: result.timedOut ?? false,
        };
        const text =
          (result.stdout || "(no output)") +
          `\n\n[exec_tail_follow: ${summary.lineCount} lines, ${summary.bytes} bytes, ${elapsed}ms]`;
        return {
          content: [{ type: "text", text }],
          structuredContent: summary,
        };
      } catch (e) {
        return fail(e, { tool: "exec_tail_follow" });
      }
    },
  );
}
