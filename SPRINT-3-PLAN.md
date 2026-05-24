# Sprint 3 — Operational Excellence + Breadth

**Date:** 2026-05-24
**Owner:** Kiro CLI
**Predecessor:** Sprint 2 (token efficiency + workflows) — shipped v2.2 with 87 tests, 45 tools, compact formats, cursor pagination, since/hash, dryRun, workflow tools.

This sprint takes the server from "feature-complete LLM remote-fs server" to "operable in production": persistent audit trails, queryable metrics, automatic recovery from transient failures, three new tool sets that round out the ops surface (Docker, Git, Network), and the testing infrastructure to lock the gains in.

## 0 — Research summary

### What "operational excellence" means for an MCP server

A production MCP server is judged on:

1. **Auditability** — every tool call can be reconstructed after the fact. Today we log to stderr; the moment systemd-journald rotates or a host restarts, the logs are gone. We need persistent NDJSON with rotation.
2. **Observability** — operators want a Prometheus scrape target. Counters by tool, histograms by latency, gauges for sessions. Today we have nothing — the only signal is "is the process alive."
3. **Resilience** — transient failures (TCP RST, idle timeout, server-side rotation) should auto-recover, not propagate to the LLM as cryptic errors. Today every transient hits the LLM, who blindly retries the wrong tool.
4. **Defense-in-depth secrets** — we already mask `sudoPassword` in `redact()`; the audit log will now hold every tool call, so we need broader pattern matching (AWS keys, JWTs, GitHub tokens, RSA blocks, generic `password=` assignments).
5. **Self-measuring** — without an eval suite, we can't tell whether a future change actually helps. Even a stub harness that measures byte cost per scenario gives us a baseline.

### What "breadth" means

The current 45 tools cover SSH/SFTP/file system/exec primitives well, plus 3 high-level workflows. The missing surface for typical "run my server" workflows:

- **Docker** — almost every modern deployment is Dockerized. Without `docker_ps`/`docker_logs`/`docker_compose_*`, the LLM falls back to `exec_run "docker ps --format '{{.Names}}: {{.Image}}'"` which is awkward, fragile, and token-heavy.
- **Git** — pulling code is half of every deploy. We have `git_pull_and_restart` workflow but no primitives — diagnosing a stuck merge means string-fishing through `exec_run`.
- **Network diagnostics** — when nginx hands out 502, the LLM needs `net_listen_ports`, `net_ping`, `net_curl localhost:3000` to triage. Today: 5+ `exec_run` calls that each reinvent the wheel.
- **Tail-follow** — long-running log monitoring is a polling loop today. With MCP progress notifications we can stream in one call.

### Constraints / non-goals

- **Stay zero-dep**: no Prometheus library, no winston. The deps already in `node_modules` (express, ssh2, zod, mcp-sdk) are enough.
- **Don't break v2.2**: every existing tool keeps the same signature and shape.
- **Stay Windows-friendly**: tests, build, and dev all work on PowerShell; we never `&&`-chain commands or use POSIX-only path tricks.
- **No actual LLM in the eval suite**: the eval scaffold runs a deterministic "oracle" tool sequence and measures byte cost. Real LLM evaluation is a future sprint.

---

## 1 — Architecture overview

### Layered responsibilities

```
┌─────────────────────────────────────────────────────────────┐
│  Transport layer                                            │
│   index.ts  —  stdio | http (with /metrics + /healthz)      │
└─────────────────────────────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────┐
│  Cross-cutting concerns (server-factory.ts monkey-patch)    │
│  • Read-only filter        • Logger (stderr NDJSON)         │
│  • In-flight counter       • Audit log (file NDJSON)  ★NEW  │
│  • Error enrichment        • Metrics counters/histos  ★NEW  │
└─────────────────────────────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────┐
│  Tool layer                                                 │
│   connection / fs / exec / sftp / capabilities / workflows  │
│   ★ docker / git / network                                  │
└─────────────────────────────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────┐
│  Foundation modules                                         │
│   format / cursor / progress / error-enricher (Sprint 2)    │
│   path-guard / host-key / logger          (Sprint 1)        │
│   ★ audit-log / metrics / retry / redact                    │
└─────────────────────────────────────────────────────────────┘
                            │
                            ▼
┌─────────────────────────────────────────────────────────────┐
│  SSH client (ssh-client.ts)                                 │
│  • Connect mutex          • Bounded exec                    │
│  • SFTP cache             • ★ withRetry on transient        │
└─────────────────────────────────────────────────────────────┘
```

