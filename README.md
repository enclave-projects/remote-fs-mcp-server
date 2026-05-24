# remote-fs-mcp-server

Hardened SSH MCP server. Gives any MCP client (Claude Desktop, Cursor, Kiro CLI, etc.) full control over a remote Linux server: file system, shell execution, process management, systemd, cron, packages, SFTP, **Docker, Git, network diagnostics** — with proper input escaping, bounded execution, host-key pinning, path allowlists, structured audit logs, and Prometheus metrics.

**v2.3** — Sprint 3 operational excellence + breadth on top of v2.2. See `SPRINT-3-PLAN.md` for the deep dive.

---

## What's new in v2.3

### Operational excellence
- **📒 Persistent audit log (S-6)**: every tool call lands in `~/.remote-fs-mcp/audit.log` (NDJSON, redacted args, rotated at 10 MB, 5-file retention). Override path with `MCP_AUDIT_LOG_PATH`; disable with `MCP_AUDIT_LOG_PATH=off`.
- **📈 Prometheus `/metrics` endpoint (O-2)**: counters (`tool_calls_total`, `ssh_*`), histogram (`tool_duration_seconds`), gauge (`current_sessions`, `ssh_connected`). Bearer-protected on the HTTP transport.
- **🛡️ Auto-retry on transient errors (R-A)**: `ECONNRESET`, `EPIPE`, `Channel open failure` and friends now trigger one automatic reconnect+retry inside `ssh.exec()`. The LLM never sees the transient.
- **🩺 `/healthz` alias**: K8s-style probe path alongside `/health`.
- **🔒 Secret-pattern redaction (S-7)**: AWS keys, GitHub/GitLab tokens, JWTs, PEM private keys, Bearer headers, `password=` style assignments — all scrubbed from audit logs and error messages automatically.

### Breadth — 19 new tools
- **🐳 Docker (8 tools)**: `docker_ps`, `docker_logs`, `docker_inspect`, `docker_exec`, `docker_stats`, `docker_compose_up`, `docker_compose_down`, `docker_compose_logs`.
- **🌳 Git (6 tools)**: `git_status`, `git_log`, `git_diff`, `git_branch`, `git_pull`, `git_clone`.
- **🌐 Network (5 tools)**: `net_ping`, `net_dig`, `net_curl`, `net_listen_ports`, `net_traceroute`.
- **📡 `exec_tail_follow`**: stream new log lines for N seconds with progress notifications. Replaces the "keep calling exec_tail in a loop" anti-pattern.
- **🚀 `deploy_compose` workflow**: SFTP upload + (optional) pull + `docker compose up -d` + status, in one call. With `dryRun:true` for safe previews.

### Quality
- **🧪 110+ unit tests** (was 87): added `metrics`, `retry`, `redact`, `audit-log` test files.
- **🔬 Integration test scaffold (Q-2)**: `npm run test:integration` runs against a real sshd if `MCP_INTEGRATION_HOST` is set.
- **📐 Eval suite scaffold (Q-4)**: `evals/scenarios.json` with 10 realistic LLM tasks; `evals/run.mjs --list` shows the matrix. Real LLM execution lands in Sprint 4.

---

## What's new in v2.2

- **🪙 Compact text formats (T-1)**: `fs_list`, `sftp_list`, `fs_stat`, `sftp_stat` default to line-per-entry compact output — ~3× fewer tokens than the v2.1 pretty JSON. Set `format:'detailed'` to opt back in.
- **🪙 Cursor pagination (T-2)**: `fs_list` returns `nextCursor`; pass it back to fetch the next page. No more dead-end `[truncated]`.
- **🪙 outputSchema everywhere (T-3)**: structured tools declare Zod output schemas. SDK-aware clients can drop the redundant text content.
- **🪙 since/hash on `fs_read` (T-4)**: response includes `hash`. Pass it back as `since` on the next call — when content unchanged, response is just `{unchanged:true,hash}` (~30 bytes). Huge win for log-tail polling loops.
- **🚀 Workflow tools (T-6)**: `deploy_static_site`, `restart_app`, `git_pull_and_restart` collapse 4-7 step LLM dialogues into one tool call.
- **🛡️ dryRun (T-8)**: `fs_rmdir` (recursive), `sftp_upload_dir`, and `deploy_static_site` accept `dryRun:true` to preview without applying.
- **🧠 Actionable errors (U-1)**: 15 common error patterns now ship with a one-line "Hint:" telling the LLM how to recover.
- **📡 Progress notifications (U-6)**: `sftp_upload_dir` and `deploy_static_site` emit MCP progress events when the caller passes a `progressToken`.
- **🧪 86 unit tests**: foundation modules covered.

