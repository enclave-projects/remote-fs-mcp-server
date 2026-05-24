// Opaque base64url cursor for paginated listings (T-2).
//
// The server slices listings server-side and returns nextCursor when more
// data is available. The client passes nextCursor back unchanged on the
// next call to continue from where it left off.

interface CursorState {
  offset: number;
}

/** base64url-encode a small JSON state object. */
export function encodeCursor(state: CursorState): string {
  const json = JSON.stringify(state);
  return Buffer.from(json, "utf8").toString("base64url");
}

/**
 * Decode a previously-issued cursor. Returns null on any parse failure
 * (caller should treat null as "start from offset 0").
 */
export function decodeCursor(cursor: string | undefined | null): CursorState | null {
  if (!cursor) return null;
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    const parsed = JSON.parse(json) as Partial<CursorState>;
    if (typeof parsed.offset !== "number" || parsed.offset < 0 || !Number.isInteger(parsed.offset)) {
      return null;
    }
    return { offset: parsed.offset };
  } catch {
    return null;
  }
}
