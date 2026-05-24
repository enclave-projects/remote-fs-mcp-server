# Sprint 2 — Token Efficiency + Workflows

**Goal.** Cut typical LLM token spend per task by ~50% and turn common multi-step flows (deploy, restart, pull-and-restart) into single tool calls.

**Items in scope:**

| ID | Title | Track | Effort |
|---|---|---|---|
| T-1 | Compact text formats | Token | S |
| T-2 | Cursor pagination | Token | S |
| T-3 | `outputSchema` everywhere | Token | M |
| T-4 | Result hashing / `since` param | Token | M |
| T-6 | Workflow tools | Token | M |
| T-8 | `dryRun` on destructive ops | Token | M |
| U-1 | Actionable error messages | UX | M |
| U-6 | Progress notifications | UX | M |

**Out of scope.** Audit log (Sprint 3), Docker tools, Git tools, eval suite.

---

## 1. Research notes

### T-1 — Compact text formats

**Problem.** A `fs_list` on a busy directory returns pretty-printed JSON: ~150 chars per entry. For 1000 entries that's 150KB → ~37k tokens. Most of those tokens are syntactic noise (`{`, `}`, `"`, `,`, indentation).

**Solution.** Default `format: 'compact'` returns line-per-entry text:

```
foo.txt   f      4096  2024-01-15T10:23:45Z
bar/      d      4096  2024-01-14T08:00:00Z
log.txt   f   9876543  2024-01-15T11:00:01Z
```

~50 chars per entry → 12.5KB → ~3k tokens. **3× reduction.**

`format: 'detailed'` keeps the current pretty JSON. `format: 'json'` returns minified single-line JSON.

**Where applied.** `fs_list`, `sftp_list`, `fs_stat`, `sftp_stat`. Listings dominate token spend.

### T-2 — Cursor pagination

**Problem.** Today truncated listings end with `[truncated at N entries]`. The LLM has no way to continue. It either gives up or re-issues with a higher `limit` (still wastes tokens).

**Solution.** Opaque base64 cursor:

```
nextCursor = base64(JSON.stringify({ offset: 100 }))
```

Caller passes it back in the next request. The server decodes, slices accordingly, returns the next page + next cursor (or `null` when exhausted).

**Where applied.** `fs_list` only (Sprint 2). `sftp_list`, `fs_find`, `fs_grep` deferred.

**SFTP semantics.** SSH SFTP doesn't support resume-mid-listing, so we read the full directory, sort, then slice. Fine for ≤100k entries.

### T-3 — `outputSchema` everywhere

**Problem.** Tools today return both `content[].text` and `structuredContent`. Clients see both. With no `outputSchema` declared, the SDK can't tell clients "you can ignore the text and use the JSON." So smart clients receive double the data.

**Solution.** Declare `outputSchema` (Zod) on every tool that returns structured data. Spec-compliant clients can suppress text. The SDK validates `structuredContent` against the schema for free.

**Where applied.** `fs_list`, `fs_stat`, `sftp_list`, `sftp_stat`, `ssh_status`, `mcp_capabilities`, plus the new workflow tools.

### T-4 — Result hashing + `since` parameter

**Problem.** LLMs polling logs / status burn tokens re-reading content that hasn't changed.

**Solution.**

- Tool returns `{ ..., hash: "sha256-base64" }` alongside the data.
- Caller passes `since: "<previous-hash>"` on the next request.
- If the new hash matches: return `{ unchanged: true, hash: "..." }` (a 30-byte response) instead of the full content.

**Where applied.** `fs_read` (highest-impact target). Deferred for `exec_sysinfo`, `ssh_status` — small responses, less ROI.

### T-6 — Workflow tools

**Problem.** Common server admin flows take 4-7 tool calls today:

```
deploy a static site:
  1. ssh_connect
  2. fs_mkdir   /var/www/app
  3. sftp_upload_dir   ./build → /var/www/app
  4. fs_write   /etc/nginx/sites-available/app.conf
  5. fs_symlink → sites-enabled
  6. exec_run_sudo   nginx -t
  7. exec_run_sudo   systemctl reload nginx
```

Every call is a round-trip; every response burns tokens.

**Solution.** Single tool that does the whole flow internally:

```
deploy_static_site({ localDir, remoteRoot, nginxSite?, sudoPassword? })
  → returns { uploadedFiles, bytesTransferred, nginxConfigured, nginxReloaded, durationMs }
```

**Three workflows for v2.2:**
1. `deploy_static_site` — upload + nginx config + reload
2. `restart_app` — `systemctl restart` + status check + recent logs
3. `git_pull_and_restart` — `git pull` + (optional) build + (optional) `restart_app`

### T-8 — `dryRun` on destructive ops

**Problem.** LLMs call `fs_rmdir({ recursive: true, path: "/big/dir" })` and discover they nuked the wrong tree. No "preview" affordance.

**Solution.** `dryRun: true` flag on destructive tools. The handler simulates and returns "would have deleted N files (M bytes)" without actually doing it.