---

## What's new in v2.1

- **🔐 SSH host-key verification (S-1)**: pin a `SHA256:...` fingerprint or use `~/.ssh/known_hosts`; refuse on mismatch with `strictHostKeyChecking`. New fields on `ssh_connect`.
- **🔐 Path allowlist (S-2)**: `MCP_ALLOWED_REMOTE_ROOTS` and `MCP_ALLOWED_LOCAL_ROOTS` env vars restrict every path-taking tool. Defense in depth even when `exec_run` is enabled.
- **🔐 Read-only mode (S-3)**: `MCP_READ_ONLY=true` filters out every mutating tool at registration; the LLM never sees them. `exec_service` is auto-narrowed to `status`/`logs` only.
- **📊 Structured JSON logs (O-1)**: NDJSON to stderr with timestamp, level, sessionId, tool, durationMs, ok, errorClass. Honours `LOG_LEVEL`.
- **🧱 Graceful shutdown (R-C)**: SIGINT/SIGTERM stops accepting new HTTP, drains in-flight tool calls (30s deadline), parallel-disconnects all SSH sessions, exits cleanly.
- **🛠️ `mcp_capabilities` tool (U-2)**: one call probes OS, init system, package managers, container runtimes, common tools, sudo privileges, and disk free.
- **🛠️ Examples in tool descriptions (U-8)**: top 12 tools now include 2-6 worked examples in their `description` so the LLM hallucinates fewer args.
- **🧪 Unit tests (Q-1)**: 56 tests across `utils`, `path-guard`, `host-key`. Run with `npm test`.

---

## What's new in v2.0

- **Shell-injection-safe**: every user-supplied path/argument is single-quote-escaped via `shArg()`.
- **SFTP-first file system**: `fs_list`, `fs_read`, `fs_write`, `fs_append`, `fs_stat`, `fs_delete`, `fs_move`, `fs_mkdir`, `fs_rmdir`, `fs_chmod`, `fs_symlink` all use the SFTP subsystem — no shell, no injection surface, faster.
- **Bounded execution**: every `exec_*` enforces `timeout` (default 60s) and `maxBytes` (default 2 MiB per stream). No more OOM via `cat /dev/zero`.
- **Sudo password via stdin**: never appears in argv on the remote.
- **HTTP transport now requires `MCP_AUTH_TOKEN`**, binds to `127.0.0.1` by default, supports Origin allow-listing and rate limiting.
- **Per-session SSH state under HTTP**: each MCP session gets its own SSH connection; no more cross-tenant hijacking.
- **Connection mutex** prevents FD leaks under parallel `ssh_connect` calls.
- **Auto-reconnect tool**: `ssh_reconnect` reuses the cached config.
- **New tools**: `fs_grep`, `sftp_upload_dir`, `sftp_download_dir`, `exec_package`.
- **Structured output**: status, stat, list tools return both human-readable text and `structuredContent`.

---

## Installation

```bash
git clone https://github.com/your-org/remote-fs-mcp-server
cd remote-fs-mcp-server
npm install
npm run build
```

---

## Usage

### With Claude Desktop / Cursor / Kiro CLI (stdio)

`claude_desktop_config.json` / `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "remote-fs": {
      "command": "node",
      "args": ["C:\\Users\\LENOVO\\Desktop\\Application\\mcp-server\\remote-ssh\\dist\\index.js"]
    }
  }
}
```

### HTTP Mode

```bash
TRANSPORT=http \
PORT=3000 \
MCP_AUTH_TOKEN=$(openssl rand -hex 32) \
node dist/index.js
```

Clients must send `Authorization: Bearer <token>` on every `/mcp` request. The server binds to `127.0.0.1` by default. To listen on all interfaces, set `HTTP_BIND_ADDR=0.0.0.0` — only do this behind a firewall and TLS-terminating proxy.

### Auto-connect on startup (optional)

Set `SSH_HOST` and `SSH_AUTH_MODE` (plus mode-specific vars) in the environment and the server will run `ssh_connect` automatically. See `.env.example` for the full list.

---

## Authentication Modes

```jsonc
// Password
{ "host":"1.2.3.4", "username":"ubuntu", "authMode":"password", "password":"…" }

// Private key file
{ "host":"1.2.3.4", "username":"ec2-user", "authMode":"key_path", "privateKeyPath":"/home/me/.ssh/key.pem" }

// Inline key (CI / containers)
{ "host":"1.2.3.4", "username":"root", "authMode":"key_inline", "privateKeyInline":"-----BEGIN OPENSSH…" }

// Encrypted key + passphrase
{ "host":"1.2.3.4", "username":"ubuntu", "authMode":"key_passphrase", "privateKeyPath":"/home/me/.ssh/enc", "passphrase":"…" }

// SSH agent
{ "host":"1.2.3.4", "username":"ubuntu", "authMode":"agent" }
```

