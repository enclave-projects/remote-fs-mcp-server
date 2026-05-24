// SSH host-key verification (S-1).
//
// ssh2's ConnectConfig.hostVerifier(keyBuffer, callback) is invoked with the
// host's raw public-key bytes. We compute SHA256 fingerprint and match against:
//   1. An explicit expectedFingerprint ("SHA256:base64...")
//   2. A known_hosts file (default ~/.ssh/known_hosts), supporting plain and
//      hashed-host (|1|salt|hash) entries
//   3. Otherwise, accept on TOFU mode (default) or reject on strict mode

import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { log } from "./logger.js";

export interface HostVerifierOpts {
  host: string;
  port: number;
  expectedFingerprint?: string;
  knownHostsPath?: string;
  strictHostKeyChecking: boolean;
}

/** Compute the SSH-style SHA256 fingerprint: "SHA256:<base64-no-padding>". */
export function keyFingerprint(keyBuffer: Buffer): string {
  const digest = crypto.createHash("sha256").update(keyBuffer).digest("base64");
  return "SHA256:" + digest.replace(/=+$/, "");
}

/** Normalize "SHA256:abc=" / "abc=" / "SHA256:abc" into "SHA256:abc". */
function normalizeFingerprint(fp: string): string {
  let v = fp.trim();
  if (!v.toUpperCase().startsWith("SHA256:")) v = "SHA256:" + v;
  // Strip any padding.
  v = v.replace(/=+$/, "");
  // Canonicalize the prefix case.
  return "SHA256:" + v.slice("SHA256:".length);
}

/**
 * Check if a known_hosts host-pattern line matches the target host.
 * Handles both plain ("example.com" or "example.com,1.2.3.4" or "[example.com]:2222")
 * and hashed-host ("|1|salt|hash") formats.
 */
function hostPatternMatches(pattern: string, host: string, port: number): boolean {
  if (pattern.startsWith("|1|")) {
    // Hashed: |1|<base64-salt>|<base64-hmac-sha1-of-host>
    const parts = pattern.split("|");
    if (parts.length !== 4) return false;
    const salt = Buffer.from(parts[2], "base64");
    const expected = parts[3];
    const candidates = port === 22 ? [host] : [host, `[${host}]:${port}`];
    for (const cand of candidates) {
      const hmac = crypto.createHmac("sha1", salt).update(cand).digest("base64");
      if (hmac === expected) return true;
    }
    return false;
  }

  // Plain: comma-separated list, possibly with [host]:port
  for (const item of pattern.split(",")) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (port === 22 && trimmed === host) return true;
    if (trimmed === `[${host}]:${port}`) return true;
    if (port === 22 && trimmed === `[${host}]`) return true;
  }
  return false;
}

/**
 * Find the public-key buffer for a (host, port) in a known_hosts file content.
 * Returns null if no matching entry.
 */
export function findKnownHostKey(
  content: string,
  host: string,
  port: number,
): Buffer | null {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    // Format: <host-pattern> <keytype> <base64-key> [comment]
    const tokens = line.split(/\s+/);
    if (tokens.length < 3) continue;
    const [pattern, , key] = tokens;
    if (!hostPatternMatches(pattern, host, port)) continue;
    try {
      return Buffer.from(key, "base64");
    } catch {
      continue;
    }
  }
  return null;
}

function defaultKnownHostsPath(): string {
  return path.join(os.homedir(), ".ssh", "known_hosts");
}

/**
 * Build a ssh2 hostVerifier function based on the verification policy.
 * Returns a callback that ssh2 will call with (keyBuffer, accept).
 */
export function buildHostVerifier(
  opts: HostVerifierOpts,
): (keyBuffer: Buffer, callback: (ok: boolean) => void) => void {
  const { host, port, strictHostKeyChecking } = opts;

  // Resolve known_hosts: explicit path > default ~/.ssh/known_hosts (if exists) > none.
  let knownHostsContent: string | null = null;
  let knownHostsSource: string | null = null;
  const explicit = opts.knownHostsPath;
  const candidate = explicit ?? defaultKnownHostsPath();
  try {
    if (fs.existsSync(candidate)) {
      knownHostsContent = fs.readFileSync(candidate, "utf8");
      knownHostsSource = candidate;
    } else if (explicit) {
      throw new Error(`knownHostsPath does not exist: ${explicit}`);
    }
  } catch (e) {
    if (explicit) throw e;
    // Default file missing is fine; just skip known_hosts.
  }

  const expected = opts.expectedFingerprint
    ? normalizeFingerprint(opts.expectedFingerprint)
    : null;

  return (keyBuffer, callback) => {
    const fp = keyFingerprint(keyBuffer);

    // 1. Pinned fingerprint always wins.
    if (expected) {
      const ok = fp === expected;
      if (!ok) {
        log.warn({
          event: "host_key_mismatch",
          host,
          port,
          expected,
          actual: fp,
        });
      }
      return callback(ok);
    }

    // 2. known_hosts lookup.
    if (knownHostsContent) {
      const known = findKnownHostKey(knownHostsContent, host, port);
      if (known) {
        const ok = known.equals(keyBuffer);
        if (!ok) {
          log.warn({
            event: "host_key_mismatch_known_hosts",
            host,
            port,
            source: knownHostsSource,
            actual: fp,
          });
        }
        return callback(ok);
      }
      if (strictHostKeyChecking) {
        log.warn({
          event: "host_key_unknown_strict",
          host,
          port,
          source: knownHostsSource,
          actual: fp,
        });
        return callback(false);
      }
      // Fall through to TOFU.
    }

    // 3. No expectation set.
    if (strictHostKeyChecking) {
      log.warn({
        event: "host_key_no_expectation_strict",
        host,
        port,
        actual: fp,
      });
      return callback(false);
    }
    log.warn({
      event: "host_key_tofu_accept",
      host,
      port,
      fingerprint: fp,
      hint: "Pin via hostFingerprint or knownHostsPath to disable this warning",
    });
    return callback(true);
  };
}
