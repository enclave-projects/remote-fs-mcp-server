# Sprint 1 — Tighten v2: Plan, Architecture, Flow

**Goal:** Take v2.0 (security-clean, feature-rich) to v2.1 (production-ready) by closing eight roadmap items in one focused sprint.

**Items in scope:**

| ID | Title | Track | Effort |
|---|---|---|---|
| S-1 | SSH host-key verification | Security | S |
| S-2 | Path allowlist (remote + local) | Security | S |
| S-3 | Read-only mode flag | Security | S |
| O-1 | Structured JSON logs | Observability | S |
| R-C | Graceful shutdown | Reliability | S |
| U-2 | `mcp_capabilities` tool | Usability | S |
| U-8 | Examples in tool descriptions | Usability | S |
| Q-1 | Unit tests for utils + new helpers | Testing | S |

**Out of scope** (future sprints): T-* token efficiency track, S-5 token rotation, R-A auto-retry, F-* feature additions, eval suite.

---

## 1. Research notes

### S-1 — SSH host-key verification

**Threat model.** ssh2 with no `hostVerifier` accepts any host key. An on-path attacker can present their own key, decrypt all traffic, and pivot to running commands as the SSH user. Especially relevant when `MCP_AUTH_TOKEN` clients hit a server that proxies to remote hosts over the public internet.

**ssh2 API surface (verified by reading `node_modules/ssh2/README.md`):**
- `ConnectConfig.hostVerifier(key, callback)` — receives the host's public-key buffer; call `callback(true)` to accept, `callback(false)` to reject.
- The buffer is the raw SSH wire-format public key. Standard fingerprint = `base64(sha256(buffer))` with `=` padding stripped; this matches `ssh-keygen -lf` output.
- `ConnectConfig.algorithms.serverHostKey` lets us pin acceptable algorithms (defense-in-depth).

**Known_hosts format.**
```
host[,host2,...] keytype base64key
|1|salt|hashed-host keytype base64key
```
Hashed-host = base64(HMAC-SHA1(salt, hostname)) where salt is base64-decoded.

**Decision matrix.**
| Inputs | Behaviour |
|---|---|
| `hostFingerprint` set (e.g. `SHA256:abc...`) | Strict: reject if mismatch |
| `knownHostsPath` set (or default `~/.ssh/known_hosts` exists) | Strict: parse, find host entry, compare key |
| Neither set + `strictHostKeyChecking: true` | Reject (TOFU disabled) |
| Neither set + `strictHostKeyChecking: false` (default) | Accept, but log fingerprint to stderr so the operator can pin it |

**Defaults.** `strictHostKeyChecking` defaults to `false` (TOFU-with-warning) for backwards compatibility with v2.0. Operators are loudly encouraged to pin via the README.

### S-2 — Path allowlist

**Threat model.** Even with shell-injection closed, an LLM can request `fs_read({path: "/etc/shadow"})` if running as root, or `sftp_upload({localPath: "/home/operator/.ssh/id_rsa", remotePath: "/tmp/leak"})`. The MCP server cannot tell whether such a path is intended; it has to be policy.

**Two separate allowlists** because remote and local roots are different concerns:
- `MCP_ALLOWED_REMOTE_ROOTS` — applied to every remote path arg
- `MCP_ALLOWED_LOCAL_ROOTS` — applied to every local path arg (only `sftp_upload*` uses these)

**Canonicalization.**
- Remote: `path.posix.normalize` resolves `..`, `.`, `//` without I/O. We can't follow remote symlinks without an extra round-trip; we accept this gap (documented).
- Local: `path.resolve` (handles `..`, OS separators, relative paths).

**Empty allowlist = no restriction.** Maintains v2.0 behaviour.

### S-3 — Read-only mode

**Threat model.** "I want to point the LLM at production for analysis without any chance of mutation."

**Implementation.** Filter at registration. The tool simply doesn't exist when `MCP_READ_ONLY=true`. Better than runtime check because the LLM can't even attempt the call.