---

## All Tools

### Connection
| Tool | Purpose |
|---|---|
| `ssh_connect` | Open a session |
| `ssh_disconnect` | Close it |
| `ssh_status` | Connection state (host, port, user, mode, uptime) |
| `ssh_reconnect` | Reconnect with the cached config |

### File system (SFTP-based)
| Tool | Purpose |
|---|---|
| `fs_list` | List directory (recursive, paginated) |
| `fs_read` | Read file (text/base64, with line range, byte cap) |
| `fs_write` | Overwrite file (text or base64) |
| `fs_append` | Append to file |
| `fs_delete` | Delete file |
| `fs_move` | Rename/move |
| `fs_copy` | Copy on remote (cp -r) |
| `fs_mkdir` | Create directory (recursive) |
| `fs_rmdir` | Remove directory |
| `fs_stat` | File metadata |
| `fs_chmod` | Change permissions |
| `fs_chown` | Change ownership |
| `fs_find` | Search by name/type/size/mtime |
| `fs_grep` | Grep file contents |
| `fs_disk_usage` | df + du |
| `fs_symlink` | Create symlink |

### Execution
| Tool | Purpose |
|---|---|
| `exec_run` | Run any shell command (with timeout + output cap) |
| `exec_run_sudo` | Run with sudo (password via stdin, never in argv) |
| `exec_script` | Upload a script via SFTP and run it |
| `exec_pipe` | Same as exec_run, intent-tagged for pipelines |
| `exec_env` | Read environment variables |
| `exec_ps` | List processes |
| `exec_kill` | Kill by PID or name (scoped to current user by default) |
| `exec_service` | systemd: status/start/stop/restart/reload/enable/disable/logs |
| `exec_cron` | List/add/remove cron entries (stdin-piped, no shell injection) |
| `exec_package` | apt/dnf/yum/apk wrapper (install/remove/search/list/update) |
| `exec_sysinfo` | Full system overview |
| `exec_tail` | Tail a log file |

### SFTP
| Tool | Purpose |
|---|---|
| `sftp_upload` | Upload a single file |
| `sftp_upload_dir` | Recursively upload a directory tree |
| `sftp_download` | Download a single file |
| `sftp_download_dir` | Recursively download a directory tree |
| `sftp_list` | List directory with attributes |
| `sftp_mkdir` | Create directory (single level) |
| `sftp_delete` | Delete file |
| `sftp_rename` | Rename/move |
| `sftp_stat` | File attributes |

---

## Example Session

```text
ssh_connect       { host:"1.2.3.4", username:"ubuntu", authMode:"key_path", privateKeyPath:"/home/me/.ssh/key" }
fs_list           { path:"/var/www" }
fs_read           { path:"/etc/nginx/nginx.conf" }
fs_grep           { path:"/etc/nginx", pattern:"server_name", include:"*.conf" }
fs_write          { path:"/etc/nginx/sites-available/app.conf", content:"…" }
exec_service      { service:"nginx", action:"reload" }
exec_tail         { path:"/var/log/nginx/error.log", lines:50 }
sftp_upload_dir   { localDir:"./build", remoteDir:"/var/www/app" }
ssh_disconnect
```

---

## Security Model

- **stdio** transport: trusts the controlling process implicitly (the operator's local LLM client).
- **HTTP** transport: requires a 16+ char bearer token, binds to localhost by default, supports Origin allow-listing for browser clients, rate-limited to 120 req/min/IP.
- **Singletons removed for HTTP**: each MCP session ID gets its own `SSHClientManager`; sessions never see each other's connections.
- **Shell injection**: every interpolated argument flows through `shArg()` (single-quoted POSIX escaping).
- **Output caps**: every command runs under a wall-clock timeout and a per-stream byte cap; on overflow the remote process is sent `KILL` and the response is marked `[truncated]`.
- **Sudo**: passwords are written to the remote process's stdin, not embedded in argv. PTY is allocated when a password is supplied so `Defaults requiretty` works.

See `SECURITY-AUDIT.md` for the full pre-rewrite findings list and how each was addressed.

---

## Development

```bash
npm run dev     # ts-node, no build needed
npm run build   # compile to dist/
npm start       # run compiled server
```

---

## License

MIT