**Where applied.**
- `fs_rmdir` recursive — runs `find ... | wc` and `du -sh`.
- `sftp_upload_dir` — counts local files + bytes, doesn't transfer.

Deferred for `fs_delete`, `fs_move`, etc. — single-file ops where dry-run is less valuable.

### U-1 — Actionable error messages

**Problem.** "Permission denied" and "No such file" tell the LLM nothing about how to recover. The LLM hallucinates remediation.

**Solution.** Pattern-match common errors and append a hint:

| Error pattern | Hint |
|---|---|
| `Permission denied` (read) | `Try fs_read with sudo via exec_run_sudo, or check ownership with fs_stat.` |
| `Permission denied` (write) | `Try exec_run_sudo, or use fs_chown to change ownership.` |
| `No such file` | `Verify with fs_stat or list the parent with fs_list.` |
| `Connection closed` | `Network blip. Try ssh_reconnect.` |
| `Not a directory` | `Path exists but is a file. Use fs_read or fs_stat instead.` |
| `Directory not empty` | `Pass recursive:true to fs_rmdir.` |
| `command not found` | `Tool not installed. Check with mcp_capabilities or install via exec_package.` |

Apply at the boundary: in the `fail()` helper. Every tool gets enrichment for free.

### U-6 — Progress notifications

**Problem.** `sftp_upload_dir` of 5000 files looks like a hung tool call from the LLM's perspective until it returns.

**Solution.** MCP supports `notifications/progress` events. When the caller includes a `progressToken` in the request meta, the handler can stream:

```json
{ "method":"notifications/progress",
  "params":{"progressToken":"abc","progress":42,"total":100,"message":"42/100 files"}}
```

**Where applied.** `sftp_upload_dir`, `sftp_download_dir`, the workflow tools. Helper `sendProgress(extra, current, total, message?)` reads `extra._meta?.progressToken` and emits.

---

## 2. Architecture additions

```
┌────────────────────────────────────────────────────────────────────┐
│             v2.2 Sprint 2 — Foundation modules (zero-dep)            │
└────────────────────────────────────────────────────────────────────┘

  src/format.ts          ─── formatDirEntries(entries, format)
                              formatStat(stat, format)
                              compact / detailed / json modes

  src/cursor.ts          ─── encodeCursor({offset}), decodeCursor(s)
                              opaque base64 wrapper

  src/error-enricher.ts  ─── enrichError(err, ctx) → enriched message
                              regex pattern table

  src/progress.ts        ─── sendProgress(extra, cur, total, msg?)
                              no-op when no progressToken

┌────────────────────────────────────────────────────────────────────┐
│                      Tool updates                                   │
└────────────────────────────────────────────────────────────────────┘

  fs_list                + format, +cursor, +outputSchema
  fs_stat                + format, +outputSchema
  fs_read                + since (hash), +outputSchema
  fs_rmdir               + dryRun (when recursive)
  sftp_list              + format, +outputSchema
  sftp_stat              + outputSchema
  sftp_upload_dir        + dryRun, +progress
  sftp_download_dir      + dryRun, +progress
  ssh_status             + outputSchema
  mcp_capabilities       + outputSchema

┌────────────────────────────────────────────────────────────────────┐
│                      New tools (workflows.ts)                       │
└────────────────────────────────────────────────────────────────────┘

  deploy_static_site     uploadDir + writeNginx? + reload?
  restart_app            systemctl restart + status + journal
  git_pull_and_restart   git pull + build? + restart_app?
```

---

## 3. Module specs

### 3.1 `format.ts`

```ts
type Format = "compact" | "detailed" | "json";

export function formatDirEntries(entries: DirEntry[], format: Format, basePath?: string): string;
export function formatStat(s: FileStat, format: Format): string;
```

