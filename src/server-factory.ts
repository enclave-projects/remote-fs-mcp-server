// Server factory: creates an McpServer wired up with all tools, with five
// cross-cutting concerns layered onto every tool registration via a
// monkey-patched server.registerTool:
//
//   1. Read-only mode (S-3) — when MCP_READ_ONLY=true, mutating tools are
//      simply not registered. The LLM doesn't see them.
//   2. In-flight counter (R-C) — tracks running tool calls so graceful
//      shutdown can drain them.
//   3. Structured logging (O-1) — each call is timed and logged.
//   4. Persistent audit log (S-6) — every call is appended NDJSON with
//      redacted args. ★ Sprint 3
//   5. Prometheus metrics (O-2) — counters + histograms for tool calls. ★ Sprint 3

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import type { SSHClientManager } from "./ssh-client.js";
import { log } from "./logger.js";
import { appendAudit } from "./audit-log.js";
import { metrics } from "./metrics.js";
import type { ToolResult } from "./types.js";

import { registerConnectionTools } from "./tools/connection.js";
import { registerFilesystemTools } from "./tools/filesystem.js";
import { registerExecutionTools } from "./tools/execution.js";
import { registerSftpTools } from "./tools/sftp.js";
import { registerCapabilitiesTools } from "./tools/capabilities.js";
import { registerWorkflowTools } from "./tools/workflows.js";
import { registerDockerTools } from "./tools/docker.js";
import { registerGitTools } from "./tools/git.js";
import { registerNetworkTools } from "./tools/network.js";

// ─── Read-only tool allowlist ─────────────────────────────────────────────────

/**
 * Tools that don't mutate remote state. Used to filter registration when
 * MCP_READ_ONLY=true.
 */
const READ_ONLY_TOOLS = new Set<string>([
  // Sprint 1 / 2
  "ssh_connect",
  "ssh_disconnect",
  "ssh_status",
  "ssh_reconnect",
  "fs_list",
  "fs_read",
  "fs_stat",
  "fs_find",
  "fs_grep",
  "fs_disk_usage",
  "exec_env",
  "exec_ps",
  "exec_sysinfo",
  "exec_tail",
  "exec_tail_follow",
  "exec_service", // narrowed to status/logs in read-only mode (see override below)
  "sftp_list",
  "sftp_stat",
  "sftp_download",
  "sftp_download_dir",
  "mcp_capabilities",
  // Sprint 3 read-only additions
  "docker_ps",
  "docker_logs",
  "docker_inspect",
  "docker_compose_logs",
  "docker_stats",
  "git_status",
  "git_log",
  "git_diff",
  "git_branch",
  "net_ping",
  "net_dig",
  "net_curl",
  "net_listen_ports",
  "net_traceroute",
]);

function isReadOnlyMode(): boolean {
  const v = (process.env.MCP_READ_ONLY ?? "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

// ─── Factory ─────────────────────────────────────────────────────────────────

export interface FactoryOpts {
  client: SSHClientManager;
  /** Returns the current session ID (for logs). Lazy because HTTP sessionId is set after server.connect. */
  getSessionId: () => string;
  /** Shared in-flight counter — index.ts reads it during graceful shutdown. */
  inFlight: { n: number };
}

const SERVER_NAME = "remote-fs-mcp-server";
const SERVER_VERSION = "2.3.0";

export function createServer(opts: FactoryOpts): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const readOnly = isReadOnlyMode();
  if (readOnly) log.lifecycle("read_only_mode_enabled", {});

  // Save the original method so we can delegate.
  const original = server.registerTool.bind(server);

  // Replace with our wrapping version.
  // Use `unknown` casts to keep TS happy without losing the original generic.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (server as any).registerTool = function patchedRegisterTool(
    name: string,
    options: Record<string, unknown>,
    handler: (...args: unknown[]) => Promise<ToolResult> | ToolResult,
  ) {
    // Read-only filter
    if (readOnly && !READ_ONLY_TOOLS.has(name)) {
      log.debug({ event: "tool_skipped_read_only", tool: name });
      return undefined;
    }

    // Special case: in read-only mode, narrow exec_service to status/logs.
    if (readOnly && name === "exec_service" && options.inputSchema) {
      const opts2 = { ...options };
      opts2.inputSchema = z.object({
        service: z.string().regex(/^[A-Za-z0-9._@:-]+$/).describe("Service unit name"),
        action: z.enum(["status", "logs"]).describe("Read-only mode allows status/logs only"),
        logLines: z.number().int().min(1).max(10_000).default(100).describe("Lines for action=logs"),
      });
      opts2.description =
        "(Read-only mode) Get status or logs for a systemd unit. " +
        "Mutating actions (start/stop/restart/...) are disabled.";
      options = opts2;
    }

    const wrapped = async (...args: unknown[]): Promise<ToolResult> => {
      opts.inFlight.n++;
      const start = Date.now();
      // First arg from the SDK is the parsed input object (or undefined for no-input tools).
      // We capture it for the audit log; redaction happens at write time.
      const toolArgs = args[0];
      try {
        const result = await handler(...args);
        const durationMs = Date.now() - start;
        const ok = !result.isError;
        log.tool({
          tool: name,
          sessionId: opts.getSessionId(),
          durationMs,
          ok,
        });
        metrics.inc("tool_calls_total", { tool: name, ok: ok ? "true" : "false" });
        metrics.observe("tool_duration_seconds", durationMs / 1000, { tool: name });
        appendAudit({
          ts: new Date().toISOString(),
          sessionId: opts.getSessionId(),
          tool: name,
          durationMs,
          ok,
          args: toolArgs,
        });
        return result;
      } catch (err) {
        const e = err as Error;
        const durationMs = Date.now() - start;
        log.tool({
          tool: name,
          sessionId: opts.getSessionId(),
          durationMs,
          ok: false,
          errorClass: e.constructor?.name ?? "Error",
          message: e.message,
        });
        metrics.inc("tool_calls_total", { tool: name, ok: "false" });
        metrics.observe("tool_duration_seconds", durationMs / 1000, { tool: name });
        appendAudit({
          ts: new Date().toISOString(),
          sessionId: opts.getSessionId(),
          tool: name,
          durationMs,
          ok: false,
          errorClass: e.constructor?.name ?? "Error",
          message: e.message,
          args: toolArgs,
        });
        throw err;
      } finally {
        opts.inFlight.n--;
      }
    };

    return original(name, options as never, wrapped as never);
  };

  // Register all tool groups. The patched registerTool handles filtering+logging.
  registerConnectionTools(server, opts.client);
  registerFilesystemTools(server, opts.client);
  registerExecutionTools(server, opts.client);
  registerSftpTools(server, opts.client);
  registerCapabilitiesTools(server, opts.client);
  registerWorkflowTools(server, opts.client);
  registerDockerTools(server, opts.client);
  registerGitTools(server, opts.client);
  registerNetworkTools(server, opts.client);

  return server;
}

export { SERVER_NAME, SERVER_VERSION };
