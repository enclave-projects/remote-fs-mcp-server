// Docker tools (F-1).
//
// Wraps `docker` and `docker compose` (or legacy `docker-compose`).
// All commands run via ssh.exec with bounded output + timeout.
//
// Read-only members: docker_ps, docker_logs, docker_inspect,
//                    docker_compose_logs, docker_stats.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SSHClientManager } from "../ssh-client.js";
import { fail, structured, shArg, fmtExec } from "../utils.js";
import { assertRemotePath } from "../path-guard.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const CONTAINER_REF = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.\-/:]*$/, "Invalid container name/id");

const SERVICE_NAME = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.\-]*$/, "Invalid service name");

/**
 * Detect whether to use `docker compose` (plugin) or `docker-compose` (legacy).
 * Cheap probe; cached per-process.
 */
let composeCmd: "docker compose" | "docker-compose" | null = null;
async function detectCompose(ssh: SSHClientManager): Promise<string> {
  if (composeCmd) return composeCmd;
  const r1 = await ssh.exec("docker compose version 2>/dev/null", { timeoutMs: 5_000 });
  if (r1.success) {
    composeCmd = "docker compose";
    return composeCmd;
  }
  const r2 = await ssh.exec("docker-compose version 2>/dev/null", { timeoutMs: 5_000 });
  if (r2.success) {
    composeCmd = "docker-compose";
    return composeCmd;
  }
  // Default to plugin form; let the actual command surface the error.
  return "docker compose";
}

// ─── Registration ────────────────────────────────────────────────────────────

