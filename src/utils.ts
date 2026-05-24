import * as crypto from "crypto";
import type { ExecResult, ToolResult } from "./types.js";
import { enrichError } from "./error-enricher.js";

// ─── Response Helpers ─────────────────────────────────────────────────────────

export function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

/**
 * Build an error ToolResult. The message is run through enrichError so
 * the LLM sees an actionable suggestion alongside the raw error text.
 */
export function fail(e: unknown, context?: { tool?: string }): ToolResult {
  const msg = e instanceof Error ? e.message : String(e);
  const enriched = enrichError(msg, context);
  return { content: [{ type: "text", text: `Error: ${enriched}` }], isError: true };
}

/**
 * Tool result with both human-readable text and machine-parseable structured data.
 * Use this for any tool that returns JSON-shaped data (stat, list, status, etc.).
 */
export function structured(text: string, data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: data,
  };
}

// ─── Format exec result ───────────────────────────────────────────────────────

export function fmtExec(result: ExecResult): string {
  const parts: string[] = [];
  if (result.stdout.trim()) parts.push(result.stdout.trim());
  if (result.stderr.trim()) parts.push(`[stderr]\n${result.stderr.trim()}`);
  if (!result.success) parts.push(`[exit code: ${result.exitCode}]`);
  if (result.timedOut) parts.push("[killed: command exceeded timeout]");
  if (result.truncated) parts.push("[output truncated by server cap]");
  return parts.join("\n") || "(no output)";
}

// ─── Shell Argument Escaping (fixes audit C-1) ────────────────────────────────

export function shArg(s: string): string {
  if (s.includes("\0")) throw new Error("Argument contains null byte");
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

// ─── Mask Secrets In Strings ──────────────────────────────────────────────────

export function redact(s: string, secret: string | undefined | null): string {
  if (!secret) return s;
  return s.split(secret).join("[REDACTED]");
}

// ─── Mode Parsing ─────────────────────────────────────────────────────────────

export function parseOctalMode(s: string | undefined): number | undefined {
  if (!s) return undefined;
  if (!/^[0-7]{3,4}$/.test(s)) return undefined;
  return parseInt(s, 8);
}

export function modeToOctalString(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(3, "0");
}

export function modeToType(mode: number): "file" | "directory" | "symlink" | "other" {
  const t = mode & 0o170000;
  if (t === 0o040000) return "directory";
  if (t === 0o120000) return "symlink";
  if (t === 0o100000) return "file";
  return "other";
}

// ─── Content hashing for `since` parameter (T-4) ──────────────────────────────

/**
 * Compute a content hash usable as a `since` token. Uses SHA-256 truncated
 * to 16 base64url chars (~96 bits) — collision-resistant enough for
 * change-detection without burning tokens.
 *
 * Format: "sha256:<base64url>"
 */
export function contentHash(buf: Buffer | string): string {
  const data = typeof buf === "string" ? Buffer.from(buf, "utf8") : buf;
  const digest = crypto.createHash("sha256").update(data).digest("base64url");
  return `sha256:${digest.slice(0, 16)}`;
}

// Re-export for tools that want to enrich errors mid-flight.
export { enrichError };