**Read-only tool list:**
```
ssh_connect, ssh_disconnect, ssh_status, ssh_reconnect,
fs_list, fs_read, fs_stat, fs_find, fs_grep, fs_disk_usage,
exec_env, exec_ps, exec_sysinfo, exec_tail,
sftp_list, sftp_stat, sftp_download, sftp_download_dir,
mcp_capabilities
```

**Special case: `exec_service`.** It bundles read (`status`, `logs`) and mutation (`start`, `stop`, etc.). In read-only mode, register it but tighten the action enum to `["status", "logs"]`.

### O-1 — Structured JSON logs

**Format (NDJSON):**
```json
{"ts":"2026-05-24T10:15:23.123Z","level":"info","sessionId":"stdio","tool":"fs_read","durationMs":12,"ok":true}
{"ts":"2026-05-24T10:15:24.456Z","level":"error","sessionId":"abc-123","tool":"exec_run","durationMs":5012,"ok":false,"errorClass":"Error","message":"Not connected"}
```

**Where to wrap:** monkey-patch `server.registerTool` in the server factory. One place; every tool gets logging for free. No tool file changes.

**Levels:**
- `info` for successful tool calls and lifecycle events.
- `warn` for unverified host keys, dropped sessions.
- `error` for failed tool calls, fatal startup errors.

### R-C — Graceful shutdown

**Stdio:** SIGINT/SIGTERM → disconnect SSH, exit 0.

**HTTP:** more involved.
1. Catch SIGINT/SIGTERM.
2. Stop accepting new TCP connections (`server.close()`).
3. Wait for in-flight tool calls (counter incremented in the registerTool wrapper) with a 30s deadline.
4. Disconnect every per-session SSH client.
5. `process.exit(0)`.

**In-flight counter** is naturally accommodated by the same registerTool wrapper that does logging — increment on entry, decrement in `finally`.

### U-2 — `mcp_capabilities` tool

**Idea.** Single tool that probes the connected host so the LLM doesn't have to discover capabilities by trial-and-error.

**Probes (run in parallel via `&` + `wait`):**
- OS family/distribution: `cat /etc/os-release`
- Kernel: `uname -srm`
- Init: detect systemd via `[ -d /run/systemd/system ]`
- Package manager: `command -v apt-get dnf yum apk`
- Containers: `command -v docker podman`
- Common tools: `command -v git curl wget jq python3 node`
- Privilege: `id -u`, `sudo -n true 2>&1 | head -1`
- Disk: `df -h /`

Aggregate into a single structured response. Cap output at 4KB total.

### U-8 — Examples in tool descriptions

The MCP TS SDK surfaces `description` to the LLM. Well-chosen examples reduce arg hallucination.

**Tools to enrich (top 12 by usage):**
1. `ssh_connect` (5 examples — one per auth mode)
2. `fs_read` (line range, base64)
3. `fs_write` (text, base64)
4. `fs_grep`
5. `fs_find`
6. `exec_run` (timeout, workdir, pty)
7. `exec_run_sudo` (NOPASSWD vs password)
8. `exec_service`
9. `exec_package`
10. `sftp_upload_dir` (with ignore patterns)
11. `mcp_capabilities`
12. `fs_chmod`

Skip the obvious ones (`ssh_status`, `ssh_disconnect`, `sftp_stat`, etc.).

### Q-1 — Unit tests

**Framework:** Node's built-in `node:test` (zero-dep, ESM-friendly, ships with the engine).

**Test files:**
- `tests/utils.test.mjs` — `shArg`, `parseOctalMode`, `modeToOctalString`, `modeToType`, `redact`
- `tests/path-guard.test.mjs` — allowlist matching, traversal rejection
- `tests/host-key.test.mjs` — known_hosts parser, fingerprint format, hashed-host matching

Tests run against the compiled `dist/`. Script: `npm test` = `npm run build && node --test tests/`.

---

## 2. High-level plan