### New module specs

#### `src/audit-log.ts`

```ts
export interface AuditEvent {
  ts: string;            // ISO timestamp
  sessionId: string;
  tool: string;
  durationMs: number;
  ok: boolean;
  errorClass?: string;
  message?: string;
  args?: unknown;        // redacted via redact.ts before write
}

export function appendAudit(event: AuditEvent): void;
export function getAuditLogPath(): string;
export function rotateIfNeeded(): void;
export function flushAudit(): Promise<void>;  // for graceful shutdown
```

- Default path: `~/.remote-fs-mcp/audit.log` (overridable via `MCP_AUDIT_LOG_PATH`).
- Rotation: when current file exceeds `MCP_AUDIT_LOG_ROTATE_BYTES` (default 10 MB), rename to `.1` and start fresh. Keep up to 5 rotated files.
- Async writes via `fs.appendFile` (non-blocking). Errors are silently dropped (audit log MUST NOT crash the server).
- Disabled entirely if `MCP_AUDIT_LOG_PATH=off`.

#### `src/metrics.ts`

```ts
export const metrics = {
  inc(name: string, labels?: Record<string, string>): void;
  observe(name: string, value: number, labels?: Record<string, string>): void;
  setGauge(name: string, value: number): void;
  render(): string;  // Prometheus 0.0.4 text exposition
};
```

- Pre-declared:
  - Counter `tool_calls_total{tool,ok}`
  - Histogram `tool_duration_seconds{tool}` (buckets 0.01, 0.05, 0.1, 0.5, 1, 5, 10, 30)
  - Counter `ssh_connects_total{ok}`
  - Counter `ssh_exec_total{ok}`
  - Counter `ssh_exec_truncated_total{}`
  - Counter `ssh_exec_timed_out_total{}`
  - Gauge `current_sessions`
  - Counter `audit_log_rotations_total{}`
- Render output is canonical Prometheus 0.0.4 (`# HELP`, `# TYPE`, `<name>{labels} <value>`). No timestamps (let the scraper add them).

#### `src/retry.ts`

```ts
export interface RetryOpts {
  maxRetries?: number;       // default 1
  isTransient?: (e: unknown) => boolean;
  onRetry?: (e: unknown, attempt: number) => void;
  beforeRetry?: () => Promise<void>;  // hook to e.g. force reconnect
}
export async function withRetry<T>(fn: () => Promise<T>, opts?: RetryOpts): Promise<T>;
```

- Default `isTransient`: matches `ECONNRESET`, `EPIPE`, `Channel open failure`, `Not connected`, `connection closed by peer`. NOT `EACCES`, `ENOENT`, `permission denied`, `no such file`, path-guard errors.
- Single retry by default — bigger retry counts for transient errors typically just delay user-visible failures. Exposed via param if needed.

#### `src/redact.ts`

Already partly in `utils.ts` as `redact(text, secret?)`. We promote and expand it:

```ts
export function redactSecrets(text: string, knownSecrets?: string[]): string;
```

Patterns:
- AWS access keys: `AKIA[0-9A-Z]{16}`
- AWS secret keys: 40-char base64 in env-like context
- GitHub tokens: `gh[opsu]_[A-Za-z0-9]{36}`
- JWT tokens: `eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+`
- RSA private key blocks: `-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----`
- Bearer header values
- `password=...`, `passwd=...`, `pwd=...`, `secret=...` (key=value style)

Each match is replaced with `[REDACTED:KIND]`. Idempotent (rerunning redact on already-redacted output is a no-op).

### Wiring sequence (the new request path)

```
LLM call → MCP transport → server.callTool(name, args, extra)
                              │
                              ▼
               ┌─────────────────────────────┐
               │ patched registerTool wrapper │
               └──────────┬──────────────────┘
                          │
              ┌───────────┴───────────┐
              ▼                       ▼
   inFlight.n++                metrics.inc("tool_calls_total")
                          (after)
                              │
                              ▼
                 ┌────────────────────────┐
                 │   actual tool handler   │   (may call withRetry → ssh.exec)
                 └────────────┬───────────┘
                              │
                              ▼
                     ┌────────────────┐
                     │ logger.tool    │ (stderr NDJSON)
                     │ appendAudit    │ (file NDJSON, redacted)
                     │ metrics.observe│ (histogram)
                     └────────────────┘
                              │
                              ▼
                          inFlight.n--
```

