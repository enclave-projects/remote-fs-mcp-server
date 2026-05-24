# remote-fs-mcp-server — V3 Roadmap

**Date:** 2026-05-24
**Current version:** 2.0.0
**Prepared by:** Kiro CLI (skills: `mcp-builder`, `backend-design-review`)

This document covers two things:

1. **Re-audit of v2.0** — residual bugs/inconsistencies found while re-reading the v2.0 codebase end-to-end.
2. **Top-tier roadmap** — what to build to make this server best-in-class on performance, token efficiency, security, reliability, observability, usability, and breadth.

A "what to build first" milestone plan is at the bottom.

---

## Part 1 — Re-audit of v2.0

The v2.0 rewrite closed all 21 audit findings, but a careful re-read surfaced three residual correctness bugs and a handful of polish items.

### 🟠 R-1. `exec()` kill-on-overflow only fires when BOTH streams overflow

**Location:** `src/ssh-client.ts:235-247` (the two `stream.on("data", …)` handlers)

```ts
stream.on("data", (data: Buffer) => {
  …
  if (stdoutOver && stderrOver) killStream();
});
stream.stderr.on("data", (data: Buffer) => {
  …
  if (stdoutOver && stderrOver) killStream();
});
```

If a command writes only to stdout (e.g. `cat /dev/zero`), `stderrOver` stays `false` forever. The cap is honored locally — we stop appending — but the remote process keeps streaming gigabytes through the SSH channel until the wall-clock timeout fires (default 60s). That's:

- 60 seconds of wasted bandwidth
- 60 seconds of needless CPU on both ends
- Potential remote disk-full if the command was `tee` to a file

**Fix:** kill on `stdoutOver || stderrOver`. Patch in §"Residual bug fixes" below.

### 🟠 R-2. Connect mutex doesn't actually serialize 3+ concurrent calls

**Location:** `src/ssh-client.ts:84-96`

```ts
async connect(cfg: SSHConfig): Promise<string> {
  if (this.connectInflight) await this.connectInflight.catch(() => {});
  this.connectInflight = this.doConnect(cfg);
  …
}
```

Walk through three concurrent callers A, B, C:

1. A: `connectInflight` is null → sets it to `doConnectA`, awaits.
2. B: sees `doConnectA`, awaits it.
3. C: sees `doConnectA`, awaits it.
4. A finishes; A's `finally` sets `connectInflight = null`.
5. B's `await` resolves. B sets `connectInflight = doConnectB`. Awaits.
6. C's `await` (also on the same already-resolved `doConnectA`) resolves. C unconditionally executes `this.connectInflight = this.doConnect(cfg)` — **overwriting `doConnectB`**.

Now `doConnectB` and `doConnectC` are running concurrently. Same FD-leak race the v2 mutex was meant to fix.

**Fix:** chain on a queue Promise instead of awaiting the field:

```ts
private connectQueue: Promise<unknown> = Promise.resolve();

async connect(cfg: SSHConfig): Promise<string> {
  const next = this.connectQueue.then(
    () => this.doConnect(cfg),
    () => this.doConnect(cfg),
  );
  this.connectQueue = next.catch(() => {});
  return next;
}
```

Each new connect chains after the previous one settles, regardless of order or count. Patch below.

### 🟡 R-3. `exec_run_sudo` empty-string `sudoPassword` is inconsistent

**Location:** `src/tools/execution.ts:82-89` and `src/ssh-client.ts:228-230`

Two different branches make different decisions about whether a password is "set":

```ts
// In execution.ts: empty string takes the NOPASSWD path
const sudoCmd = sudoPassword ? `sudo -S …` : `sudo -n …`;
//              ^^^^^^^^^^^^^ falsy on ""

// In ssh-client.ts: empty string takes the write-to-stdin path
if (sudoPassword !== undefined) {
  stream.write(sudoPassword + "\n");
//              ^^^^^^^^^^^^^ writes "\n"
}
```

