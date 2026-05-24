// Network diagnostic tools (F-5).
//
// Wraps standard CLI tools (ping, dig, curl, ss, traceroute) on the remote.
// All read-only.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SSHClientManager } from "../ssh-client.js";
import { fail, structured, shArg, fmtExec } from "../utils.js";

// Tight host validation: hostnames or IP literals, no shell metacharacters.
const HOST = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9._:\-]+$/, "Invalid host (letters, digits, dot, colon, dash, underscore only)");

// URL: only http/https.
const URL = z
  .string()
  .min(1)
  .max(2048)
  .regex(/^https?:\/\/[^\s'"`$|;><(){}\\]+$/i, "Invalid URL (http/https only, no shell metachars)");

export function registerNetworkTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── net_ping ──────────────────────────────────────────────────────────────

  server.registerTool(
    "net_ping",
    {
      title: "ping host",
      description: "Send ICMP echos. Default 4 packets.",
      inputSchema: z.object({
        host: HOST,
        count: z.number().int().min(1).max(50).default(4),
        timeout: z.number().int().min(1).max(60).default(10),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ host, count, timeout }) => {
      try {
        const cmd = `ping -c ${count} -W ${timeout} ${shArg(host)} 2>&1`;
        const res = await ssh.exec(cmd, {
          timeoutMs: (timeout + count * 1.5 + 5) * 1000,
          maxBytes: 64 * 1024,
        });
        // Parse the summary line: "X packets transmitted, Y received, Z% packet loss, time …"
        const summaryMatch = res.stdout.match(
          /(\d+) packets transmitted, (\d+) received,\s*[+\-]?\d+\s*errors?,?\s*([\d.]+)% packet loss/,
        );
        const altMatch = res.stdout.match(
          /(\d+) packets transmitted, (\d+) received,\s*([\d.]+)% packet loss/,
        );
        const m = summaryMatch ?? altMatch;
        const summary = {
          host,
          transmitted: m ? parseInt(m[1], 10) : count,
          received: m ? parseInt(m[2], 10) : 0,
          lossPct: m ? parseFloat(m[m.length - 1]) : 100,
          alive: res.success,
          stdout: res.stdout,
        };
        return structured(res.stdout, summary);
      } catch (e) {
        return fail(e, { tool: "net_ping" });
      }
    },
  );

  // ─── net_dig ───────────────────────────────────────────────────────────────

  server.registerTool(
    "net_dig",
    {
      title: "DNS lookup (dig)",
      description: "DNS lookup via dig (falls back to nslookup if dig is missing).",
      inputSchema: z.object({
        host: HOST,
        type: z
          .enum(["A", "AAAA", "MX", "TXT", "CNAME", "NS", "SOA", "PTR"])
          .default("A"),
        server: HOST.optional().describe("Use this DNS server"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ host, type, server: dnsServer }) => {
      try {
        const dnsArg = dnsServer ? `@${shArg(dnsServer)} ` : "";
        const cmd = `dig +short ${dnsArg}${shArg(host)} ${type} 2>&1 || nslookup -type=${type} ${shArg(host)} ${dnsServer ? shArg(dnsServer) : ""} 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 15_000, maxBytes: 64 * 1024 });
        const lines = res.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
        return structured(res.stdout || "(no answer)", {
          host,
          type,
          answers: lines,
          count: lines.length,
        });
      } catch (e) {
        return fail(e, { tool: "net_dig" });
      }
    },
  );

  // ─── net_curl ──────────────────────────────────────────────────────────────

  server.registerTool(
    "net_curl",
    {
      title: "HTTP request (curl)",
      description:
        "HTTP fetch from the remote host. Returns status, headers, body. Methods: GET/HEAD/POST/PUT/DELETE/PATCH.\n\n" +
        "Examples:\n" +
        "• Health check: { url: 'http://localhost:8080/healthz' }\n" +
        "• Headers only: { url: 'https://example.com', method: 'HEAD' }",
      inputSchema: z.object({
        url: URL,
        method: z.enum(["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"]).default("GET"),
        headers: z
          .record(
            z.string().regex(/^[A-Za-z0-9\-_]+$/, "Invalid header name"),
            z.string().max(2048),
          )
          .optional(),
        body: z.string().max(64 * 1024).optional().describe("Request body (text)"),
        timeout: z.number().int().min(1).max(60).default(15),
        insecure: z.boolean().default(false).describe("Skip TLS verification (-k)"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ url, method, headers, body, timeout, insecure }) => {
      try {
        const args = ["-sS", "-i", "--max-time", String(timeout), "-X", method];
        if (insecure) args.push("-k");
        if (headers) {
          for (const [k, v] of Object.entries(headers)) {
            args.push("-H", shArg(`${k}: ${v}`));
          }
        }
        if (body !== undefined && method !== "GET" && method !== "HEAD") {
          args.push("--data-binary", shArg(body));
        }
        args.push(shArg(url));
        const cmd = `curl ${args.join(" ")}`;
        const res = await ssh.exec(cmd, {
          timeoutMs: (timeout + 5) * 1000,
          maxBytes: 1 * 1024 * 1024,
        });
        // First line: HTTP/x.y N MESSAGE
        const firstLine = res.stdout.split("\n", 1)[0] ?? "";
        const statusMatch = firstLine.match(/^HTTP\/\S+\s+(\d{3})/);
        const status = statusMatch ? parseInt(statusMatch[1], 10) : null;
        // Split headers/body at first blank line.
        const sepIdx = res.stdout.indexOf("\n\n");
        const head = sepIdx >= 0 ? res.stdout.slice(0, sepIdx) : res.stdout;
        const respBody = sepIdx >= 0 ? res.stdout.slice(sepIdx + 2) : "";
        return structured(res.stdout, {
          url,
          method,
          status,
          headers: head,
          body: respBody,
          truncated: res.truncated ?? false,
        });
      } catch (e) {
        return fail(e, { tool: "net_curl" });
      }
    },
  );

  // ─── net_listen_ports ──────────────────────────────────────────────────────

  server.registerTool(
    "net_listen_ports",
    {
      title: "List listening ports",
      description: "Listening TCP/UDP ports with owning process where available.",
      inputSchema: z.object({
        protocol: z.enum(["tcp", "udp", "both"]).default("both"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ protocol }) => {
      try {
        const flag =
          protocol === "tcp" ? "-tlnp" : protocol === "udp" ? "-ulnp" : "-tulnp";
        // Try ss first (ip-aware), fallback to netstat.
        const cmd = `ss ${flag} 2>/dev/null || netstat ${flag} 2>/dev/null || true`;
        const res = await ssh.exec(cmd, { timeoutMs: 10_000, maxBytes: 512 * 1024 });
        const lines = res.stdout.split("\n").filter((l) => l.trim());
        // Header detection
        const dataLines = lines.filter(
          (l) => !/^Netid|^Active|^Proto|^State/.test(l) && /^[a-z]/i.test(l),
        );
        const ports: Array<{
          proto: string;
          localAddr: string;
          port: number;
          process?: string;
          pid?: number;
        }> = [];
        for (const l of dataLines) {
          // ss: tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=1234,fd=3))
          const proto = (l.match(/^\S+/) ?? [""])[0].toLowerCase();
          const addrMatch = l.match(/(?:^|\s)([0-9a-fA-F:.\[\]*]+):(\d+)\s/);
          if (!addrMatch) continue;
          const localAddr = addrMatch[1];
          const port = parseInt(addrMatch[2], 10);
          const procMatch = l.match(/users?:\(?\("([^"]+)",\s*pid=(\d+)/);
          ports.push({
            proto,
            localAddr,
            port,
            process: procMatch?.[1],
            pid: procMatch ? parseInt(procMatch[2], 10) : undefined,
          });
        }
        const text =
          ports.length === 0
            ? res.stdout || "(no listeners detected)"
            : ports
                .map(
                  (p) =>
                    `${p.proto.padEnd(4)} ${`${p.localAddr}:${p.port}`.padEnd(30)} ${p.process ?? ""}${p.pid ? `(${p.pid})` : ""}`,
                )
                .join("\n");
        return structured(text, { ports, count: ports.length });
      } catch (e) {
        return fail(e, { tool: "net_listen_ports" });
      }
    },
  );

  // ─── net_traceroute ────────────────────────────────────────────────────────

  server.registerTool(
    "net_traceroute",
    {
      title: "traceroute / tracepath",
      description: "Route trace to a host. Uses tracepath if traceroute is missing.",
      inputSchema: z.object({
        host: HOST,
        maxHops: z.number().int().min(1).max(64).default(20),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ host, maxHops }) => {
      try {
        const cmd = `traceroute -n -m ${maxHops} ${shArg(host)} 2>&1 || tracepath -n -m ${maxHops} ${shArg(host)} 2>&1 || echo "traceroute and tracepath both unavailable"`;
        const res = await ssh.exec(cmd, { timeoutMs: 60_000, maxBytes: 256 * 1024 });
        const hops = res.stdout
          .split("\n")
          .filter((l) => /^\s*\d+\s/.test(l))
          .map((l) => l.trim());
        return structured(res.stdout, {
          host,
          hops,
          hopCount: hops.length,
        });
      } catch (e) {
        return fail(e, { tool: "net_traceroute" });
      }
    },
  );
}