### `/metrics` endpoint

```
GET /metrics
Authorization: Bearer <MCP_AUTH_TOKEN>

200 OK
Content-Type: text/plain; version=0.0.4

# HELP tool_calls_total Total tool invocations.
# TYPE tool_calls_total counter
tool_calls_total{tool="fs_list",ok="true"} 142
tool_calls_total{tool="fs_list",ok="false"} 3
...
```

`/healthz` is a no-op alias for `/health` (Kubernetes naming convention; lots of probes default to `/healthz`).

---

## 2 — Five critical flows

### Flow 1: Tool call → audit log → metrics

```
1. LLM calls fs_read({path:"/etc/nginx/nginx.conf"})
2. server-factory wrapper:
   inFlight.n++
   t = now()
3. handler reads file via SFTP → returns {content, hash}
4. wrapper:
   metrics.inc("tool_calls_total", {tool:"fs_read", ok:"true"})
   metrics.observe("tool_duration_seconds", elapsed, {tool:"fs_read"})
   logger.tool({tool, sessionId, durationMs, ok:true})  → stderr
   appendAudit({ts, sessionId, tool, durationMs, ok, args:redact({path})})  → file
   inFlight.n--
5. result returned to LLM
```

### Flow 2: Transient error auto-recovery

```
1. LLM calls exec_run({command:"systemctl status nginx"})
2. ssh.exec(...) wraps in withRetry:
   first attempt → "Channel open failure" (server rotated, FD limit, etc.)
3. isTransient → true
4. beforeRetry → ssh.reconnect() with cached config
5. second attempt → SUCCESS
6. metrics.inc("ssh_exec_total", {ok:"true"}) (only the final result counts)
7. logger.warn({event:"ssh_exec_retry", attempt:1, error:"Channel open failure"})
8. tool returns successfully — LLM never sees the transient
```

### Flow 3: Docker compose deploy

```
LLM calls deploy_compose({
  localComposeFile:"./docker-compose.yml",
  remoteWorkdir:"/srv/myapp",
  envFile:"./prod.env",
  pull:true,
  sudoPassword:"...",
})

1. assertLocalPath/assertRemotePath
2. ensureRemoteDir(/srv/myapp) via SFTP
3. fastPut(localComposeFile → /srv/myapp/docker-compose.yml)
4. if envFile: fastPut(envFile → /srv/myapp/.env)
5. if pull: ssh.exec("cd /srv/myapp && docker compose pull", timeout=120s)
   sendProgress(extra, 1, 4, "pulling images")
6. ssh.exec("cd /srv/myapp && docker compose up -d", timeout=120s, sudo via stdin)
   sendProgress(extra, 2, 4, "starting containers")
7. ssh.exec("docker compose ps --format json", timeout=10s)
   parse → containers[]
8. sendProgress(extra, 4, 4, "done")
9. return {filesUploaded, containers, durationMs}
```

### Flow 4: tail-follow streams via progress

```
LLM calls exec_tail_follow({path:"/var/log/nginx/error.log", durationMs:30000, progressToken:"t1"})

Server:
1. assertRemotePath(path)
2. spawn ssh.exec(`timeout 30 tail -F -n 0 ${shArg(path)}`, {timeoutMs:30500, maxBytes:512*1024})
3. As stream chunks arrive (override exec for streaming mode):
   sendProgress(extra, accumulatedBytes, undefined, latestLines)
4. After timeout: collect all lines, return summary
   { lines: [...], lineCount, bytes, truncated }
```

### Flow 5: scrape /metrics

```
prometheus → GET /metrics with bearer
server:
1. shutdown check (skip /metrics during drain — return 200 + empty)
2. set sessions gauge: metrics.setGauge("current_sessions", sessions.size)
3. text = metrics.render()
4. respond text/plain
```

---

## 3 — Implementation order (bottom-up)