Net effect of `sudoPassword: ""`:
- Command line: `sudo -n …` (NOPASSWD mode)
- Stdin: `\n` is still written

Harmless in the common case, but confusing if a user accidentally passes `""` and gets unexpected behaviour, or if the pty handler interprets the stray newline.

**Fix:** treat falsy (empty) the same as missing in `ssh-client.exec()`:

```ts
if (sudoPassword) stream.write(sudoPassword + "\n");
```

Patch below.

### 🟢 R-4. Health endpoint discloses session count without auth

**Location:** `src/index.ts:181-188`

```ts
app.get("/health", (_req, res) => {
  res.json({ status: "ok", server: SERVER_NAME, version: SERVER_VERSION, sessions: sessions.size });
});
```

Anyone can hit `/health` (it's intentionally exempt from the bearer middleware) and learn how many sessions are active. This is mostly a fingerprinting concern — for a load balancer health check it's fine to reveal nothing more than `{status:"ok"}`.

**Suggestion:** drop `sessions` from the public health response. Keep an authenticated `/admin/stats` endpoint if you want richer telemetry.

### 🟢 R-5. No max-sessions cap on HTTP transport

**Location:** `src/index.ts:130` (`const sessions = new Map<string, Session>();`)

A token-holding client can call `initialize` repeatedly and create unbounded `SSHClientManager` instances (each idle, but still memory). Rate limiter caps RPS at 120/min, so worst case ~7200 sessions/hour, ~170k/day. Each session holds a few KB of state plus an event-emitter graph.

**Suggestion:** cap at e.g. 100 simultaneous sessions; reject `initialize` over the cap; reap sessions idle for >30 min.

### 🟢 R-6. `fs_grep` follows symlinks by default

`grep -rn` follows symlinks. A pathological symlink loop (`ln -s . loop`) inside the search root will spin until grep's own cycle detection kicks in (it usually handles this, but old grep on busybox doesn't).

**Suggestion:** add `-D skip` or `-r --no-messages` to skip device files / handle errors silently. Also add a `followSymlinks: boolean` parameter, default false.

### 🟢 R-7. `fs_read` slurps the whole file even for small line ranges

When `lineStart` / `lineEnd` are set, we currently `sftpReadFile` (full file up to `maxBytes`), then JS-slice. For a request like `fs_read({path:"/var/log/syslog", lineStart: 100, lineEnd: 110})`, we read the whole 1MB cap and discard 99% of it.

**Suggestion:** use `sftp.createReadStream` and stop reading once we have enough lines. Modest CPU/RAM win; bigger win for slow links.

### 🟢 R-8. Some annotations still slightly off

- `fs_chmod` `idempotentHint: true` — true for non-recursive, but recursive chmod over a tree where files come and go is non-idempotent.
- `fs_copy` is now correctly `destructiveHint: true` (good, fixed in v2).
- `exec_kill` `destructiveHint: true` — correct.

**Suggestion:** declare `idempotentHint` only for the strictly-idempotent path; surface the recursive flag's effect in the description.

---

## Part 2 — Top-tier roadmap

Categorized recommendations. Each item carries:
- **Impact**: 🔥 huge / ⭐ meaningful / · nice-to-have
- **Effort**: S (≤1 day) / M (≤1 week) / L (>1 week)

---

