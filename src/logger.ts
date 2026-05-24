// Tiny stderr-NDJSON logger. No deps.
//
// Each call emits a single line to stderr:
//   {"ts":"2026-05-24T10:15:23.123Z","level":"info","tool":"fs_read","durationMs":12,"ok":true}
//
// Honours LOG_LEVEL env var: debug | info | warn | error (default: info).

type Level = "debug" | "info" | "warn" | "error";

const LEVELS: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

function currentLevel(): number {
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase() as Level;
  return LEVELS[raw] ?? LEVELS.info;
}

function emit(level: Level, fields: Record<string, unknown>): void {
  if (LEVELS[level] < currentLevel()) return;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...fields });
  process.stderr.write(line + "\n");
}

export const log = {
  debug: (fields: Record<string, unknown>): void => emit("debug", fields),
  info: (fields: Record<string, unknown>): void => emit("info", fields),
  warn: (fields: Record<string, unknown>): void => emit("warn", fields),
  error: (fields: Record<string, unknown>): void => emit("error", fields),

  /** Lifecycle events: startup, shutdown, auto-connect, etc. */
  lifecycle(event: string, fields: Record<string, unknown> = {}): void {
    emit("info", { event, ...fields });
  },

  /** Tool-call result. Common shape across success/failure for easy aggregation. */
  tool(fields: {
    tool: string;
    sessionId: string;
    durationMs: number;
    ok: boolean;
    errorClass?: string;
    message?: string;
  }): void {
    emit(fields.ok ? "info" : "error", { event: "tool_call", ...fields });
  },
};