```
┌──────────────────────────────────────────────────────────────────┐
│                        v2.1 Architecture                          │
└──────────────────────────────────────────────────────────────────┘

Foundation (new):
   src/logger.ts          ─┬─ used by server-factory + index
   src/path-guard.ts      ─┼─ used by every tool that takes a path
   src/host-key.ts        ─┴─ used by ssh-client

Wiring (new):
   src/server-factory.ts  ─── monkey-patches registerTool for:
                                · in-flight counter (R-C)
                                · structured logging (O-1)
                                · read-only mode filter (S-3)

Lifecycle (modified):
   src/index.ts           ─── SIGINT/SIGTERM → drain → exit (R-C)
                              uses server-factory
                              env-var auto-connect uses new fields

Connection (modified):
   src/types.ts           ─── + hostFingerprint
                                + knownHostsPath
                                + strictHostKeyChecking
   src/ssh-client.ts      ─── wires hostVerifier from host-key.ts (S-1)
   src/tools/connection.ts── exposes new fields on ssh_connect (S-1)

Tools (modified):
   src/tools/filesystem.ts── pathGuard on every remote path (S-2)
                              + examples (U-8)
   src/tools/execution.ts ── pathGuard on workdir (S-2)
                              + examples (U-8)
   src/tools/sftp.ts      ── pathGuard on local + remote (S-2)
                              + examples (U-8)
   src/tools/connection.ts── + examples (U-8)

New tool:
   src/tools/capabilities.── mcp_capabilities tool (U-2)

Tests (new):
   tests/utils.test.mjs   ─── shArg, parseOctalMode, modeToType, redact
   tests/path-guard.test  ─── allowlist matching
   tests/host-key.test    ─── known_hosts parsing
```

---

## 3. Module architecture

### 3.1 `logger.ts`

Tiny stderr-NDJSON logger. No deps. API:

```ts
log.info({ tool, sessionId, durationMs, ok })
log.warn({ message, ... })
log.error({ message, errorClass, ... })
log.lifecycle("startup" | "shutdown" | ..., { ... })
```

Each call emits a single line: `{"ts":"…","level":"…", ...fields}\n`.

Respects `LOG_LEVEL` env var (`debug` | `info` | `warn` | `error`). Default `info`.

### 3.2 `path-guard.ts`

Module-level state initialized from env at import:

```ts
const REMOTE_ROOTS = parse(process.env.MCP_ALLOWED_REMOTE_ROOTS);
const LOCAL_ROOTS  = parse(process.env.MCP_ALLOWED_LOCAL_ROOTS);
```

Exports:

```ts
assertRemotePath(p: string, label = "path"): string  // returns canonical path or throws
assertLocalPath(p: string, label = "path"): string
remoteRoots(): string[]   // for diagnostics
localRoots(): string[]
```

Throws `Error` with helpful message: `"Path /etc/shadow is outside allowed remote roots: /var/www, /srv. Set MCP_ALLOWED_REMOTE_ROOTS to expand."`

### 3.3 `host-key.ts`

```ts
buildHostVerifier(opts: {
  expectedFingerprint?: string;     // "SHA256:abc..."
  knownHostsPath?: string;
  host: string;
  strictHostKeyChecking: boolean;
}): (keyBuffer: Buffer, cb: (ok: boolean) => void) => void
```

Internals:
- `keyFingerprint(buf): string` — `SHA256:<base64-sha256-no-padding>`
- `parseKnownHosts(content, host): Buffer | null` — return matching key or null
- `isHashedHost(line): boolean` — matches `|1|salt|hash`
- `matchesHashedHost(line, host): boolean` — HMAC-SHA1 verify

### 3.4 `server-factory.ts`

```ts
export interface FactoryOpts {
  client: SSHClientManager;
  getSessionId: () => string;       // "stdio" or transport.sessionId
  inFlightCounter: { n: number };   // shared with index.ts for shutdown drain
}

export function createServer(opts: FactoryOpts): McpServer {
  const server = new McpServer({ name, version });
  monkeyPatchRegisterTool(server, opts);
  registerConnectionTools(server, opts.client);
  registerFilesystemTools(server, opts.client);
  registerExecutionTools(server, opts.client);
  registerSftpTools(server, opts.client);
  registerCapabilitiesTools(server, opts.client);
  return server;
}
```

