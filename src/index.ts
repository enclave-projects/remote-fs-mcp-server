#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Request, type Response, type NextFunction } from "express";
import rateLimit from "express-rate-limit";
import { randomUUID } from "crypto";
import type { Server as HttpServer } from "http";

import { SSHClientManager, sshClient } from "./ssh-client.js";
import type { SSHConfig, AuthMode } from "./types.js";
import { log } from "./logger.js";
import { metrics } from "./metrics.js";
import { flushAudit } from "./audit-log.js";
import { createServer, SERVER_NAME, SERVER_VERSION } from "./server-factory.js";

// ─── Shared shutdown state ───────────────────────────────────────────────────

const inFlight = { n: 0 };
let shuttingDown = false;
let httpServer: HttpServer | null = null;
type Session = { client: SSHClientManager; transport: StreamableHTTPServerTransport };
const sessions = new Map<string, Session>();

const SHUTDOWN_DEADLINE_MS = parseInt(process.env.MCP_SHUTDOWN_DEADLINE_MS ?? "30000", 10);

async function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  log.lifecycle("shutdown_begin", { signal, inFlight: inFlight.n, sessions: sessions.size });

  // 1. Stop accepting new HTTP connections
  if (httpServer) {
    await new Promise<void>((resolve) => {
      httpServer!.close(() => resolve());
    });
  }

  // 2. Wait for in-flight tool calls to drain
  const deadline = Date.now() + SHUTDOWN_DEADLINE_MS;
  while (inFlight.n > 0 && Date.now() < deadline) {
    await sleep(100);
  }
  if (inFlight.n > 0) {
    log.warn({ event: "shutdown_drain_timeout", remaining: inFlight.n });
  }

  // 3. Disconnect all SSH sessions in parallel
  const disconnects: Promise<unknown>[] = [];
  if (sshClient.isConnected()) disconnects.push(sshClient.disconnect().catch(() => {}));
  for (const s of sessions.values()) {
    disconnects.push(s.client.disconnect().catch(() => {}));
  }
  await Promise.all(disconnects);

  // 4. Flush audit log writes
  await flushAudit();

  log.lifecycle("shutdown_complete", { signal });
  process.exit(0);
}

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("uncaughtException", (err) => {
  log.error({ event: "uncaught_exception", message: err.message, stack: err.stack });
});
process.on("unhandledRejection", (reason) => {
  log.error({
    event: "unhandled_rejection",
    message: reason instanceof Error ? reason.message : String(reason),
  });
});

// ─── Optional Env-var Auto-connect ───────────────────────────────────────────

async function maybeAutoConnect(client: SSHClientManager): Promise<void> {
  const host = process.env.SSH_HOST;
  const authMode = process.env.SSH_AUTH_MODE as AuthMode | undefined;
  if (!host || !authMode) return;

  const cfg: SSHConfig = {
    host,
    port: parseInt(process.env.SSH_PORT ?? "22", 10),
    username: process.env.SSH_USERNAME ?? "root",
    authMode,
    password: process.env.SSH_PASSWORD,
    privateKeyPath: process.env.SSH_KEY_PATH,
    privateKeyInline: process.env.SSH_KEY_INLINE,
    passphrase: process.env.SSH_KEY_PASSPHRASE,
    agentSocket: process.env.SSH_AGENT_SOCKET,
    hostFingerprint: process.env.SSH_HOST_FINGERPRINT,
    knownHostsPath: process.env.SSH_KNOWN_HOSTS_PATH,
    strictHostKeyChecking: process.env.SSH_STRICT_HOST_KEY_CHECKING === "true",
  };

  try {
    const msg = await client.connect(cfg);
    log.lifecycle("auto_connect_success", { host, username: cfg.username, message: msg });
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err);
    log.error({ event: "auto_connect_failed", host, message: m });
  }
}

// ─── Stdio Transport ─────────────────────────────────────────────────────────

async function runStdio(): Promise<void> {
  const server = createServer({
    client: sshClient,
    getSessionId: () => "stdio",
    inFlight,
  });
  const transport = new StdioServerTransport();
  await server.connect(transport);
  await maybeAutoConnect(sshClient);
  log.lifecycle("startup", { transport: "stdio", server: SERVER_NAME, version: SERVER_VERSION });
}

// ─── HTTP Transport ──────────────────────────────────────────────────────────

