// Integration test harness — opt-in via env vars.
//
// Skipped entirely unless MCP_INTEGRATION_HOST is set. When set, runs a
// smoke battery against an actual sshd:
//   • connect / status / ping (via exec_run)
//   • SFTP upload + download round-trip in /tmp
//   • disconnect
//
// Required env:
//   MCP_INTEGRATION_HOST       host or IP
//   MCP_INTEGRATION_USER       SSH user
// One of (key auth):
//   MCP_INTEGRATION_KEY_PATH   path to private key
// or (password auth):
//   MCP_INTEGRATION_PASSWORD   password
// Optional:
//   MCP_INTEGRATION_PORT       (default 22)
//   MCP_INTEGRATION_FINGERPRINT  SHA256: pin

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

const HOST = process.env.MCP_INTEGRATION_HOST;

if (!HOST) {
  test("integration tests skipped (set MCP_INTEGRATION_HOST to enable)", () => {
    // Skipping is the success state for this harness.
    assert.ok(true);
  });
} else {
  const { SSHClientManager } = await import("../dist/ssh-client.js");

  const cfg = {
    host: HOST,
    port: parseInt(process.env.MCP_INTEGRATION_PORT ?? "22", 10),
    username: process.env.MCP_INTEGRATION_USER ?? "root",
    authMode: process.env.MCP_INTEGRATION_KEY_PATH
      ? "key_path"
      : process.env.MCP_INTEGRATION_PASSWORD
        ? "password"
        : "agent",
    privateKeyPath: process.env.MCP_INTEGRATION_KEY_PATH,
    password: process.env.MCP_INTEGRATION_PASSWORD,
    hostFingerprint: process.env.MCP_INTEGRATION_FINGERPRINT,
    strictHostKeyChecking: !!process.env.MCP_INTEGRATION_FINGERPRINT,
  };

  const ssh = new SSHClientManager();

  test("integration: connect", async () => {
    const msg = await ssh.connect(cfg);
    assert.match(msg, /Connected to/);
    assert.equal(ssh.isConnected(), true);
  });

  test("integration: exec echo", async () => {
    const r = await ssh.exec("echo hello-mcp", { timeoutMs: 5_000 });
    assert.equal(r.success, true);
    assert.match(r.stdout, /hello-mcp/);
  });

  test("integration: exec with output cap", async () => {
    const r = await ssh.exec("yes | head -c 1024", { timeoutMs: 5_000, maxBytes: 256 });
    assert.equal(r.truncated, true);
    assert.ok(r.stdout.length <= 256, `stdout too long: ${r.stdout.length}`);
  });

  test("integration: SFTP upload + read + delete", async () => {
    const sftp = await ssh.getSftp();
    const localTmp = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-int-"));
    const localFile = path.join(localTmp, "hello.txt");
    fs.writeFileSync(localFile, "hello sftp\n");
    const remoteFile = `/tmp/mcp-int-${Date.now()}.txt`;

    await new Promise((res, rej) =>
      sftp.fastPut(localFile, remoteFile, (e) => (e ? rej(e) : res(null))),
    );

    const readBack = await ssh.exec(`cat ${remoteFile}`, { timeoutMs: 5_000 });
    assert.equal(readBack.success, true);
    assert.match(readBack.stdout, /hello sftp/);

    await ssh.exec(`rm -f ${remoteFile}`, { timeoutMs: 5_000 });
    fs.rmSync(localTmp, { recursive: true, force: true });
  });

  test("integration: disconnect", async () => {
    await ssh.disconnect();
    assert.equal(ssh.isConnected(), false);
  });
}
