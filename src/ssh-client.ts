import { Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import * as fs from "fs";
import type { SSHConfig, ExecResult, ExecOptions, ConnectionInfo } from "./types.js";
import { buildHostVerifier } from "./host-key.js";
import { withRetry, isTransientError } from "./retry.js";
import { metrics } from "./metrics.js";
import { log } from "./logger.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB

/**
 * One SSH session with bounded exec, SFTP caching, and a connect mutex.
 *
 * Constructed once per stdio process or once per HTTP MCP session.
 * Never share across concurrent operators — see audit H-1.
 */
export class SSHClientManager {
  private client: Client | null = null;
  private config: SSHConfig | null = null;
  private connected = false;
  private connectedAt: Date | null = null;
  private lastError: string | null = null;
  private sftp: SFTPWrapper | null = null;
  private sftpPromise: Promise<SFTPWrapper> | null = null;

  // ─── ConnectConfig builder ─────────────────────────────────────────────────

  private buildConnectConfig(cfg: SSHConfig): ConnectConfig {
    const hostVerifier = buildHostVerifier({
      host: cfg.host,
      port: cfg.port,
      expectedFingerprint: cfg.hostFingerprint,
      knownHostsPath: cfg.knownHostsPath,
      strictHostKeyChecking: cfg.strictHostKeyChecking ?? false,
    });
    const base: ConnectConfig = {
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      readyTimeout: cfg.readyTimeout ?? 30_000,
      keepaliveInterval: cfg.keepaliveInterval ?? 10_000,
      keepaliveCountMax: 3,
      hostVerifier,
    };

    switch (cfg.authMode) {
      case "password":
        if (!cfg.password) throw new Error("Auth mode 'password' requires password");
        return { ...base, password: cfg.password };

      case "key_path":
        if (!cfg.privateKeyPath) throw new Error("Auth mode 'key_path' requires privateKeyPath");
        if (!fs.existsSync(cfg.privateKeyPath)) {
          throw new Error(`Private key file not found: ${cfg.privateKeyPath}`);
        }
        return {
          ...base,
          privateKey: fs.readFileSync(cfg.privateKeyPath),
          passphrase: cfg.passphrase,
        };

      case "key_inline":
        if (!cfg.privateKeyInline) throw new Error("Auth mode 'key_inline' requires privateKeyInline");
        return {
          ...base,
          privateKey: Buffer.from(cfg.privateKeyInline),
          passphrase: cfg.passphrase,
        };

      case "key_passphrase": {
        if (!cfg.privateKeyPath && !cfg.privateKeyInline) {
          throw new Error("Auth mode 'key_passphrase' requires privateKeyPath or privateKeyInline");
        }
        if (!cfg.passphrase) throw new Error("Auth mode 'key_passphrase' requires passphrase");
        const key = cfg.privateKeyPath
          ? fs.readFileSync(cfg.privateKeyPath)
          : Buffer.from(cfg.privateKeyInline!);
        return { ...base, privateKey: key, passphrase: cfg.passphrase };
      }

      case "agent": {
        const agentSocket = cfg.agentSocket ?? process.env.SSH_AUTH_SOCK;
        if (!agentSocket) {
          throw new Error("Auth mode 'agent' requires agentSocket or SSH_AUTH_SOCK env var");
        }
        return { ...base, agent: agentSocket };
      }

      default:
        throw new Error(`Unknown auth mode: ${(cfg as SSHConfig).authMode}`);
    }
  }

  // ─── Connect with a chained-queue mutex (fixes R-2) ────────────────────────

  // A single chained promise that every connect() call appends to.
  // This guarantees N concurrent callers serialize correctly regardless of
  // resolution order — unlike the v2 "if inflight, await" pattern which
  // could double-fire on three or more concurrent calls.
  private connectQueue: Promise<unknown> = Promise.resolve();

  async connect(cfg: SSHConfig): Promise<string> {
    const next = this.connectQueue.then(
      () => this.doConnect(cfg),
      () => this.doConnect(cfg),
    );
    // Swallow rejection on the queue so a failed connect doesn't poison
    // subsequent connects, but still propagate it to the caller via `next`.
    this.connectQueue = next.catch(() => {});
    try {
      const result = await next;
      metrics.inc("ssh_connects_total", { ok: "true" });
      metrics.setGauge("ssh_connected", 1);
      return result;
    } catch (e) {
      metrics.inc("ssh_connects_total", { ok: "false" });
      throw e;
    }
  }

  private async doConnect(cfg: SSHConfig): Promise<string> {
    if (this.connected) await this.disconnect();

    return new Promise((resolve, reject) => {
      let connectCfg: ConnectConfig;
      try {
        connectCfg = this.buildConnectConfig(cfg);
      } catch (e) {
        reject(e);
        return;
      }

      const client = new Client();
      let settled = false;

      client.on("ready", () => {
        if (settled) return;
        settled = true;
        this.client = client;
        this.config = cfg;
        this.connected = true;
        this.connectedAt = new Date();
        this.lastError = null;
        resolve(`Connected to ${cfg.username}@${cfg.host}:${cfg.port} via ${cfg.authMode}`);
      });

      client.on("error", (err: Error) => {
        this.lastError = err.message;
        if (!settled) {
          settled = true;
          this.connected = false;
          reject(new Error(`SSH connection failed: ${err.message}`));
        }
      });

      client.on("close", () => {
        const wasConnected = this.connected;
        if (this.client === client) {
          this.connected = false;
          this.client = null;
          this.sftp = null;
          this.sftpPromise = null;
          this.connectedAt = null;
          if (wasConnected && !this.lastError) {
            this.lastError = "Connection closed by peer or network";
          }
        }
      });

      client.connect(connectCfg);
    });
  }

  // ─── Disconnect ────────────────────────────────────────────────────────────

  async disconnect(): Promise<string> {
    if (this.sftp) {
      try { this.sftp.end(); } catch { /* ignore */ }
      this.sftp = null;
      this.sftpPromise = null;
    }
    if (!this.client) {
      this.connected = false;
      metrics.setGauge("ssh_connected", 0);
      return "No active connection";
    }
    const c = this.client;
    this.client = null;
    this.connected = false;
    this.config = null;
    this.connectedAt = null;
    metrics.setGauge("ssh_connected", 0);
    try { c.end(); } catch { /* ignore */ }
    return "Disconnected successfully";
  }

  // ─── Reconnect using cached config ─────────────────────────────────────────

  async reconnect(): Promise<string> {
    if (!this.config) throw new Error("No previous connection config to reconnect with");
    const cfg = this.config;
    await this.disconnect();
    return this.connect(cfg);
  }

  // ─── Status (fixes L-6 by including port + uptime) ─────────────────────────

  getStatus(): ConnectionInfo {
    if (!this.connected || !this.config) {
      return { connected: false, lastError: this.lastError ?? undefined };
    }
    const uptimeSeconds = this.connectedAt
      ? Math.floor((Date.now() - this.connectedAt.getTime()) / 1000)
      : undefined;
    return {
      connected: true,
      host: this.config.host,
      port: this.config.port,
      username: this.config.username,
      authMode: this.config.authMode,
      connectedAt: this.connectedAt?.toISOString(),
      uptimeSeconds,
    };
  }

  isConnected(): boolean {
    return this.connected && this.client !== null;
  }

  requireConnection(): Client {
    if (!this.client || !this.connected) {
      const reason = this.lastError ? ` Last error: ${this.lastError}` : "";
      throw new Error(`Not connected. Call ssh_connect first.${reason}`);
    }
    return this.client;
  }

  // ─── Bounded, timed exec (fixes H-2 unbounded output, H-3 unused timeout) ──

  /**
   * Run a command with bounded output, wall-clock timeout, optional sudo
   * password via stdin, and one automatic retry on transient errors.
   *
   * Transient errors that trigger a reconnect+retry: ECONNRESET, EPIPE,
   * ETIMEDOUT, "Channel open failure", "Not connected", connection-closed.
   * See retry.ts for the full list. Permission/path errors are NOT retried.
   *
   * Note: retry only fires on errors thrown from the SSH layer (e.g.
   * channel-open failures). A successfully-executed command that exits
   * non-zero is NOT retried — that's a logical error, not transient.
   */
  async exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    let retried = false;
    const result = await withRetry(
      () => this.execOnce(command, opts),
      {
        maxRetries: 1,
        beforeRetry: async () => {
          retried = true;
          metrics.inc("ssh_exec_retries_total");
          log.warn({ event: "ssh_exec_retry", reason: "transient" });
          // Reconnect using the cached config to recover from a broken channel.
          if (this.config) {
            try {
              await this.reconnect();
            } catch (e) {
              log.warn({
                event: "ssh_exec_retry_reconnect_failed",
                message: e instanceof Error ? e.message : String(e),
              });
            }
          }
        },
      },
    );
    metrics.inc("ssh_exec_total", { ok: result.success ? "true" : "false" });
    if (result.truncated) metrics.inc("ssh_exec_truncated_total");
    if (result.timedOut) metrics.inc("ssh_exec_timed_out_total");
    void retried; // currently unused; reserved for future field
    return result;
  }

  /**
   * Internal: single attempt. Errors that look transient are thrown so
   * withRetry can retry; all other errors land in the `success: false`
   * result so callers see the same structured shape.
   */
  private execOnce(command: string, opts: ExecOptions): Promise<ExecResult> {
    const {
      timeoutMs = DEFAULT_TIMEOUT_MS,
      maxBytes = DEFAULT_MAX_BYTES,
      pty = false,
      sudoPassword,
    } = opts;
    const client = this.requireConnection();

    return new Promise((resolve, reject) => {
      client.exec(command, { pty }, (err, stream) => {
        if (err) {
          // If transient, throw so withRetry catches it. Otherwise resolve
          // with structured failure (same as v2 behaviour).
          if (isTransientError(err)) {
            reject(err);
            return;
          }
          resolve({ stdout: "", stderr: err.message, exitCode: -1, success: false });
          return;
        }

        let stdout = "";
        let stderr = "";
        let stdoutOver = false;
        let stderrOver = false;
        let timedOut = false;
        let killed = false;

        const append = (
          cur: string,
          chunk: string,
          over: boolean,
        ): { val: string; over: boolean } => {
          if (over) return { val: cur, over: true };
          if (cur.length + chunk.length <= maxBytes) {
            return { val: cur + chunk, over: false };
          }
          return {
            val: cur + chunk.slice(0, Math.max(0, maxBytes - cur.length)),
            over: true,
          };
        };

        const killStream = (): void => {
          if (killed) return;
          killed = true;
          try { stream.signal("KILL"); } catch { /* ignore */ }
          try { stream.close(); } catch { /* ignore */ }
        };

        const timer = setTimeout(() => {
          timedOut = true;
          killStream();
        }, timeoutMs);

        // Sudo password via stdin (fixes H-4: no echo argv leak).
        // R-3: treat empty string the same as missing.
        if (sudoPassword) {
          stream.write(sudoPassword + "\n");
        }

        stream.on("data", (data: Buffer) => {
          const r = append(stdout, data.toString("utf8"), stdoutOver);
          stdout = r.val;
          stdoutOver = r.over;
          // R-1: kill on EITHER stream overflowing, not both.
          if (stdoutOver || stderrOver) killStream();
        });

        stream.stderr.on("data", (data: Buffer) => {
          const r = append(stderr, data.toString("utf8"), stderrOver);
          stderr = r.val;
          stderrOver = r.over;
          if (stdoutOver || stderrOver) killStream();
        });

        stream.on("close", (code: number | null) => {
          clearTimeout(timer);
          const exitCode = code ?? (timedOut ? 124 : -1);
          resolve({
            stdout,
            stderr,
            exitCode,
            success: exitCode === 0 && !timedOut,
            truncated: stdoutOver || stderrOver,
            timedOut,
          });
        });
      });
    });
  }

  // ─── SFTP with caching (fixes M-3) ─────────────────────────────────────────

  async getSftp(): Promise<SFTPWrapper> {
    if (this.sftp) return this.sftp;
    if (this.sftpPromise) return this.sftpPromise;

    const client = this.requireConnection();
    this.sftpPromise = new Promise<SFTPWrapper>((resolve, reject) => {
      client.sftp((err, sftp) => {
        if (err) {
          this.sftpPromise = null;
          reject(new Error(`SFTP subsystem error: ${err.message}`));
          return;
        }
        sftp.on("close", () => {
          if (this.sftp === sftp) this.sftp = null;
        });
        sftp.on("error", () => {
          if (this.sftp === sftp) this.sftp = null;
        });
        this.sftp = sftp;
        this.sftpPromise = null;
        resolve(sftp);
      });
    });
    return this.sftpPromise;
  }
}

// Singleton for stdio mode (one process = one operator).
// HTTP mode constructs its own per-session managers — see src/index.ts.
export const sshClient = new SSHClientManager();