### 🚀 Performance

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| P-1 | **Parallel SFTP transfers in `sftp_upload_dir` / `sftp_download_dir`** with a configurable concurrency (default 4). Currently sequential; biggest single throughput win for typical deploys. | 🔥 | S |
| P-2 | **Stream-based `fs_read` for line ranges** — use `createReadStream` and stop on line N. | ⭐ | S |
| P-3 | **SSH compression** for slow links — enable `zlib@openssh.com` in `ConnectConfig.algorithms.compress`. Optional via env var. | ⭐ | S |
| P-4 | **Persistent exec channel pool** — ssh2 already multiplexes channels on one TCP session, so this is mostly already "free." But: if you spin up many fast `exec` calls in rapid succession, channel allocation latency adds up. A small ring buffer of pre-opened "shell" channels (instead of one channel per `exec`) would cut latency in half. Trade-off: shell channel state persists between calls. Keep current per-call channel as default; opt-in pool. | ⭐ | M |
| P-5 | **Local file content cache for `fs_read`** keyed on (path, mtime, size). Returns "unchanged since last call, hash = …" if the LLM re-reads the same file within a session. Saves both bandwidth and tokens. | 🔥 | M |
| P-6 | **Batched `fs_stat`** — accept an array of paths and return all results in one call. SFTP supports parallel requests on the subsystem; one round-trip for many files. | ⭐ | S |
| P-7 | **Lazy SFTP open** is already correct. **Lazy SSH connect** if env-var auto-connect is set but no tool has been called yet. | · | S |
| P-8 | **Connection idle timeout** — after N minutes of no tool calls, drop the SSH connection. Reconnect on next call (cached config). Frees server-side resources for stale sessions. | ⭐ | S |
| P-9 | **Backpressure-aware streams** — current `exec()` accumulates in JS strings. For genuinely large outputs, switch to a Buffer-array + `Buffer.concat` once at end. ~30% memory and CPU savings on multi-MB outputs. | ⭐ | S |

---

### 🪙 Token efficiency (LLM context budget)

This category is often overlooked. A single `fs_list` on a busy directory can blow ~40k tokens. Aggressive token reduction is one of the highest-ROI upgrades for LLM-driven workflows.

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| T-1 | **Compact text formats** — `fs_list` / `sftp_list` / `exec_ps` / `fs_find` should default to terse line-based output (`name\ttype\tsize\tmtime`), not pretty JSON. ~3× token reduction. Add `format: 'compact' \| 'detailed' \| 'json'` parameter; default = `compact`. | 🔥 | S |
| T-2 | **Cursor pagination instead of bool truncation** — return `nextCursor` opaque token; `[truncated]` is a dead end for the LLM. With cursor, the model knows to call again. | 🔥 | S |
| T-3 | **`outputSchema` declared on every structured tool** — clients that support it can suppress redundant `text` content (today every structured tool returns BOTH text and structuredContent; clients see both, doubling tokens). | 🔥 | M |
| T-4 | **Result diffing** — for tools the LLM calls repeatedly (`fs_read`, `ssh_status`, `exec_sysinfo`), include a content hash. Add a `since: <hash>` parameter; return `{unchanged: true}` if same. Saves tokens and signals "no news." | 🔥 | M |
| T-5 | **Smart truncation summaries** — instead of `[truncated at 1000 entries]`, say `1000 of 4823 entries returned (sorted by mtime desc); cursor=…`. Gives the LLM the info it needs to continue. | ⭐ | S |
| T-6 | **Workflow tools** — single tools that bundle a common flow:<br>• `deploy_static_site(localDir, remoteRoot, nginxSite)` — uploads + writes nginx config + reload.<br>• `restart_app(serviceName)` — `systemctl restart` + `tail -n 50` of journalctl.<br>• `git_pull_and_restart(repoDir, serviceName)`.<br>Skill: `mcp-builder` flags this as the top under-utilised technique. | 🔥 | M |
| T-7 | **Field selection** — let the caller specify which fields they want: `fs_stat({path, fields: ['size','mtime']})`. Trim the response. | ⭐ | S |
| T-8 | **`describe_only: true`** flag on destructive tools — return what *would* happen (e.g. "would delete 437 files totalling 2.1 GB") without doing it. Lets the LLM reason before committing. | 🔥 | M |
| T-9 | **Progressive disclosure**: `exec_sysinfo` defaults to a one-paragraph summary; `verbose: true` returns the full multi-section dump. | ⭐ | S |

---

