// Path allowlist enforcement (S-2).
//
// Reads two env vars at module load:
//   MCP_ALLOWED_REMOTE_ROOTS — comma-separated POSIX absolute paths
//   MCP_ALLOWED_LOCAL_ROOTS  — comma-separated absolute paths (any OS)
//
// When unset, no restriction (preserves v2.0 behaviour).
//
// When set, every assertRemotePath / assertLocalPath call canonicalizes the
// input (resolves `..`, `.`, double slashes) and verifies it's under at least
// one allowed root. Throws a helpful Error otherwise.

import * as path from "path";

function parseRoots(raw: string | undefined, isPosix: boolean): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((r) => {
      const norm = isPosix ? path.posix.normalize(r) : path.resolve(r);
      // Strip trailing slash unless it's "/" itself.
      return norm.length > 1 && norm.endsWith("/") ? norm.slice(0, -1) : norm;
    });
}

const REMOTE_ROOTS = parseRoots(process.env.MCP_ALLOWED_REMOTE_ROOTS, true);
const LOCAL_ROOTS = parseRoots(process.env.MCP_ALLOWED_LOCAL_ROOTS, false);

function isUnder(canonical: string, root: string): boolean {
  if (root === "/") return canonical.startsWith("/");
  return canonical === root || canonical.startsWith(root + "/");
}

/**
 * Canonicalize and verify a remote (POSIX) path is inside the allowlist.
 * Returns the canonical path. Throws if outside the allowlist.
 *
 * `label` is included in the error message ("path", "src", "workdir", ...).
 */
export function assertRemotePath(p: string, label = "path"): string {
  if (!p) throw new Error(`${label} is required`);
  const canonical = path.posix.normalize(p);
  if (REMOTE_ROOTS.length === 0) return canonical;
  if (REMOTE_ROOTS.some((root) => isUnder(canonical, root))) return canonical;
  throw new Error(
    `${label} '${p}' is outside the allowed remote roots: ${REMOTE_ROOTS.join(", ")}. ` +
      `Set MCP_ALLOWED_REMOTE_ROOTS to expand the allowlist.`,
  );
}

/**
 * Canonicalize and verify a local path is inside the allowlist.
 * Returns the canonical absolute path. Throws if outside the allowlist.
 */
export function assertLocalPath(p: string, label = "path"): string {
  if (!p) throw new Error(`${label} is required`);
  const canonical = path.resolve(p);
  if (LOCAL_ROOTS.length === 0) return canonical;
  if (LOCAL_ROOTS.some((root) => isUnder(canonical, root))) return canonical;
  throw new Error(
    `${label} '${p}' is outside the allowed local roots: ${LOCAL_ROOTS.join(", ")}. ` +
      `Set MCP_ALLOWED_LOCAL_ROOTS to expand the allowlist.`,
  );
}

/** Diagnostics: returns the configured remote roots (read-only copy). */
export function remoteRoots(): string[] {
  return [...REMOTE_ROOTS];
}

/** Diagnostics: returns the configured local roots (read-only copy). */
export function localRoots(): string[] {
  return [...LOCAL_ROOTS];
}

/** True when at least one allowlist (remote or local) is configured. */
export function isPathGuardActive(): boolean {
  return REMOTE_ROOTS.length > 0 || LOCAL_ROOTS.length > 0;
}
