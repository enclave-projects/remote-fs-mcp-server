// ─── SSH Connection Config ────────────────────────────────────────────────────

export type AuthMode =
  | "password"
  | "key_path"
  | "key_inline"
  | "key_passphrase"
  | "agent";

export interface SSHConfig {
  host: string;
  port: number;
  username: string;
  authMode: AuthMode;
  password?: string;
  privateKeyPath?: string;
  privateKeyInline?: string;
  passphrase?: string;
  agentSocket?: string;
  readyTimeout?: number;
  keepaliveInterval?: number;
  // ─── Host-key verification (S-1) ──────────────────────────────────────────
  /** Pin a specific SHA256 fingerprint, e.g. "SHA256:abc..." */
  hostFingerprint?: string;
  /** Path to a known_hosts file. Defaults to ~/.ssh/known_hosts when present. */
  knownHostsPath?: string;
  /** If true, refuse to connect when no expectation matches. Default false (TOFU). */
  strictHostKeyChecking?: boolean;
}

// ─── Exec Options ─────────────────────────────────────────────────────────────

export interface ExecOptions {
  /** Hard timeout in ms before sending KILL to the remote process. */
  timeoutMs?: number;
  /** Per-stream byte cap; once exceeded, output is truncated and the process killed. */
  maxBytes?: number;
  /** Allocate a PTY (needed for some interactive commands and for sudo on requiretty). */
  pty?: boolean;
  /** If set, the value is written to stdin so `sudo -S` can read it. */
  sudoPassword?: string;
}

// ─── Tool Responses ───────────────────────────────────────────────────────────

export interface ToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

// ─── Exec Result ──────────────────────────────────────────────────────────────

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  success: boolean;
  truncated?: boolean;
  timedOut?: boolean;
}

// ─── Connection Info ──────────────────────────────────────────────────────────

export interface ConnectionInfo {
  connected: boolean;
  host?: string;
  port?: number;
  username?: string;
  authMode?: AuthMode;
  connectedAt?: string;
  uptimeSeconds?: number;
  lastError?: string;
}

// ─── File Stat / Dir Entry ────────────────────────────────────────────────────

export interface FileStat {
  path: string;
  size: number;
  mode: string;
  uid: number;
  gid: number;
  atime: string;
  mtime: string;
  type: "file" | "directory" | "symlink" | "other";
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
}

export interface DirEntry {
  name: string;
  type: "file" | "directory" | "symlink" | "other";
  size: number;
  mode: string;
  uid: number;
  gid: number;
  mtime: string;
}
