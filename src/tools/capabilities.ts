import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SSHClientManager } from "../ssh-client.js";
import { fail, structured } from "../utils.js";

interface Capabilities {
  os: { family: string; pretty: string; kernel: string };
  init: { systemd: boolean };
  packageManagers: string[];
  containerRuntimes: string[];
  tools: Record<string, boolean>;
  privilege: { userId: number; isRoot: boolean; nopasswdSudo: boolean };
  disk: string;
  hostname: string;
}

const PROBED_TOOLS = [
  "git",
  "curl",
  "wget",
  "jq",
  "python3",
  "node",
  "make",
  "rsync",
  "tar",
  "unzip",
];

const PROBED_PKG_MGRS = ["apt-get", "dnf", "yum", "apk", "pacman", "zypper"];
const PROBED_RUNTIMES = ["docker", "podman", "containerd"];

/**
 * Build a single shell script that probes everything in one round-trip.
 * Output is a key=value-per-line block for trivial parsing.
 */
function buildProbeScript(): string {
  const probes: string[] = [];

  probes.push(`echo "OS_RELEASE_BEGIN"`);
  probes.push(`cat /etc/os-release 2>/dev/null | head -10`);
  probes.push(`echo "OS_RELEASE_END"`);

  probes.push(`echo "KERNEL=$(uname -srm 2>/dev/null)"`);
  probes.push(`echo "HOSTNAME=$(hostname 2>/dev/null)"`);
  probes.push(`echo "USER_ID=$(id -u 2>/dev/null)"`);
  probes.push(`echo "SYSTEMD=$([ -d /run/systemd/system ] && echo 1 || echo 0)"`);

  for (const t of [...PROBED_TOOLS, ...PROBED_PKG_MGRS, ...PROBED_RUNTIMES]) {
    probes.push(`echo "HAS_${t.replace(/[^A-Z0-9]/gi, "_").toUpperCase()}=$(command -v ${t} >/dev/null 2>&1 && echo 1 || echo 0)"`);
  }

  // sudo -n true is fast: succeeds if NOPASSWD or already-cached, fails otherwise.
  probes.push(`echo "NOPASSWD_SUDO=$(sudo -n true 2>/dev/null && echo 1 || echo 0)"`);

  probes.push(`echo "DISK_BEGIN"`);
  probes.push(`df -h / 2>/dev/null | tail -n +1`);
  probes.push(`echo "DISK_END"`);

  return probes.join(" && ");
}

function parseProbeOutput(out: string): Capabilities {
  const lines = out.split(/\r?\n/);
  const kv: Record<string, string> = {};
  let inOsBlock = false;
  let inDiskBlock = false;
  let osLines: string[] = [];
  let diskLines: string[] = [];

  for (const line of lines) {
    if (line === "OS_RELEASE_BEGIN") { inOsBlock = true; continue; }
    if (line === "OS_RELEASE_END") { inOsBlock = false; continue; }
    if (line === "DISK_BEGIN") { inDiskBlock = true; continue; }
    if (line === "DISK_END") { inDiskBlock = false; continue; }
    if (inOsBlock) { osLines.push(line); continue; }
    if (inDiskBlock) { diskLines.push(line); continue; }
    const eq = line.indexOf("=");
    if (eq > 0) kv[line.slice(0, eq)] = line.slice(eq + 1);
  }

  const osRelease: Record<string, string> = {};
  for (const line of osLines) {
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq);
    let v = line.slice(eq + 1);
    if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
    osRelease[k] = v;
  }

  const has = (tool: string): boolean =>
    kv[`HAS_${tool.replace(/[^A-Z0-9]/gi, "_").toUpperCase()}`] === "1";

  return {
    os: {
      family: osRelease.ID ?? "linux",
      pretty: osRelease.PRETTY_NAME ?? osRelease.NAME ?? "unknown",
      kernel: kv.KERNEL ?? "unknown",
    },
    init: { systemd: kv.SYSTEMD === "1" },
    packageManagers: PROBED_PKG_MGRS.filter((m) => has(m)),
    containerRuntimes: PROBED_RUNTIMES.filter((r) => has(r)),
    tools: Object.fromEntries(PROBED_TOOLS.map((t) => [t, has(t)])),
    privilege: {
      userId: parseInt(kv.USER_ID ?? "-1", 10),
      isRoot: kv.USER_ID === "0",
      nopasswdSudo: kv.NOPASSWD_SUDO === "1",
    },
    disk: diskLines.join("\n"),
    hostname: kv.HOSTNAME ?? "unknown",
  };
}

export function registerCapabilitiesTools(server: McpServer, ssh: SSHClientManager): void {
  const capabilitiesSchema = z.object({
    os: z.object({ family: z.string(), pretty: z.string(), kernel: z.string() }),
    init: z.object({ systemd: z.boolean() }),
    packageManagers: z.array(z.string()),
    containerRuntimes: z.array(z.string()),
    tools: z.record(z.string(), z.boolean()),
    privilege: z.object({
      userId: z.number(),
      isRoot: z.boolean(),
      nopasswdSudo: z.boolean(),
    }),
    disk: z.string(),
    hostname: z.string(),
  });

  server.registerTool(
    "mcp_capabilities",
    {
      title: "Probe Remote Host Capabilities",
      description:
        "Detect what's available on the connected host: OS, init system, package managers, " +
        "container runtimes, common CLI tools, sudo privileges, and disk free. Run this once " +
        "after ssh_connect to plan workflows without trial-and-error.\n\n" +
        "Example response shape:\n" +
        '  { "os": {"family":"ubuntu","pretty":"Ubuntu 22.04 LTS","kernel":"Linux 5.15"},\n' +
        '    "init": {"systemd": true}, "packageManagers": ["apt-get"],\n' +
        '    "containerRuntimes": ["docker"], "tools": {"git": true, "jq": false, ...},\n' +
        '    "privilege": {"userId": 1000, "isRoot": false, "nopasswdSudo": true}, ... }',
      inputSchema: z.object({}),
      outputSchema: capabilitiesSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const result = await ssh.exec(buildProbeScript(), {
          timeoutMs: 15_000,
          maxBytes: 16 * 1024,
        });
        const caps = parseProbeOutput(result.stdout);
        const summary = [
          `OS: ${caps.os.pretty}`,
          `Kernel: ${caps.os.kernel}`,
          `Hostname: ${caps.hostname}`,
          `Init: ${caps.init.systemd ? "systemd" : "non-systemd"}`,
          `Package managers: ${caps.packageManagers.join(", ") || "none"}`,
          `Container runtimes: ${caps.containerRuntimes.join(", ") || "none"}`,
          `Tools: ${Object.entries(caps.tools).filter(([, v]) => v).map(([k]) => k).join(", ") || "none of the probed set"}`,
          `Privilege: ${caps.privilege.isRoot ? "root" : `uid=${caps.privilege.userId}`}${caps.privilege.nopasswdSudo ? ", NOPASSWD sudo" : ""}`,
          ``,
          `Disk:`,
          caps.disk,
        ].join("\n");
        return structured(summary, caps as unknown as Record<string, unknown>);
      } catch (e) {
        return fail(e, { tool: "mcp_capabilities" });
      }
    },
  );
}