1. `src/redact.ts` — needed by audit-log
2. `src/audit-log.ts`
3. `src/metrics.ts`
4. `src/retry.ts`
5. `src/ssh-client.ts` — wire withRetry + metrics counters
6. `src/server-factory.ts` — wire audit + metrics into the wrapper
7. `src/index.ts` — `/metrics` and `/healthz` endpoints
8. `src/tools/docker.ts` — 8 tools
9. `src/tools/git.ts` — 6 tools
10. `src/tools/network.ts` — 5 tools
11. `src/tools/execution.ts` — extend with `exec_tail_follow`
12. `src/tools/workflows.ts` — add `deploy_compose`
13. `src/server-factory.ts` — register the new tool sets
14. Tests (4 new) + integration scaffold
15. Eval suite scaffold
16. README + version bump
17. Build + test + smoke

---

## 4 — Acceptance criteria

| ID | Criterion | How to verify |
|---|---|---|
| AC-1 | Tool calls land in `~/.remote-fs-mcp/audit.log` as NDJSON with redacted args | `cat audit.log | head -1 | jq` |
| AC-2 | `MCP_AUDIT_LOG_PATH=off` disables the file logger | start server, run a tool, no file created |
| AC-3 | Audit log rotates at the configured size threshold | set rotate=1024, run many tools, `.1` and `.2` exist |
| AC-4 | `GET /metrics` (with bearer) returns Prometheus text format | curl test |
| AC-5 | `tool_calls_total{tool="fs_list",ok="true"}` increments per call | run `fs_list` twice, scrape, observe ≥2 |
| AC-6 | Transient SSH errors auto-retry once with reconnect | unit test: failing fn first, succeeding second |
| AC-7 | `docker_ps` with no containers returns empty array, not error | run on fresh host |
| AC-8 | `git_status` returns `{branch, ahead, behind, clean, files[]}` | run on a real repo |
| AC-9 | `net_listen_ports` returns `{ports:[{proto,port,process,pid}]}` | run on a host with sshd |
| AC-10 | `exec_tail_follow` emits progress events when given a `progressToken` | stub test with capture |
| AC-11 | `deploy_compose` does dry-run preview without uploading | invoke with `dryRun:true` |
| AC-12 | `npm test` passes ≥110 cases | actual count |
| AC-13 | Build clean | `npm run build` |
| AC-14 | Tool count grew ~13 (45 → ~58) | smoke script |

---

## 5 — Risks / mitigations

| Risk | Mitigation |
|---|---|
| Audit log fills disk | Rotation + cap, default 10MB × 5 files = 50MB total. `MCP_AUDIT_LOG_PATH=off` for ephemeral hosts. |
| Metrics memory grows unbounded with high-cardinality labels | Only pre-declared labels (tool name + ok bool). No user-supplied label values. |
| withRetry causes silent duplicate side effects | Only retry IDEMPOTENT operations: connect, exec where the LLM marked it idempotent. Keep withRetry off SFTP writes. |
| Docker tools assume Docker installed | `docker_ps` first call returns helpful error if `docker` not found, suggesting `mcp_capabilities`. error-enricher handles this generically. |
| New tool count blows token budget for read-only deployments | Existing read-only filter applies to docker/git/network read tools (docker_ps, git_status, etc.) but writes (docker_exec, git_pull, docker_compose_up) excluded. |

---

## 6 — Out of scope (deferred)

- **mTLS for HTTP** (S-8) — requires cert config UX; future.
- **Database query tools** (F-3) — needs DB driver dep; explicit no-go.
- **Multi-host fan-out** (U-5) — major architecture change; future major version.
- **Real LLM eval runner** — Sprint 4. We ship the harness + scenarios JSON only.
- **OpenTelemetry traces** (O-3) — Prometheus metrics enough for now.
- **Sandbox `exec_run`** (S-10) — requires firejail integration; future.

---

## 7 — Token cost expectation

After Sprint 3 the read-only tool set grows from 20 → ~28; the full set grows from 45 → ~58. For typical "deploy a compose stack and verify" tasks, the cost should drop further because the LLM no longer has to compose `docker ps --format ...` strings — `docker_ps` returns structured output with a tight compact format.

Rough mental model:
- Sprint 1: hardening (no token effect)
- Sprint 2: ~50% reduction on listings + workflows (measured)
- Sprint 3: ~30% reduction on Docker/Git tasks expected (vs. ad-hoc `exec_run`)

We'll capture a baseline in `evals/scenarios.json` so Sprint 4 can measure a delta.
