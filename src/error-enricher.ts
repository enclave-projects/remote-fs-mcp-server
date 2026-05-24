// Actionable error enrichment (U-1).
//
// Pattern-match common error messages and append a single-line hint that
// helps the LLM choose its next move without hallucinating remediation.
//
// Idempotent: enrichError on an already-enriched message returns it unchanged.

const HINT_MARKER = "\nHint: ";

interface Rule {
  pattern: RegExp;
  hint: string;
  /** Optional context filter — only applies when a tool from this set called. */
  tools?: Set<string>;
}

const RULES: Rule[] = [
  {
    pattern: /permission denied/i,
    hint: "Permission denied. Try exec_run_sudo to run with elevated privileges, or check ownership with fs_stat.",
  },
  {
    pattern: /no such file|enoent/i,
    hint: "Path does not exist. Verify with fs_stat or list the parent with fs_list.",
  },
  {
    pattern: /not a directory|enotdir/i,
    hint: "Path exists but is a file, not a directory. Use fs_read or fs_stat instead.",
  },
  {
    pattern: /is a directory|eisdir/i,
    hint: "Path is a directory, not a file. Use fs_list, or pass recursive:true / use fs_rmdir.",
  },
  {
    pattern: /directory not empty|enotempty/i,
    hint: "Directory is not empty. Pass recursive:true to fs_rmdir to remove its contents.",
  },
  {
    pattern: /command not found|not found in \$path/i,
    hint: "Command not installed on the remote host. Check with mcp_capabilities or install via exec_package.",
  },
  {
    pattern: /connection (closed|reset|refused|lost)|econnreset|epipe/i,
    hint: "Connection dropped. Try ssh_reconnect; the previous credentials are cached.",
  },
  {
    pattern: /not connected/i,
    hint: "No active SSH session. Call ssh_connect first with host/username/authMode.",
  },
  {
    pattern: /authentication (failed|methods? failed)/i,
    hint: "SSH authentication failed. Verify username/password/key in ssh_connect args.",
  },
  {
    pattern: /host key (verification failed|mismatch)/i,
    hint: "Host key did not match. Update hostFingerprint or knownHostsPath, or remove the stale entry from ~/.ssh/known_hosts.",
  },
  {
    pattern: /sudo:.*tty/i,
    hint: "sudo requires a TTY but none was allocated. Pass sudoPassword to exec_run_sudo (forces PTY).",
  },
  {
    pattern: /a password is required/i,
    hint: "sudo wants a password. Pass sudoPassword to exec_run_sudo.",
  },
  {
    pattern: /timed out|etimedout/i,
    hint: "Operation timed out. Increase the timeout parameter or split the work into smaller chunks.",
  },
  {
    pattern: /outside the allowed (remote|local) roots/i,
    hint: "Path allowlist blocks this path. Adjust MCP_ALLOWED_REMOTE_ROOTS / MCP_ALLOWED_LOCAL_ROOTS in the server env.",
  },
  {
    pattern: /disk (quota|full)|enospc/i,
    hint: "Out of disk space. Check with fs_disk_usage and free up space.",
  },
];

/**
 * Append a helpful hint to an error message based on common patterns.
 * Returns the original message unchanged when no rule matches or it is
 * already enriched.
 */
export function enrichError(err: Error | string, context?: { tool?: string }): string {
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.includes(HINT_MARKER)) return raw; // already enriched
  for (const rule of RULES) {
    if (rule.tools && (!context?.tool || !rule.tools.has(context.tool))) continue;
    if (rule.pattern.test(raw)) {
      return raw + HINT_MARKER + rule.hint;
    }
  }
  return raw;
}
