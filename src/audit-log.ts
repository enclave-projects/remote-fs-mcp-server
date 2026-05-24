// Persistent audit log (S-6).
//
// NDJSON to a rotating file. Every tool call lands here with redacted args,
// outcome, and duration. Disabled if MCP_AUDIT_LOG_PATH=off.
//
// Design:
//   • Async appendFile (non-blocking) — never let audit-log latency leak
//     into tool latency.
//   • Sync rotation check on every write (fast: just a stat()).
//   • Errors swallowed (audit log MUST NOT crash the server).
//   • Best-effort flush on graceful shutdown.

import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { redactValue } from "./redact.js";

export interface AuditEvent {
  ts: string;
  sessionId: string;
  tool: string;
  durationMs: number;
  ok: boolean;
  errorClass?: string;
  message?: string;
  args?: unknown;
}

const ROTATE_BYTES_DEFAULT = 10 * 1024 * 1024; // 10 MiB
const ROTATE_KEEP = 5;

let cachedPath: string | null | undefined; // undefined=unset, null=disabled
let writeQueue: Promise<unknown> = Promise.resolve();

function envPath(): string | null {
  const v = process.env.MCP_AUDIT_LOG_PATH;
  if (!v) return path.join(os.homedir(), ".remote-fs-mcp", "audit.log");
  if (v.toLowerCase() === "off" || v === "/dev/null") return null;
  return v;
}

function rotateBytes(): number {
  const v = parseInt(process.env.MCP_AUDIT_LOG_ROTATE_BYTES ?? "", 10);
  return Number.isFinite(v) && v > 0 ? v : ROTATE_BYTES_DEFAULT;
}

export function getAuditLogPath(): string | null {
  if (cachedPath === undefined) cachedPath = envPath();
  return cachedPath;
}

/** Force re-read of env vars. Used by tests. */
export function _resetAuditLogPath(): void {
  cachedPath = undefined;
}

let onRotate: (() => void) | null = null;
/** Test/instrumentation hook. */
export function _setOnRotate(fn: (() => void) | null): void {
  onRotate = fn;
}

function ensureDir(p: string): void {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
  } catch {
    /* swallow */
  }
}

/** Rotate `audit.log` → `audit.log.1`, `.1`→`.2`, etc. Drop oldest. */
function rotate(p: string): void {
  try {
    for (let i = ROTATE_KEEP - 1; i >= 1; i--) {
      const src = `${p}.${i}`;
      const dst = `${p}.${i + 1}`;
      if (fs.existsSync(src)) {
        try {
          fs.renameSync(src, dst);
        } catch {
          /* skip */
        }
      }
    }
    if (fs.existsSync(p)) {
      try {
        fs.renameSync(p, `${p}.1`);
      } catch {
        /* skip */
      }
    }
    if (onRotate) {
      try {
        onRotate();
      } catch {
        /* swallow */
      }
    }
  } catch {
    /* swallow */
  }
}

function rotateIfNeeded(p: string, threshold: number): void {
  try {
    const st = fs.statSync(p);
    if (st.size >= threshold) rotate(p);
  } catch {
    /* file may not exist yet */
  }
}

/** Append one event. Non-blocking; errors swallowed. */
export function appendAudit(event: AuditEvent): void {
  const p = getAuditLogPath();
  if (!p) return;

  // Redact args before writing.
  const safe: AuditEvent = {
    ...event,
    args: event.args === undefined ? undefined : redactValue(event.args),
    message: event.message ? String(event.message).slice(0, 4096) : undefined,
  };

  ensureDir(p);
  rotateIfNeeded(p, rotateBytes());

  const line = JSON.stringify(safe) + "\n";
  // Chain on writeQueue so writes stay ordered.
  writeQueue = writeQueue.then(
    () =>
      new Promise<void>((resolve) => {
        fs.appendFile(p, line, (err) => {
          if (err) {
            // Silent fail. Audit log MUST NOT crash the server.
            // We could surface to stderr but that's the logger's job.
          }
          resolve();
        });
      }),
    () =>
      new Promise<void>((resolve) => {
        fs.appendFile(p, line, () => resolve());
      }),
  );
}

/** Wait for all pending writes to flush. Used during graceful shutdown. */
export async function flushAudit(): Promise<void> {
  await writeQueue.catch(() => undefined);
}
