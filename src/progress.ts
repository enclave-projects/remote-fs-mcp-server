// MCP progress notification helper (U-6).
//
// When the client passes a `progressToken` in the request meta, the handler
// can stream progress events. This is opt-in: clients that don't request
// progress get nothing, and we don't error if the SDK doesn't expose
// sendNotification.

interface ProgressExtra {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: string;
    params: Record<string, unknown>;
  }) => Promise<void> | void;
}

/**
 * Emit a `notifications/progress` event if the caller requested one.
 * No-op + swallow errors when no token is present or send fails.
 */
export function sendProgress(
  extra: ProgressExtra | undefined,
  current: number,
  total: number,
  message?: string,
): void {
  const token = extra?._meta?.progressToken;
  if (token === undefined || token === null) return;
  if (typeof extra?.sendNotification !== "function") return;
  try {
    void extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress: current,
        total,
        ...(message !== undefined ? { message } : {}),
      },
    });
  } catch {
    // Notifications are best-effort; never let them break the tool call.
  }
}

/**
 * Build a throttled progress reporter that only emits at most once every
 * `intervalMs` (default 250ms) plus on the final update. Useful for tight
 * loops in sftp_upload_dir / sftp_download_dir.
 */
export function makeThrottledProgress(
  extra: ProgressExtra | undefined,
  intervalMs = 250,
): (current: number, total: number, message?: string) => void {
  let lastEmit = 0;
  return (current, total, message) => {
    const now = Date.now();
    const isFinal = current >= total;
    if (!isFinal && now - lastEmit < intervalMs) return;
    lastEmit = now;
    sendProgress(extra, current, total, message);
  };
}
