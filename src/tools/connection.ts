import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SSHClientManager } from "../ssh-client.js";
import { ok, fail, structured } from "../utils.js";

export function registerConnectionTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── ssh_connect ────────────────────────────────────────────────────────────

  server.registerTool(
    "ssh_connect",
    {
      title: "Connect to Remote Server",
      description:
        "Open an SSH session. Five auth modes: password, key_path, key_inline, key_passphrase, agent. " +
        "Calling again replaces the previous session (the previous one is disconnected first). " +
        "Always call this before any fs_*/exec_*/sftp_* tool.\n\n" +
        "Examples:\n" +
        "• Password:        { host:'1.2.3.4', username:'ubuntu', authMode:'password', password:'…' }\n" +
        "• Key file:        { host:'1.2.3.4', username:'ec2-user', authMode:'key_path', privateKeyPath:'/home/me/.ssh/key.pem' }\n" +
        "• Inline key:      { host:'1.2.3.4', username:'root', authMode:'key_inline', privateKeyInline:'-----BEGIN OPENSSH…' }\n" +
        "• Encrypted key:   { ..., authMode:'key_passphrase', privateKeyPath:'/home/me/.ssh/enc', passphrase:'…' }\n" +
        "• ssh-agent:       { host:'1.2.3.4', username:'ubuntu', authMode:'agent' }\n" +
        "• Pinned host key: { ..., hostFingerprint:'SHA256:abcd1234…' }",
      inputSchema: z.object({
        host: z.string().describe("IP address or hostname"),
        port: z.number().int().min(1).max(65535).default(22).describe("SSH port"),
        username: z.string().describe("SSH login user"),
        authMode: z
          .enum(["password", "key_path", "key_inline", "key_passphrase", "agent"])
          .describe("Authentication method"),
        password: z.string().optional().describe("Password (authMode=password)"),
        privateKeyPath: z.string().optional().describe("Absolute path to private key file"),
        privateKeyInline: z.string().optional().describe("Raw PEM private key string"),
        passphrase: z.string().optional().describe("Passphrase for encrypted private key"),
        agentSocket: z.string().optional().describe("SSH agent socket path (default: $SSH_AUTH_SOCK)"),
        readyTimeout: z.number().int().min(1000).optional().describe("Connect timeout ms (default 30000)"),
        keepaliveInterval: z.number().int().min(0).optional().describe("Keepalive ms (default 10000)"),
        // ─── Host-key verification (S-1) ─────────────────────────────────────
        hostFingerprint: z
          .string()
          .optional()
          .describe("Pin a SHA256 fingerprint (e.g. 'SHA256:abc...') for strict host-key match"),
        knownHostsPath: z
          .string()
          .optional()
          .describe("Path to a known_hosts file. Defaults to ~/.ssh/known_hosts when present"),
        strictHostKeyChecking: z
          .boolean()
          .default(false)
          .describe("Reject if no expectation matches. Default false (TOFU with warning)"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (params) => {
      try {
        const msg = await ssh.connect(params);
        return ok(msg);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── ssh_disconnect ─────────────────────────────────────────────────────────

  server.registerTool(
    "ssh_disconnect",
    {
      title: "Disconnect SSH Session",
      description: "Close the active SSH connection. Safe to call when not connected.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const msg = await ssh.disconnect();
        return ok(msg);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // ─── ssh_status (with outputSchema — T-3) ──────────────────────────────────

  const connectionInfoSchema = z.object({
    connected: z.boolean(),
    host: z.string().optional(),
    port: z.number().optional(),
    username: z.string().optional(),
    authMode: z.enum(["password", "key_path", "key_inline", "key_passphrase", "agent"]).optional(),
    connectedAt: z.string().optional(),
    uptimeSeconds: z.number().optional(),
    lastError: z.string().optional(),
  });

  server.registerTool(
    "ssh_status",
    {
      title: "SSH Connection Status",
      description:
        "Report current connection state. When connected, returns host, port, username, " +
        "authMode, connectedAt, and uptimeSeconds. When disconnected, returns lastError if any.",
      inputSchema: z.object({}),
      outputSchema: connectionInfoSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const status = ssh.getStatus();
      return structured(JSON.stringify(status, null, 2), status as unknown as Record<string, unknown>);
    },
  );

  // ─── ssh_reconnect ──────────────────────────────────────────────────────────

  server.registerTool(
    "ssh_reconnect",
    {
      title: "Reconnect SSH Session",
      description:
        "Reconnect using the previously-supplied credentials. Useful after a network blip or " +
        "idle-timeout disconnect. Fails if ssh_connect was never called in this session.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const msg = await ssh.reconnect();
        return ok(msg);
      } catch (e) {
        return fail(e);
      }
    },
  );
}
