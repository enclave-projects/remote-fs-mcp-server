// Compact text formatting for listings + stats (T-1).
//
// Goal: cut the LLM token cost of fs_list/sftp_list/fs_stat/sftp_stat by
// roughly 3x by replacing pretty-printed JSON with line-per-entry text
// when the caller asks for `format: 'compact'` (the new default).
//
// `format: 'detailed'` returns the v2.1 pretty JSON for callers that parse it.
// `format: 'json'` returns minified single-line JSON.

import type { DirEntry, FileStat } from "./types.js";

export type Format = "compact" | "detailed" | "json";

const TYPE_FLAG: Record<DirEntry["type"], string> = {
  file: "f",
  directory: "d",
  symlink: "l",
  other: "?",
};

/**
 * Pad `s` to `width` chars on the right (left-align). Caps at `cap` to keep
 * a single huge filename from inflating every other row's padding.
 */
function pad(s: string, width: number, cap = 60): string {
  const w = Math.min(width, cap);
  if (s.length >= w) return s + " ";
  return s + " ".repeat(w - s.length);
}

/**
 * Compact, line-per-entry format. Columns: name, type-flag, size, mtime.
 *
 * Example output:
 *   index.html   f      4096  2024-01-15T10:23:45.000Z
 *   static/      d      4096  2024-01-14T08:00:00.000Z
 *   data.json    f   9876543  2024-01-15T11:00:01.000Z
 */
function compactDirEntries(entries: DirEntry[]): string {
  if (entries.length === 0) return "(empty)";
  const nameWidth = entries.reduce((m, e) => Math.max(m, e.name.length), 0);
  const sizeWidth = entries.reduce(
    (m, e) => Math.max(m, e.size.toString().length),
    1,
  );
  const lines = entries.map((e) => {
    const name = pad(e.name, nameWidth + 2);
    const flag = TYPE_FLAG[e.type] ?? "?";
    const size = e.size.toString().padStart(sizeWidth, " ");
    return `${name} ${flag}  ${size}  ${e.mtime}`;
  });
  return lines.join("\n");
}

export function formatDirEntries(entries: DirEntry[], format: Format): string {
  if (format === "json") return JSON.stringify(entries);
  if (format === "detailed") return JSON.stringify(entries, null, 2);
  return compactDirEntries(entries);
}

/**
 * Compact stat: a single line with key=value pairs.
 * Example:
 *   /var/www/index.html size=4096 mode=644 type=file uid=1000 gid=1000 mtime=2024-01-15T10:23:45.000Z
 */
function compactStat(s: FileStat): string {
  return [
    s.path,
    `size=${s.size}`,
    `mode=${s.mode}`,
    `type=${s.type}`,
    `uid=${s.uid}`,
    `gid=${s.gid}`,
    `mtime=${s.mtime}`,
  ].join(" ");
}

export function formatStat(s: FileStat, format: Format): string {
  if (format === "json") return JSON.stringify(s);
  if (format === "detailed") return JSON.stringify(s, null, 2);
  return compactStat(s);
}
