# Changelog

All notable changes to `remote-fs-mcp-server` are documented here.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.3.0] — 2026-05-24 — "Operational excellence + breadth"

### Added
- **Persistent audit log** (`src/audit-log.ts`) — every tool call lands in `~/.remote-fs-mcp/audit.log` as NDJSON with redacted args. Rotated at 10 MB, 5-file retention. Override path with `MCP_AUDIT_LOG_PATH`; disable with `MCP_AUDIT_LOG_PATH=off`.
- **Prometheus `/metrics` endpoint** (`src/metrics.ts`) — counters (`tool_calls_total`, `ssh_*`), histogram (`tool_duration_seconds`), gauges (`current_sessions`, `ssh_connected`). Bearer-protected on the HTTP transport.
- **Auto-retry on transient errors** (`src/retry.ts`) — `ECONNRESET`, `EPIPE`, `Channel open failure`, etc. trigger one automatic reconnect+retry inside `ssh.exec()`.
- **`/healthz` alias** for K8s-style probes.
- **Secret-pattern redaction** (`src/redact.ts`) — AWS keys, GitHub/GitLab tokens, JWTs, PEM private keys, Bearer headers, `password=` style assignments scrubbed from audit logs and error messages.
- **8 Docker tools**: `docker_ps`, `docker_logs`, `docker_inspect`, `docker_exec`, `docker_stats`, `docker_compose_up`, `docker_compose_down`, `docker_compose_logs`.
- **6 Git tools**: `git_status`, `git_log`, `git_diff`, `git_branch`, `git_pull`, `git_clone`.
- **5 Network tools**: `net_ping`, `net_dig`, `net_curl`, `net_listen_ports`, `net_traceroute`.
- **`exec_tail_follow`** — stream new log lines for N seconds with progress notifications.
- **`deploy_compose`** workflow — SFTP upload + (optional) pull + `docker compose up -d` + status, in one call. With `dryRun:true`.
- Integration test scaffold (`tests/integration-ssh.test.mjs`) — runs against a real sshd if `MCP_INTEGRATION_HOST` is set.
- Eval suite scaffold (`evals/scenarios.json` + `evals/run.mjs`) with 10 realistic LLM tasks.

### Changed
- Tool count: 45 → **66** (+47%).
- Test count: 87 → **131** (+51%).
- `ssh-client.exec()` now bumps `ssh_exec_total/truncated/timed_out/retries` metrics.
- `connect()`/`disconnect()` set the `ssh_connected` gauge.
- Audit log writes happen on every tool call (success or failure).

## [2.2.0] — 2026-05-24 — "Token efficiency + workflows"

### Added
- **Compact text formats** (T-1) — `fs_list`, `sftp_list`, `fs_stat`, `sftp_stat` default to line-per-entry compact output (~3× fewer tokens than v2.1 pretty JSON). Set `format:'detailed'` to opt back in.
- **Cursor pagination** (T-2) — `fs_list` returns `nextCursor`.
- **`outputSchema`** declared on every structured tool (T-3) — SDK-aware clients can drop redundant text content.
- **`since`/hash on `fs_read`** (T-4) — response includes `hash`; pass it back as `since` to get `{unchanged:true}` if content didn't change.
- **3 workflow tools** (T-6) — `deploy_static_site`, `restart_app`, `git_pull_and_restart`.
- **`dryRun`** (T-8) on `fs_rmdir` (recursive), `sftp_upload_dir`, `deploy_static_site`.
- **Actionable errors** (U-1) — 15 common error patterns now ship with a one-line "Hint:" telling the LLM how to recover.
- **Progress notifications** (U-6) — `sftp_upload_dir` and `deploy_static_site` emit MCP progress events when given a `progressToken`.

### Changed
- Tool count: 42 → 45 (+3 workflows).
- Test count: 56 → 87.

## [2.1.0] — 2026-05-24 — "Tighten v2"

### Added
- **SSH host-key verification** (S-1) — pin a `SHA256:…` fingerprint or use `~/.ssh/known_hosts`.
- **Path allowlist** (S-2) — `MCP_ALLOWED_REMOTE_ROOTS` and `MCP_ALLOWED_LOCAL_ROOTS`.
- **Read-only mode** (S-3) — `MCP_READ_ONLY=true` filters out every mutating tool.
- **Structured JSON logs** (O-1) — NDJSON to stderr.
- **Graceful shutdown** (R-C) — SIGINT/SIGTERM drains in-flight calls before exit.
- **`mcp_capabilities`** tool (U-2) — probes OS, init, package managers, Docker, sudo.
- **Examples in tool descriptions** (U-8) for the top 12 tools.
- 56 unit tests across `utils`, `path-guard`, `host-key`.

### Fixed
- R-1: `exec()` now kills on `stdoutOver || stderrOver`, not both.
- R-2: connect mutex rewritten as a chained queue Promise.
- R-3: empty-string `sudoPassword` now treated the same as missing.

## [2.0.0] — Initial hardened rewrite

### Added
- Shell-injection-safe (single-quote escaping via `shArg()`).
- SFTP-first file system (`fs_list`/`fs_read`/`fs_write`/`fs_stat`/etc. all use SFTP, not shell).
- Bounded execution (`timeout` + `maxBytes` per stream).
- Sudo password via stdin (never in argv).
- HTTP transport with bearer token auth, Origin allow-list, rate limiting.
- Per-session SSH state under HTTP (no cross-tenant hijacking).
- Connection mutex preventing FD leaks under parallel `ssh_connect`.