### 🔐 Security

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| S-1 | **SSH host-key verification** — currently ssh2 accepts any host key. Support `hostHash` (fingerprint) and `known_hosts` matching. Without this, a MITM at the network layer can substitute an attacker host. | 🔥 | S |
| S-2 | **Path allowlist / denylist** — env-configurable: `MCP_ALLOWED_ROOTS=/var/www,/srv` rejects access outside those prefixes. Critical for production multi-tenant deploys. | 🔥 | S |
| S-3 | **Read-only mode** — env var `MCP_READ_ONLY=true` disables `exec_run`, `exec_run_sudo`, `fs_write`, `fs_append`, `fs_delete`, `fs_move`, `fs_copy`, `fs_mkdir`, `fs_rmdir`, `fs_chmod`, `fs_chown`, `sftp_upload*`, `sftp_delete`, `sftp_rename`, `exec_service` (mutating actions), `exec_cron`, `exec_kill`, `exec_package`. Audits / triage / monitoring use cases. | 🔥 | S |
| S-4 | **Per-tool ACL** — finer-grained: `MCP_DENY_TOOLS=exec_run_sudo,exec_package`. | ⭐ | S |
| S-5 | **Token rotation** — accept multiple tokens with optional expiry: `MCP_AUTH_TOKEN=tok1@2026-12-01,tok2@2027-06-01`. Enables rolling rotation without downtime. | ⭐ | M |
| S-6 | **Audit log** — every tool invocation appended (JSONL) with: timestamp, session, tool, redacted args, exit status, duration. Local file or syslog. | 🔥 | M |
| S-7 | **Secret-pattern detection** — scan tool args for things matching common secret patterns (AWS keys, JWT, GitHub tokens, RSA blocks) and warn/redact in the audit log. | ⭐ | M |
| S-8 | **mTLS support** — client cert verification on top of bearer for the HTTP transport. | ⭐ | M |
| S-9 | **Rate limit per tool**, not just per-IP — e.g. `exec_run_sudo` capped at 10/min/session even if other tools are unlimited. | ⭐ | S |
| S-10 | **Sandbox `exec_run`** — opt-in `sandbox: true` parameter that wraps the command in `firejail` / `bwrap` / `unshare` if installed, restricting fs and network access. | ⭐ | L |
| S-11 | **Drop empty-string `sudoPassword` to argv** — see R-3. | · | S |
| S-12 | **Refuse to run as root by default** in stdio mode unless `MCP_ALLOW_ROOT=1`. The MCP server itself should not need root; only the SSH user it connects as. | · | S |

---

### 🧱 Reliability

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| R-A | **Auto-retry on transient errors** — `ECONNRESET`, `EPIPE`, "Channel open failure" on a known-good command should attempt one reconnect (cached config) + retry. | 🔥 | M |
| R-B | **Circuit breaker on connect failures** — N consecutive failures within M seconds → refuse new connect attempts for a cooldown. Prevents an LLM in a tight loop from hammering a wrong-credential connect. | ⭐ | S |
| R-C | **Graceful shutdown** — SIGTERM / SIGINT: stop accepting new HTTP requests, wait for in-flight tool calls (with a 30s deadline), close all SSH sessions, exit. | 🔥 | S |
| R-D | **Connection liveness check** (`ssh_ping` tool that runs `echo ok`). Useful for the LLM to verify before a long workflow. | ⭐ | S |
| R-E | **Detect dead connections proactively** — TCP keepalive misses → mark connection dead; surface a clear error on next call ("connection lost: <reason>; call ssh_reconnect"). | ⭐ | S |
| R-F | **Crash recovery for HTTP transport** — write session metadata (sessionId → host/user) to a small SQLite file. After a process restart, sessions can resume by re-issuing `ssh_connect`. | · | L |

---

### 📊 Observability

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| O-1 | **Structured JSON logs to stderr** — every tool call: `{ts, level, sessionId, tool, durationMs, ok, errorClass}`. Correlatable, grep-able, ingestable. | 🔥 | S |
| O-2 | **`/metrics` endpoint** (Prometheus text format) — counters: tool calls by name, errors by class, ssh connects, ssh failures; histograms: tool latency, exec output bytes, ssh connect latency. | ⭐ | M |
| O-3 | **OpenTelemetry traces** — one span per tool call, with sub-spans for SSH exec and SFTP ops. | ⭐ | M |
| O-4 | **Verbose mode** — `MCP_DEBUG=1` logs every command sent over SSH (with redacted secrets). | ⭐ | S |
| O-5 | **Per-session activity timeline** — small in-memory ring buffer (last 100 calls). Exposed via authenticated `/admin/sessions/:id` for live debugging. | · | M |