export function registerDockerTools(server: McpServer, ssh: SSHClientManager): void {
  // ─── docker_ps ─────────────────────────────────────────────────────────────

  const psContainerSchema = z.object({
    id: z.string(),
    name: z.string(),
    image: z.string(),
    status: z.string(),
    state: z.string(),
    ports: z.string(),
    created: z.string().optional(),
  });

  server.registerTool(
    "docker_ps",
    {
      title: "List Docker Containers",
      description:
        "List Docker containers as structured JSON. By default returns running containers; " +
        "set all=true to include stopped.\n\n" +
        "Examples:\n" +
        "• Running:    {}\n" +
        "• All:        { all: true }\n" +
        "• Filter:     { filter: 'name=nginx' }",
      inputSchema: z.object({
        all: z.boolean().default(false).describe("Include stopped containers"),
        filter: z.string().optional().describe("Docker filter expression, e.g. 'name=foo'"),
      }),
      outputSchema: z.object({
        containers: z.array(psContainerSchema),
        count: z.number(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ all, filter }) => {
      try {
        const args = ["ps", "--format", "json"];
        if (all) args.push("-a");
        if (filter) args.push("--filter", shArg(filter));
        const cmd = `docker ${args.join(" ")}`;
        const res = await ssh.exec(cmd, { timeoutMs: 15_000, maxBytes: 1 * 1024 * 1024 });
        if (!res.success) {
          return fail(new Error(`docker ps failed: ${fmtExec(res)}`), { tool: "docker_ps" });
        }
        // Modern docker emits one JSON object per line; older emits a JSON array.
        const containers: Array<{
          id: string;
          name: string;
          image: string;
          status: string;
          state: string;
          ports: string;
          created?: string;
        }> = [];
        const trimmed = res.stdout.trim();
        if (trimmed.startsWith("[")) {
          const arr = JSON.parse(trimmed) as Array<Record<string, string>>;
          for (const o of arr) containers.push(normalizePs(o));
        } else if (trimmed) {
          for (const line of trimmed.split("\n")) {
            if (!line.trim()) continue;
            try {
              containers.push(normalizePs(JSON.parse(line) as Record<string, string>));
            } catch {
              /* skip malformed line */
            }
          }
        }
        const text =
          containers.length === 0
            ? "(no containers)"
            : containers
                .map((c) => `${c.name.padEnd(30)} ${c.state.padEnd(10)} ${c.image} ${c.ports}`)
                .join("\n");
        return structured(text, { containers, count: containers.length });
      } catch (e) {
        return fail(e, { tool: "docker_ps" });
      }
    },
  );

  // ─── docker_logs ───────────────────────────────────────────────────────────

  server.registerTool(
    "docker_logs",
    {
      title: "Docker Container Logs",
      description:
        "Tail logs for a container.\n\n" +
        "Examples:\n" +
        "• { container: 'nginx', lines: 100 }\n" +
        "• { container: 'app', lines: 200, since: '5m' }",
      inputSchema: z.object({
        container: CONTAINER_REF.describe("Container name or ID"),
        lines: z.number().int().min(1).max(10_000).default(100).describe("Lines to tail"),
        since: z
          .string()
          .regex(/^(\d+[smhd]|[0-9TZ:.-]+)$/)
          .optional()
          .describe("Relative duration (5m, 1h) or absolute timestamp"),
        timestamps: z.boolean().default(false).describe("Prepend Docker timestamps"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ container, lines, since, timestamps }) => {
      try {
        const args = ["logs", "--tail", String(lines)];
        if (since) args.push("--since", shArg(since));
        if (timestamps) args.push("-t");
        args.push(shArg(container));
        const cmd = `docker ${args.join(" ")} 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 15_000, maxBytes: 2 * 1024 * 1024 });
        if (!res.success && !res.stdout) {
          return fail(new Error(`docker logs failed: ${fmtExec(res)}`), { tool: "docker_logs" });
        }
        return structured(res.stdout || "(no logs)", {
          container,
          lines: res.stdout.split("\n").filter(Boolean).length,
          truncated: res.truncated ?? false,
        });
      } catch (e) {
        return fail(e, { tool: "docker_logs" });
      }
    },
  );

  // ─── docker_inspect ────────────────────────────────────────────────────────

  server.registerTool(
    "docker_inspect",
    {
      title: "Inspect Docker Container",
      description:
        "Return Docker's full JSON inspect output for a container or image. " +
        "Use format='summary' to get just the most useful fields (state, image, mounts, ports, env).",
      inputSchema: z.object({
        target: CONTAINER_REF.describe("Container or image name/id"),
        format: z.enum(["summary", "full"]).default("summary"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ target, format }) => {
      try {
        const cmd = `docker inspect ${shArg(target)}`;
        const res = await ssh.exec(cmd, { timeoutMs: 15_000, maxBytes: 2 * 1024 * 1024 });
        if (!res.success) {
          return fail(new Error(`docker inspect failed: ${fmtExec(res)}`), {
            tool: "docker_inspect",
          });
        }
        const arr = JSON.parse(res.stdout) as Array<Record<string, unknown>>;
        if (arr.length === 0) {
          return fail(new Error(`Not found: ${target}`), { tool: "docker_inspect" });
        }
        const obj = arr[0];
        if (format === "full") {
          return structured(JSON.stringify(obj, null, 2), obj);
        }
        const summary = summarizeInspect(obj);
        return structured(
          Object.entries(summary)
            .map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`)
            .join("\n"),
          summary,
        );
      } catch (e) {
        return fail(e, { tool: "docker_inspect" });
      }
    },
  );

  // ─── docker_exec ───────────────────────────────────────────────────────────

  server.registerTool(
    "docker_exec",
    {
      title: "Exec in Docker Container",
      description:
        "Run a command inside a running container. Bounded output + timeout (same as exec_run).\n\n" +
        "Examples:\n" +
        "• { container: 'nginx', command: 'nginx -t' }\n" +
        "• { container: 'app', command: 'ls /app', user: 'root' }",
      inputSchema: z.object({
        container: CONTAINER_REF,
        command: z.string().min(1).describe("Command to run inside the container"),
        user: z.string().regex(/^[a-zA-Z0-9_.-]+(:[a-zA-Z0-9_.-]+)?$/).optional(),
        workdir: z.string().regex(/^\/[A-Za-z0-9_./-]*$/).optional(),
        timeout: z.number().int().min(1).max(600).default(60),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ container, command, user, workdir, timeout }) => {
      try {
        const args = ["exec"];
        if (user) args.push("-u", shArg(user));
        if (workdir) args.push("-w", shArg(workdir));
        args.push(shArg(container));
        // Run via /bin/sh -lc so quoting/pipes work.
        const inner = `/bin/sh -lc ${shArg(command)}`;
        const cmd = `docker ${args.join(" ")} ${inner}`;
        const res = await ssh.exec(cmd, {
          timeoutMs: timeout * 1000,
          maxBytes: 2 * 1024 * 1024,
        });
        return structured(fmtExec(res), {
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          success: res.success,
          timedOut: res.timedOut ?? false,
          truncated: res.truncated ?? false,
        });
      } catch (e) {
        return fail(e, { tool: "docker_exec" });
      }
    },
  );

  // ─── docker_stats ──────────────────────────────────────────────────────────

  server.registerTool(
    "docker_stats",
    {
      title: "Docker Container Resource Stats",
      description: "Single-shot resource stats (CPU%, mem, net) for all running containers.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const cmd = `docker stats --no-stream --format json`;
        const res = await ssh.exec(cmd, { timeoutMs: 10_000, maxBytes: 512 * 1024 });
        if (!res.success) {
          return fail(new Error(`docker stats failed: ${fmtExec(res)}`), { tool: "docker_stats" });
        }
        const rows: Array<Record<string, string>> = [];
        for (const line of res.stdout.trim().split("\n")) {
          if (!line) continue;
          try {
            rows.push(JSON.parse(line) as Record<string, string>);
          } catch {
            /* skip */
          }
        }
        const text =
          rows.length === 0
            ? "(no running containers)"
            : rows
                .map(
                  (r) =>
                    `${(r.Name ?? "").padEnd(30)} cpu=${(r.CPUPerc ?? "").padEnd(7)} mem=${(r.MemUsage ?? "").padEnd(22)} net=${r.NetIO ?? ""}`,
                )
                .join("\n");
        return structured(text, { stats: rows, count: rows.length });
      } catch (e) {
        return fail(e, { tool: "docker_stats" });
      }
    },
  );

  // ─── docker_compose_up ─────────────────────────────────────────────────────

  server.registerTool(
    "docker_compose_up",
    {
      title: "docker compose up -d",
      description:
        "Start a docker-compose project in the background. Set pull=true to refresh images first. " +
        "Set build=true to rebuild local-built images.",
      inputSchema: z.object({
        composeDir: z.string().describe("Absolute remote directory containing docker-compose.yml"),
        services: z
          .array(SERVICE_NAME)
          .optional()
          .describe("Specific services to start (omit for all)"),
        pull: z.boolean().default(false),
        build: z.boolean().default(false),
        timeout: z.number().int().min(10).max(1800).default(300),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ composeDir, services, pull, build, timeout }) => {
      try {
        const safeDir = assertRemotePath(composeDir, "composeDir");
        const cc = await detectCompose(ssh);
        const flags: string[] = ["up", "-d"];
        if (build) flags.push("--build");
        if (pull) flags.push("--pull", "always");
        if (services && services.length > 0) flags.push(...services.map(shArg));
        const cmd = `cd ${shArg(safeDir)} && ${cc} ${flags.join(" ")} 2>&1`;
        const res = await ssh.exec(cmd, {
          timeoutMs: timeout * 1000,
          maxBytes: 4 * 1024 * 1024,
        });
        return structured(fmtExec(res), {
          composeDir: safeDir,
          composeCmd: cc,
          success: res.success,
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          timedOut: res.timedOut ?? false,
        });
      } catch (e) {
        return fail(e, { tool: "docker_compose_up" });
      }
    },
  );

  // ─── docker_compose_down ───────────────────────────────────────────────────

  server.registerTool(
    "docker_compose_down",
    {
      title: "docker compose down",
      description:
        "Stop and remove a docker-compose project. Set removeVolumes=true to delete declared " +
        "volumes (DESTRUCTIVE). Set removeImages='all'|'local' to remove images.",
      inputSchema: z.object({
        composeDir: z.string().describe("Absolute remote directory"),
        removeVolumes: z.boolean().default(false),
        removeImages: z.enum(["all", "local"]).optional(),
        timeout: z.number().int().min(10).max(600).default(120),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ composeDir, removeVolumes, removeImages, timeout }) => {
      try {
        const safeDir = assertRemotePath(composeDir, "composeDir");
        const cc = await detectCompose(ssh);
        const flags: string[] = ["down"];
        if (removeVolumes) flags.push("-v");
        if (removeImages) flags.push("--rmi", removeImages);
        const cmd = `cd ${shArg(safeDir)} && ${cc} ${flags.join(" ")} 2>&1`;
        const res = await ssh.exec(cmd, {
          timeoutMs: timeout * 1000,
          maxBytes: 2 * 1024 * 1024,
        });
        return structured(fmtExec(res), {
          composeDir: safeDir,
          success: res.success,
          stdout: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
        });
      } catch (e) {
        return fail(e, { tool: "docker_compose_down" });
      }
    },
  );

  // ─── docker_compose_logs ───────────────────────────────────────────────────

  server.registerTool(
    "docker_compose_logs",
    {
      title: "docker compose logs",
      description: "Tail aggregated logs for a docker-compose project (or a single service).",
      inputSchema: z.object({
        composeDir: z.string(),
        service: SERVICE_NAME.optional().describe("Limit to a single service"),
        lines: z.number().int().min(1).max(10_000).default(200),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ composeDir, service, lines }) => {
      try {
        const safeDir = assertRemotePath(composeDir, "composeDir");
        const cc = await detectCompose(ssh);
        const tailFlag = `--tail ${lines}`;
        const svcArg = service ? ` ${shArg(service)}` : "";
        const cmd = `cd ${shArg(safeDir)} && ${cc} logs --no-color ${tailFlag}${svcArg} 2>&1`;
        const res = await ssh.exec(cmd, { timeoutMs: 30_000, maxBytes: 4 * 1024 * 1024 });
        return structured(res.stdout || "(no logs)", {
          composeDir: safeDir,
          service,
          truncated: res.truncated ?? false,
        });
      } catch (e) {
        return fail(e, { tool: "docker_compose_logs" });
      }
    },
  );
}

// ─── Helpers ────────────────────────────────────────────────────────────────

function normalizePs(o: Record<string, string>): {
  id: string;
  name: string;
  image: string;
  status: string;
  state: string;
  ports: string;
  created?: string;
} {
  // Modern docker (--format json) emits Names, ID, Image, Status, State, Ports, CreatedAt.
  // Older outputs use slightly different keys. Be defensive.
  return {
    id: (o.ID ?? o.Id ?? "") as string,
    name: (o.Names ?? o.Name ?? "") as string,
    image: (o.Image ?? "") as string,
    status: (o.Status ?? "") as string,
    state: (o.State ?? "") as string,
    ports: (o.Ports ?? "") as string,
    created: (o.CreatedAt ?? o.Created ?? "") as string,
  };
}

function summarizeInspect(o: Record<string, unknown>): Record<string, unknown> {
  // Keep only the most useful fields. Trim large nested arrays.
  const state = (o.State ?? {}) as Record<string, unknown>;
  const config = (o.Config ?? {}) as Record<string, unknown>;
  const hostConfig = (o.HostConfig ?? {}) as Record<string, unknown>;
  const networkSettings = (o.NetworkSettings ?? {}) as Record<string, unknown>;
  return {
    id: o.Id,
    name: o.Name,
    image: config.Image,
    state: {
      status: state.Status,
      running: state.Running,
      startedAt: state.StartedAt,
      exitCode: state.ExitCode,
    },
    ports: networkSettings.Ports,
    mounts: o.Mounts,
    env: config.Env,
    cmd: config.Cmd,
    restartPolicy: hostConfig.RestartPolicy,
    networkMode: hostConfig.NetworkMode,
  };
}