`monkeyPatchRegisterTool` does three things:
1. **Read-only filter:** if `MCP_READ_ONLY=true` and tool name not in allow-set, return without registering.
2. **In-flight counter:** wrap handler with `inFlight.n++` / `n--`.
3. **Structured logging:** time the call, emit `log.info`/`log.error`.

For `exec_service` in read-only mode, install a special override that narrows the action enum.

### 3.5 `index.ts` — graceful shutdown

```ts
const inFlight = { n: 0 };
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.lifecycle("shutdown", { signal });
  // 1. stop accepting new HTTP connections (http only)
  server?.close();
  // 2. wait for in-flight to drain
  const deadline = Date.now() + 30_000;
  while (inFlight.n > 0 && Date.now() < deadline) {
    await sleep(100);
  }
  // 3. close SSH sessions
  await Promise.all([...sessions.values()].map(s => s.client.disconnect()));
  process.exit(0);
}

process.on("SIGINT",  () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
```

---

## 4. Critical flows

### 4.1 SSH connect flow (with new host verification)

```
ssh_connect(host, ..., hostFingerprint?, knownHostsPath?, strictHostKeyChecking?)
       │
       ▼
┌─────────────────────────────────────────────────────────────┐
│ ssh-client.connect()                                        │
│   → buildConnectConfig(cfg)                                 │
│   → injects hostVerifier from buildHostVerifier({           │
│       expectedFingerprint: cfg.hostFingerprint,             │
│       knownHostsPath: cfg.knownHostsPath ?? defaultKnownHosts,│
│       host: cfg.host,                                       │
│       strictHostKeyChecking: cfg.strictHostKeyChecking ?? false│
│     })                                                      │
└─────────────────────────────────────────────────────────────┘
       │
       ▼
ssh2 starts TCP, server presents host key
       │
       ▼
hostVerifier(keyBuffer, callback) is called
       │
       ▼
   ┌───────────────────────────────────────────────────────┐
   │ 1. fp = keyFingerprint(keyBuffer)                     │
   │ 2. if expectedFingerprint:                            │
   │      return callback(fp === expectedFingerprint)      │
   │ 3. if knownHostsPath exists:                          │
   │      entry = parseKnownHosts(content, host)           │
   │      if entry: return callback(entry.equals(keyBuffer))│
   │      if strictHostKeyChecking: return callback(false) │
   │ 4. (no expectation set)                               │
   │    if strictHostKeyChecking: return callback(false)   │
   │    log.warn({ msg: "TOFU-accepting host", fp })       │
   │    return callback(true)                              │
   └───────────────────────────────────────────────────────┘
```

### 4.2 Tool call flow (with logging + path guard + in-flight)

```
client.callTool({name, arguments})
       │
       ▼
McpServer dispatches to wrapped handler installed by server-factory
       │
       ▼
   inFlight.n++
   start = Date.now()
       │
       ▼
   original handler runs
     │
     ├─ if path-taking: assertRemotePath(args.path)  ← throws if not in allowlist
     ├─ ssh.exec / sftp.<op>
     └─ return { content, isError? }
       │
       ▼
   log.info / log.error with { tool, sessionId, durationMs, ok }
   inFlight.n--
       │
       ▼
   return result to client
```

### 4.3 Read-only mode startup flow

```
process start
   │
   ▼ MCP_READ_ONLY=true
   │
   ▼
server-factory.monkeyPatchRegisterTool sees the env var, builds
   READ_ONLY_TOOLS = new Set([...])
   │
   ▼
each register*Tools(...) call invokes server.registerTool(name, opts, handler)
   │
   ▼ in the patched registerTool:
   ┌────────────────────────────────────────────────────┐
   │ if not READ_ONLY_TOOLS.has(name): return  (skipped)│
   │ if name === "exec_service": narrow action enum    │
   │ wrap handler with logging+counter                 │
   │ delegate to original registerTool                 │
   └────────────────────────────────────────────────────┘
   │
   ▼
McpServer ends up with only read-safe tools registered
LLM never sees the destructive ones
```

