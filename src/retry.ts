// withRetry — small helper for retrying transient SSH errors.
//
// Used by ssh-client.exec() and friends. Default: one retry on a curated
// list of transient patterns; non-transient errors throw immediately.

const TRANSIENT_PATTERNS: RegExp[] = [
  /\bECONNRESET\b/,
  /\bEPIPE\b/,
  /\bETIMEDOUT\b/,
  /Channel open failure/i,
  /Connection closed by peer/i,
  /Not connected\. Call ssh_connect/i, // covers our own message after a drop
  /server unexpectedly closed/i,
];

export function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return TRANSIENT_PATTERNS.some((rx) => rx.test(msg));
}

export interface RetryOpts {
  /** Max retry attempts. Default 1 (so total = 2 tries). */
  maxRetries?: number;
  /** Override which errors are retryable. */
  isTransient?: (e: unknown) => boolean;
  /** Called before each retry. Useful for `await ssh.reconnect()`. */
  beforeRetry?: (e: unknown, attempt: number) => Promise<void> | void;
  /** Called when a retry is about to occur. For metrics/logging. */
  onRetry?: (e: unknown, attempt: number) => void;
}

export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOpts = {}): Promise<T> {
  const { maxRetries = 1, isTransient = isTransientError, beforeRetry, onRetry } = opts;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (attempt >= maxRetries || !isTransient(e)) throw e;
      if (onRetry) {
        try {
          onRetry(e, attempt + 1);
        } catch {
          /* swallow */
        }
      }
      if (beforeRetry) {
        try {
          await beforeRetry(e, attempt + 1);
        } catch {
          /* swallow — retry will fail again if reconnect failed */
        }
      }
    }
  }
  throw lastErr;
}
