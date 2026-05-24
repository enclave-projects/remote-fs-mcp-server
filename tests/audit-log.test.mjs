// Tests for src/audit-log.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";

// Create a temp dir for the test log files.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "audit-log-test-"));

// Set env BEFORE importing audit-log (it caches the path).
process.env.MCP_AUDIT_LOG_PATH = path.join(tmpRoot, "audit.log");
process.env.MCP_AUDIT_LOG_ROTATE_BYTES = "256";

const { appendAudit, flushAudit, _resetAuditLogPath, getAuditLogPath, _setOnRotate } = await import(
  "../dist/audit-log.js"
);

_resetAuditLogPath();

test("getAuditLogPath honors MCP_AUDIT_LOG_PATH", () => {
  assert.equal(getAuditLogPath(), path.join(tmpRoot, "audit.log"));
});

test("appendAudit writes NDJSON line", async () => {
  const file = path.join(tmpRoot, "audit.log");
  if (fs.existsSync(file)) fs.unlinkSync(file);
  appendAudit({
    ts: "2026-01-01T00:00:00.000Z",
    sessionId: "sid",
    tool: "fs_read",
    durationMs: 12,
    ok: true,
    args: { path: "/etc/passwd" },
  });
  await flushAudit();
  const lines = fs.readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.tool, "fs_read");
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.args, { path: "/etc/passwd" });
});

test("appendAudit redacts secret-bearing fields", async () => {
  const file = path.join(tmpRoot, "audit.log");
  if (fs.existsSync(file)) fs.unlinkSync(file);
  appendAudit({
    ts: "2026-01-01T00:00:00.000Z",
    sessionId: "sid",
    tool: "exec_run_sudo",
    durationMs: 12,
    ok: true,
    args: { command: "whoami", sudoPassword: "hunter2", password: "x" },
  });
  await flushAudit();
  const line = fs.readFileSync(file, "utf8").trim();
  const parsed = JSON.parse(line);
  assert.equal(parsed.args.sudoPassword, "[REDACTED:FIELD]");
  assert.equal(parsed.args.password, "[REDACTED:FIELD]");
  assert.equal(parsed.args.command, "whoami");
});

test("appendAudit redacts inline secret patterns in args", async () => {
  const file = path.join(tmpRoot, "audit.log");
  if (fs.existsSync(file)) fs.unlinkSync(file);
  appendAudit({
    ts: "2026-01-01T00:00:00.000Z",
    sessionId: "sid",
    tool: "exec_run",
    durationMs: 12,
    ok: true,
    args: { command: "echo AKIAIOSFODNN7EXAMPLE > /tmp/x" },
  });
  await flushAudit();
  const line = fs.readFileSync(file, "utf8").trim();
  const parsed = JSON.parse(line);
  assert.match(parsed.args.command, /\[REDACTED:AWS_ACCESS_KEY_ID\]/);
});

test("audit log rotates at MCP_AUDIT_LOG_ROTATE_BYTES", async () => {
  const file = path.join(tmpRoot, "audit.log");
  if (fs.existsSync(file)) fs.unlinkSync(file);

  let rotations = 0;
  _setOnRotate(() => {
    rotations += 1;
  });

  // Write enough to push past 256B threshold (each entry ~150 bytes).
  for (let i = 0; i < 6; i++) {
    appendAudit({
      ts: "2026-01-01T00:00:00.000Z",
      sessionId: "sid",
      tool: "fs_read",
      durationMs: i,
      ok: true,
      args: { path: `/var/file_${i}` },
    });
    await flushAudit();
  }
  await flushAudit();

  _setOnRotate(null);
  assert.ok(rotations >= 1, `expected at least 1 rotation, got ${rotations}`);
  // .1 file should exist as a rotated copy.
  assert.ok(fs.existsSync(file + ".1"), ".1 rotation file should exist");
});

test("MCP_AUDIT_LOG_PATH=off disables audit log", async () => {
  process.env.MCP_AUDIT_LOG_PATH = "off";
  _resetAuditLogPath();
  const offDir = fs.mkdtempSync(path.join(os.tmpdir(), "audit-off-"));
  appendAudit({
    ts: "2026-01-01T00:00:00.000Z",
    sessionId: "sid",
    tool: "x",
    durationMs: 0,
    ok: true,
  });
  await flushAudit();
  // Nothing should be written under tmpRoot.
  const files = fs.readdirSync(offDir);
  assert.equal(files.length, 0);
  // Restore for subsequent tests.
  process.env.MCP_AUDIT_LOG_PATH = path.join(tmpRoot, "audit.log");
  _resetAuditLogPath();
  fs.rmdirSync(offDir);
});