---

### 🛠️ Usability / DX

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| U-1 | **Actionable error messages** — instead of `"Permission denied"`, return `"Permission denied: /etc/nginx/nginx.conf is owned by root. Try exec_run_sudo, or fs_chown if you have sudo."` Skill: `mcp-builder` calls this out as a top quality signal. | 🔥 | M |
| U-2 | **`mcp_capabilities` tool** — reports what's available on the connected host: systemd? docker? podman? package manager? Disk free? OS family? Lets the LLM plan without trial-and-error. | 🔥 | S |
| U-3 | **Bookmarks** — save named paths/commands as shortcuts: `bookmark_save("nginx_conf", "/etc/nginx/nginx.conf")`, then `fs_read({bookmark: "nginx_conf"})`. | ⭐ | M |
| U-4 | **Recipe templates** — `template_run({name: "tail_nginx_errors", params: {lines: 100}})` runs a known recipe. Operator-defined recipes in a YAML file. | ⭐ | M |
| U-5 | **Multi-host fan-out** (advanced) — `ssh_connect_many({hosts: [...]})` and `exec_run_all({command, hosts})` for fleet-wide ops. | ⭐ | L |
| U-6 | **Progress notifications** — long ops (`sftp_upload_dir`, `exec_package install`) emit MCP progress events so the client can show a bar instead of a hung tool. | 🔥 | M |
| U-7 | **`dry_run` parameter** on every destructive tool — see T-8. | ⭐ | M |
| U-8 | **Better tool descriptions** — currently terse. Add 1-2 examples per tool in the description. The MCP TS SDK exposes these to the LLM; well-chosen examples cut hallucinated args dramatically. | 🔥 | S |

---

### 🧰 Feature additions

Group these under feature flags / opt-in tool groups so token-budget-sensitive clients can disable them.

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| F-1 | **Docker tools** — `docker_ps`, `docker_logs(container, lines)`, `docker_exec(container, cmd)`, `docker_compose(file, action)`. | 🔥 | M |
| F-2 | **Git tools** — `git_status`, `git_pull`, `git_log`, `git_diff`, `git_clone(repo, dest)`. | 🔥 | M |
| F-3 | **Database query tools** — `psql_query(connStr, sql)`, `mysql_query(connStr, sql)`. Connection cached per-session. | ⭐ | M |
| F-4 | **HTTP from remote** — `http_curl({url, method, headers, body})` on the remote host. Useful for testing internal services. | ⭐ | S |
| F-5 | **Network diagnostics** — `net_ping`, `net_dig`, `net_traceroute`, `net_ports` (ss/netstat wrapper). | ⭐ | S |
| F-6 | **Process tree** — `exec_pstree` returns hierarchical process info, way more useful than flat `ps`. | ⭐ | S |
| F-7 | **File diff** — `fs_diff({a, b})` returns unified diff. Common need for config drift. | ⭐ | S |
| F-8 | **Watch / tail-follow** — `exec_watch({path, lines})` returns a streaming subscription via MCP progress notifications. Replaces "keep calling exec_tail in a loop." | 🔥 | M |
| F-9 | **Archive ops** — `fs_compress({src, dest, format: 'tar.gz'})`, `fs_extract({src, dest})`. | ⭐ | S |
| F-10 | **Service deploy workflow** — opinionated `deploy_compose({localFile, remoteDir})` that uploads a docker-compose file and runs `docker compose up -d`, returns container status. | 🔥 | M |
| F-11 | **Permissions audit** — `fs_perms_audit({path})` reports world-writable files, suid binaries, recently-changed configs. | · | M |
| F-12 | **System metrics snapshot** — `exec_metrics` returns CPU/memory/disk-IO/net point-in-time. Cleaner than parsing `top`. | ⭐ | S |

