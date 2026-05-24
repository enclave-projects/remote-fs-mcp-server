// Tests for src/error-enricher.ts

import { test } from "node:test";
import assert from "node:assert/strict";

const { enrichError } = await import("../dist/error-enricher.js");

test("enrichError appends hint for permission denied", () => {
  const out = enrichError("EACCES: permission denied, open '/etc/shadow'");
  assert.match(out, /Hint:/);
  assert.match(out, /sudo/i);
});

test("enrichError appends hint for ENOENT", () => {
  const out = enrichError("ENOENT: no such file or directory");
  assert.match(out, /Hint:/);
  assert.match(out, /fs_stat|fs_list/);
});

test("enrichError appends hint for connection closed", () => {
  const out = enrichError("Connection closed by peer");
  assert.match(out, /ssh_reconnect/);
});

test("enrichError appends hint for not connected", () => {
  const out = enrichError("Not connected. Call ssh_connect first.");
  assert.match(out, /ssh_connect/);
});

test("enrichError appends hint for command not found", () => {
  const out = enrichError("bash: jq: command not found");
  assert.match(out, /mcp_capabilities|exec_package/);
});

test("enrichError appends hint for directory not empty", () => {
  const out = enrichError("ENOTEMPTY: directory not empty");
  assert.match(out, /recursive:true/);
});

test("enrichError appends hint for sudo TTY error", () => {
  const out = enrichError("sudo: sorry, you must have a tty to run sudo");
  assert.match(out, /sudoPassword|TTY/i);
});

test("enrichError appends hint for path-guard error", () => {
  const out = enrichError("path '/etc/shadow' is outside the allowed remote roots: /var/www");
  assert.match(out, /MCP_ALLOWED_REMOTE_ROOTS/);
});

test("enrichError is idempotent", () => {
  const first = enrichError("permission denied");
  const second = enrichError(first);
  assert.equal(first, second);
});

test("enrichError leaves unmatched messages alone", () => {
  const msg = "some completely unrelated message about cheese";
  assert.equal(enrichError(msg), msg);
});

test("enrichError accepts Error objects", () => {
  const out = enrichError(new Error("permission denied"));
  assert.match(out, /Hint:/);
});

test("enrichError appends host-key mismatch hint", () => {
  const out = enrichError("Host key verification failed");
  assert.match(out, /known_hosts|hostFingerprint/);
});

test("enrichError appends timeout hint", () => {
  const out = enrichError("Operation timed out after 30 seconds");
  assert.match(out, /timeout|smaller chunks/);
});