Compact for entries:
```
<name>  <type-flag>  <size>  <mtime-iso>
```
- `type-flag`: `f` file, `d` directory, `l` symlink, `?` other
- Aligned columns based on widest name, but capped (LLMs don't need pixel-perfect alignment)

Compact for stats:
```
<path> size=<bytes> mode=<octal> type=<type> uid=<u> gid=<g> mtime=<iso>
```

### 3.2 `cursor.ts`

```ts
export function encodeCursor(state: { offset: number }): string;
export function decodeCursor(cursor: string | undefined): { offset: number } | null;
```

Format: `base64url(JSON.stringify(state))`. Decoder rejects malformed cursors gracefully (returns null → starts from offset 0).

### 3.3 `error-enricher.ts`

```ts
export function enrichError(err: Error | string, context?: { tool?: string }): string;
```

Reads the message string, matches against an ordered regex table, appends a hint. Idempotent (won't double-enrich).

### 3.4 `progress.ts`

```ts
export function sendProgress(
  extra: { _meta?: { progressToken?: string }; sendNotification?: Function },
  current: number,
  total: number,
  message?: string,
): void;
```

No-op when `extra` lacks a progress token or `sendNotification` is missing. Catches send errors so a flaky client doesn't crash the tool.

---

## 4. Critical flows

### 4.1 fs_list with cursor + compact format

```
LLM: fs_list({ path:"/big-dir", limit:50 })
   ↓ default format='compact', no cursor
Server SFTP-readdir → 5000 entries → sort by name
   ↓
slice [0..50], encode cursor for offset=50
   ↓
text = compact-format(entries[0..50])
structured = { entries:[...], count:50, total:5000, nextCursor:"eyJvZmZzZXQiOjUwfQ", format:"compact" }
   ↓
LLM (later): fs_list({ path:"/big-dir", limit:50, cursor:"eyJvZmZzZXQiOjUwfQ" })
   ↓
decode cursor → offset=50, slice [50..100], encode next cursor
   ↓ … repeat until offset >= total → nextCursor: null
```

### 4.2 fs_read with since/hash

```
LLM (first call): fs_read({ path:"/var/log/syslog" })
   ↓
read bytes (cap by maxBytes), compute SHA256 → "sha256:abc123"
   ↓
returns { content:"...long log content...", hash:"sha256:abc123", unchanged:false }

LLM (poll 30s later): fs_read({ path:"/var/log/syslog", since:"sha256:abc123" })
   ↓
read bytes, compute hash. matches?
   ↓ YES
returns { unchanged:true, hash:"sha256:abc123" }   ← ~30 bytes total
   ↓ NO
returns full content + new hash
```

### 4.3 deploy_static_site workflow

```
LLM: deploy_static_site({
  localDir:"./dist",
  remoteRoot:"/var/www/app",
  nginxSite: { serverName:"app.example.com", port:80, configPath:"/etc/nginx/sites-available/app", enableLink:"/etc/nginx/sites-enabled/app" },
  sudoPassword:"…",
  reload:true
})

   ↓ Stage 1: validate paths (path-guard)
   ↓ Stage 2: ensureRemoteDir(/var/www/app)
   ↓ Stage 3: walk localDir → SFTP upload  → progress: 50/120 files
                                            → progress: 100/120 files
                                            → progress: 120/120 files
   ↓ Stage 4: write nginx config to /etc/nginx/sites-available/app (via SFTP)
   ↓ Stage 5: symlink to sites-enabled
   ↓ Stage 6: exec_run_sudo "nginx -t" (validate)
   ↓ Stage 7: exec_run_sudo "systemctl reload nginx"

returns {
  filesUploaded: 120,
  bytesTransferred: 4_532_812,
  nginxConfigured: true,
  nginxReloaded: true,
  durationMs: 8421,
  warnings: []
}
```

### 4.4 fs_rmdir dry run

```
LLM: fs_rmdir({ path:"/var/log/old", recursive:true, dryRun:true })
   ↓
exec: find /var/log/old -type f | wc -l   →  342 files
exec: du -sh /var/log/old                 →  84M
   ↓
returns "DRY RUN: would remove /var/log/old (342 files, 84M). Re-run with dryRun=false to apply."
```

### 4.5 enrichError applied via fail()

```
sftp.readFile rejects with: "EACCES: permission denied, open '/etc/shadow'"
   ↓
fail(err) calls enrichError("EACCES: permission denied, …")
   ↓
matched against table → appends hint
   ↓
final message:
  "EACCES: permission denied, open '/etc/shadow'
   Hint: Try fs_read via exec_run_sudo, or check ownership with fs_stat."
```

---

## 5. Implementation order

1. Foundation modules: `format`, `cursor`, `error-enricher`, `progress`.
2. Wire `enrichError` into `utils.fail()` + add hash helper.
3. Update `connection.ts` (ssh_status outputSchema).
4. Update `capabilities.ts` (outputSchema).
5. Update `filesystem.ts` (fs_list compact+cursor, fs_stat compact, fs_read since, fs_rmdir dryRun, outputSchemas).
6. Update `sftp.ts` (sftp_list compact, sftp_stat outputSchema, sftp_upload_dir/download_dir dryRun + progress).
7. New `workflows.ts` (deploy_static_site, restart_app, git_pull_and_restart).
8. Wire workflows into `server-factory.ts`.
9. Tests for foundation modules.
10. Bump version, update README, build, run tests.

---

## 6. Acceptance criteria

- [ ] `npm test` passes (≥75 cases now)
- [ ] `fs_list` default output is compact (line-per-entry)
- [ ] `fs_list` with `format:'detailed'` returns the v2.1 JSON shape
- [ ] `fs_list` returns `nextCursor` when truncated; passing it back returns the next page
- [ ] `fs_read({path, since:<hash>})` returns `{unchanged:true}` when content unchanged
- [ ] `fs_rmdir({recursive:true, dryRun:true})` reports counts without deleting
- [ ] `sftp_upload_dir({dryRun:true})` reports counts without transferring
- [ ] `deploy_static_site`, `restart_app`, `git_pull_and_restart` registered and visible in tool list
- [ ] Build clean, structured logs working
- [ ] `Permission denied` error messages include a hint
