// Secret-pattern redaction (S-7).
//
// Used by:
//   • audit-log.ts before persisting tool args
//   • error messages before they reach the LLM (via utils.fail / enrichError)
//
// Patterns are intentionally conservative — false positives are far cheaper
// than false negatives (a leaked AWS key in a log is real money).

const PATTERNS: Array<{ name: string; rx: RegExp }> = [
  // AWS access key ID
  { name: "AWS_ACCESS_KEY_ID", rx: /\bAKIA[0-9A-Z]{16}\b/g },
  // GitHub fine-grained / classic / OAuth tokens
  { name: "GITHUB_TOKEN", rx: /\bgh[opsu]_[A-Za-z0-9]{36,}\b/g },
  // GitLab personal access tokens (glpat-...)
  { name: "GITLAB_TOKEN", rx: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  // OpenAI / generic sk- prefixed secret
  { name: "OPENAI_KEY", rx: /\bsk-[A-Za-z0-9]{20,}\b/g },
  // Slack bot/user tokens
  { name: "SLACK_TOKEN", rx: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  // JWT (three base64url segments)
  { name: "JWT", rx: /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g },
  // PEM private key block (multiline)
  {
    name: "PRIVATE_KEY",
    rx: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |DSA |OPENSSH |ENCRYPTED |PGP )?PRIVATE KEY-----/g,
  },
  // key=value style. Conservative: require quotes or end-of-line / whitespace boundary.
  // Matches: password='foo', PASSWD="bar", secret=baz<EOL>, token="quux"
  {
    name: "PASSWORD_ASSIGN",
    rx: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|auth[_-]?token)\s*[:=]\s*(?:"[^"]+"|'[^']+'|[^\s,;]{3,})/gi,
  },
  // Bearer header values
  {
    name: "BEARER",
    rx: /\bBearer\s+[A-Za-z0-9._\-+/=]{16,}\b/g,
  },
];

/** Return a copy of `text` with known secret patterns replaced with `[REDACTED:KIND]`. */
export function redactSecrets(text: string, knownSecrets: string[] = []): string {
  if (!text) return text;
  let out = text;
  // First, scrub user-supplied known secrets verbatim (most reliable — exact match).
  for (const s of knownSecrets) {
    if (!s || s.length < 4) continue;
    out = out.split(s).join("[REDACTED:USER]");
  }
  // Then run the pattern table.
  for (const { name, rx } of PATTERNS) {
    out = out.replace(rx, `[REDACTED:${name}]`);
  }
  return out;
}

/** Recursively redact a value (object / array / string). Numbers/bools pass through. */
export function redactValue(v: unknown, knownSecrets: string[] = []): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === "string") return redactSecrets(v, knownSecrets);
  if (Array.isArray(v)) return v.map((x) => redactValue(x, knownSecrets));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      // Drop common secret-bearing field names entirely.
      if (
        /^(password|passwd|pwd|secret|token|api[_-]?key|auth[_-]?token|sudoPassword|passphrase)$/i.test(
          k,
        )
      ) {
        out[k] = "[REDACTED:FIELD]";
      } else {
        out[k] = redactValue(val, knownSecrets);
      }
    }
    return out;
  }
  return v;
}