### 4.4 Graceful shutdown flow

```
SIGTERM (or SIGINT)
   │
   ▼
process.on handler fires shutdown("SIGTERM")
   │
   ▼ idempotent (shuttingDown flag)
   │
   ▼
log.lifecycle({event: "shutdown", signal: "SIGTERM"})
   │
   ▼
HTTP only: httpServer.close()  // stops accepting new connections
   │
   ▼
poll inFlight.n every 100ms, deadline = now+30s
   │
   ▼ inFlight reaches 0 (or deadline hits)
   │
   ▼
parallel disconnect of all SSH sessions
   │
   ▼
process.exit(0)
```

---

## 5. Implementation order

Bottom-up so each step compiles cleanly:

1. **Foundation modules** (no dependencies on existing code): `logger.ts`, `path-guard.ts`, `host-key.ts`
2. **Type extensions**: `types.ts`
3. **Wire host verifier**: `ssh-client.ts`
4. **Server factory**: `server-factory.ts`
5. **Capabilities tool**: `tools/capabilities.ts`
6. **Apply path guards & examples** to all tool files
7. **Lifecycle**: `index.ts` (graceful shutdown, use factory)
8. **Tests**: `tests/*.mjs`
9. **Docs & meta**: `package.json`, `.env.example`, `README.md`
10. **Build + run tests + smoke**

---

## 6. Configuration surface added

| Env var | Default | Purpose |
|---|---|---|
| `MCP_READ_ONLY` | unset | Set to `true` to disable mutating tools |
| `MCP_ALLOWED_REMOTE_ROOTS` | unset (no restriction) | Comma-separated remote path prefixes |
| `MCP_ALLOWED_LOCAL_ROOTS` | unset (no restriction) | Comma-separated local path prefixes |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |
| `MCP_SHUTDOWN_DEADLINE_MS` | `30000` | Drain budget on SIGTERM |

Plus three new optional fields on `ssh_connect`:

| Field | Default | Purpose |
|---|---|---|
| `hostFingerprint` | unset | `SHA256:...` to pin host key |
| `knownHostsPath` | unset | Path to a known_hosts file |
| `strictHostKeyChecking` | `false` | Reject if no expectation matches |

---

## 7. Test plan

| File | Cases |
|---|---|
| `tests/utils.test.mjs` | shArg: simple, single-quote, dollar/backtick, empty, null-byte rejection · parseOctalMode: 755, 0644, invalid · modeToOctalString: round-trip · modeToType: file/dir/symlink/other · redact: hit, miss, multi-occurrence |
| `tests/path-guard.test.mjs` | empty allowlist allows anything · single root accepts subpaths · rejects sibling paths · rejects `..` traversal · normalizes `//` and `.` · separate remote vs local |
| `tests/host-key.test.mjs` | keyFingerprint matches `ssh-keygen -lf` reference · plain known_hosts entry parsing · hashed host (\|1\|salt\|hash) match · multi-host comma list · comment lines ignored |

Total: ~25 test cases. All pure-functional, no SSH server needed.

---

## 8. Acceptance criteria

Sprint is done when:

- [ ] `npm run build` clean
- [ ] `npm test` passes all unit tests
- [ ] Stdio mode boots, logs `{"level":"info","event":"startup",...}` to stderr
- [ ] HTTP mode boots only with `MCP_AUTH_TOKEN` set; logs lifecycle events
- [ ] `ssh_connect` with `hostFingerprint` rejects on mismatch (manual check via `node -e ...`)
- [ ] `MCP_READ_ONLY=true` causes `exec_run`, `fs_write`, etc. to disappear from the tool list
- [ ] `MCP_ALLOWED_REMOTE_ROOTS=/tmp` causes `fs_read({path:"/etc/passwd"})` to return an error
- [ ] SIGTERM shuts the server down within 30s with no orphan SSH sessions
- [ ] `mcp_capabilities` returns structured info about the remote host
- [ ] Top 12 tools have at least one example in their description