async function runHTTP(): Promise<void> {
  const port = parseInt(process.env.PORT ?? "3000", 10);
  const bindAddr = process.env.HTTP_BIND_ADDR ?? "127.0.0.1";
  const expectedToken = process.env.MCP_AUTH_TOKEN;
  const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  if (!expectedToken) {
    log.error({
      event: "http_startup_failed",
      message: "HTTP transport requires MCP_AUTH_TOKEN. Generate with: openssl rand -hex 32",
    });
    process.exit(1);
  }
  if (expectedToken.length < 16) {
    log.error({ event: "http_startup_failed", message: "MCP_AUTH_TOKEN must be at least 16 chars" });
    process.exit(1);
  }

  const app = express();
  app.use(express.json({ limit: "10mb" }));
  app.use(rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false }));

  // Bearer auth
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/health" || req.path === "/healthz") return next();
    const got = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
    if (got !== expectedToken) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    next();
  });

  // Origin/Host check
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/health" || req.path === "/healthz") return next();
    const origin = req.headers.origin as string | undefined;
    if (origin && allowedOrigins.length > 0 && !allowedOrigins.includes(origin)) {
      res.status(403).json({ error: "origin not allowed" });
      return;
    }
    next();
  });

  // 503 once shutdown begins
  app.use((req: Request, res: Response, next: NextFunction) => {
    if (shuttingDown && req.path !== "/health" && req.path !== "/healthz") {
      res.status(503).json({ error: "shutting down" });
      return;
    }
    next();
  });

  app.post("/mcp", async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    let session: Session | undefined = sessionId ? sessions.get(sessionId) : undefined;

    if (!session) {
      const sshClientForSession = new SSHClientManager();
      let assignedSid = "";
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (sid: string) => {
          assignedSid = sid;
          sessions.set(sid, { client: sshClientForSession, transport });
          log.lifecycle("session_open", { sessionId: sid });
        },
      });
      transport.onclose = () => {
        const sid = transport.sessionId ?? assignedSid;
        if (sid && sessions.has(sid)) {
          sessions.get(sid)?.client.disconnect().catch(() => {});
          sessions.delete(sid);
          log.lifecycle("session_close", { sessionId: sid });
        }
      };
      const mcpServer = createServer({
        client: sshClientForSession,
        getSessionId: () => transport.sessionId ?? assignedSid ?? "pending",
        inFlight,
      });
      await mcpServer.connect(transport);
      session = { client: sshClientForSession, transport };
    }

    await session.transport.handleRequest(req, res, req.body);
  });

  app.get("/mcp", async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (!session) {
      res.status(400).json({ error: "no session" });
      return;
    }
    await session.transport.handleRequest(req, res);
  });

  app.delete("/mcp", async (req: Request, res: Response) => {
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const session = sessionId ? sessions.get(sessionId) : undefined;
    if (session) {
      await session.client.disconnect().catch(() => {});
      try { session.transport.close(); } catch { /* ignore */ }
      sessions.delete(sessionId!);
    }
    res.status(204).end();
  });

  app.get("/health", (_req, res) => {
    res.json({ status: shuttingDown ? "draining" : "ok" });
  });

  // /healthz alias for k8s-style probes.
  app.get("/healthz", (_req, res) => {
    res.json({ status: shuttingDown ? "draining" : "ok" });
  });

  // /metrics — Prometheus scrape target. Bearer-protected (handled above).
  app.get("/metrics", (_req, res) => {
    metrics.setGauge("current_sessions", sessions.size);
    res.set("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
    res.send(metrics.render());
  });

  httpServer = app.listen(port, bindAddr, () => {
    log.lifecycle("startup", {
      transport: "http",
      server: SERVER_NAME,
      version: SERVER_VERSION,
      bind: `${bindAddr}:${port}`,
      readOnly: (process.env.MCP_READ_ONLY ?? "").toLowerCase() === "true",
    });
  });
}

// ─── Entry ───────────────────────────────────────────────────────────────────

const transportMode = process.env.TRANSPORT ?? "stdio";

if (transportMode === "http") {
  runHTTP().catch((err: Error) => {
    log.error({ event: "fatal", message: err.message });
    process.exit(1);
  });
} else {
  runStdio().catch((err: Error) => {
    log.error({ event: "fatal", message: err.message });
    process.exit(1);
  });
}