---

### 🧪 Testing & quality

| ID | Recommendation | Impact | Effort |
|---|---|---|---|
| Q-1 | **Unit tests for `shArg`, `parseOctalMode`, `modeToType`** with hostile inputs. | ⭐ | S |
| Q-2 | **Integration tests against a Dockerized SSH server** in CI. | 🔥 | M |
| Q-3 | **MCP Inspector test harness** — `npm run inspect` opens MCP Inspector pointed at the server. | ⭐ | S |
| Q-4 | **Eval suite** — per `mcp-builder` skill, 10 realistic LLM eval questions in XML form. Lets you measure whether changes help or hurt LLM effectiveness. | 🔥 | M |
| Q-5 | **Lint + format** — eslint + prettier in `npm run lint` / `npm run check`. Currently neither is configured. | ⭐ | S |
| Q-6 | **Type coverage** — already strict; add `noUncheckedIndexedAccess` in tsconfig for an extra notch. | · | S |

---

## Prioritized milestones

If I had to pick the next three sprints to make this best-in-class, in order:

### 🥇 Sprint 1 — "Tighten v2"
*Eliminate residual bugs, lock down basics. Mostly `S`-effort items.*

- R-1, R-2, R-3 — residual correctness bugs (fixed in this commit; see §"Residual bug fixes" below)
- S-1 — SSH host key verification
- S-2 — path allowlist
- S-3 — read-only mode flag
- O-1 — structured JSON logs
- R-C — graceful shutdown
- U-2 — `mcp_capabilities`
- U-8 — better tool descriptions with examples
- Q-1 — unit tests for utils

This sprint gives you a server you can deploy in production with confidence.

### 🥈 Sprint 2 — "Token efficiency + workflows"
*The biggest LLM-side wins. Mostly `S`-`M` effort.*

- T-1 — compact formats
- T-2 — cursor pagination
- T-3 — outputSchema everywhere
- T-4 — result hashing / `since` param
- T-6 — workflow tools (deploy_static_site, restart_app, git_pull_and_restart)
- T-8 — dry-run on destructive ops
- U-1 — actionable error messages
- U-6 — progress notifications

This sprint roughly halves typical LLM token spend per task and dramatically improves multi-step workflows.

### 🥉 Sprint 3 — "Operational excellence + breadth"
*Production hardening + new tool surface.*

- S-6 — audit log
- O-2 — Prometheus `/metrics`
- R-A — auto-retry on transient
- F-1 — Docker tools
- F-2 — Git tools
- F-8 — watch/tail-follow with progress events
- F-10 — deploy_compose workflow
- Q-2 — integration test harness
- Q-4 — eval suite

This sprint makes the server a one-stop control plane for typical "run my server" workflows and gives you an objective measure (eval suite) to compare future changes.

---

## Residual bug fixes (applied with this commit)

The three residual correctness issues found in re-audit (R-1, R-2, R-3) are fixed in this commit:

- **R-1** — `exec()` now kills on `stdoutOver || stderrOver`, not both.
- **R-2** — Connect mutex rewritten as a chained queue Promise that properly serializes any number of concurrent callers.
- **R-3** — `exec_run_sudo` and `ssh-client.exec()` now both treat empty-string `sudoPassword` as "no password."

See the diffs in `src/ssh-client.ts` and `src/tools/execution.ts`.

---

## Appendix: how to read this roadmap

- **🔥 Impact**: ship-affecting; either a noticeable speedup, a meaningful security win, or a workflow the LLM previously couldn't reliably do.
- **⭐ Impact**: clear quality improvement.
- **· Impact**: polish.

- **S effort**: half-day to one day.
- **M effort**: three to seven days.
- **L effort**: more than a week.

The "Prioritized milestones" section is the recommended path; everything else is parking-lot for later.
