// Unit tests for src/host-key.ts.

import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";

const { keyFingerprint, findKnownHostKey } = await import("../dist/host-key.js");

// ─── keyFingerprint ───────────────────────────────────────────────────────────

test("keyFingerprint returns SHA256:<base64-no-padding>", () => {
  const buf = Buffer.from("hello world", "utf8");
  const fp = keyFingerprint(buf);
  assert.match(fp, /^SHA256:[A-Za-z0-9+/]+$/);
  assert.equal(fp.endsWith("="), false, "should strip padding");
});

test("keyFingerprint matches reference SHA256", () => {
  const buf = Buffer.from("test");
  // Independently compute reference
  const ref = "SHA256:" + crypto.createHash("sha256").update(buf).digest("base64").replace(/=+$/, "");
  assert.equal(keyFingerprint(buf), ref);
});

test("keyFingerprint different inputs differ", () => {
  const a = keyFingerprint(Buffer.from("a"));
  const b = keyFingerprint(Buffer.from("b"));
  assert.notEqual(a, b);
});

// ─── findKnownHostKey ─────────────────────────────────────────────────────────

test("findKnownHostKey: plain hostname match", () => {
  const keyB64 = "AAAAB3NzaC1yc2E=";
  const content = `example.com ssh-rsa ${keyB64}\n`;
  const found = findKnownHostKey(content, "example.com", 22);
  assert.ok(found, "should find the entry");
  assert.equal(found.toString("base64"), keyB64);
});

test("findKnownHostKey: comma-separated hostname list", () => {
  const keyB64 = "AAAAB3NzaC1yc2E=";
  const content = `host1.example.com,host2.example.com,1.2.3.4 ssh-rsa ${keyB64}\n`;
  assert.ok(findKnownHostKey(content, "host2.example.com", 22));
  assert.ok(findKnownHostKey(content, "1.2.3.4", 22));
  assert.equal(findKnownHostKey(content, "other.example.com", 22), null);
});

test("findKnownHostKey: ignores comments and blank lines", () => {
  const keyB64 = "AAAAB3NzaC1yc2E=";
  const content = `# this is a comment\n\n  \nexample.com ssh-rsa ${keyB64}\n# trailing\n`;
  assert.ok(findKnownHostKey(content, "example.com", 22));
});

test("findKnownHostKey: returns null when no match", () => {
  const content = "other.com ssh-rsa AAAAB3NzaC1yc2E=\n";
  assert.equal(findKnownHostKey(content, "example.com", 22), null);
});

test("findKnownHostKey: non-standard port matches [host]:port form", () => {
  const keyB64 = "AAAAB3NzaC1yc2E=";
  const content = `[example.com]:2222 ssh-rsa ${keyB64}\n`;
  assert.ok(findKnownHostKey(content, "example.com", 2222));
  assert.equal(findKnownHostKey(content, "example.com", 22), null);
});

test("findKnownHostKey: hashed-host (|1|salt|hash) match", () => {
  const keyB64 = "AAAAB3NzaC1yc2E=";
  const host = "example.com";
  const salt = crypto.randomBytes(20);
  const saltB64 = salt.toString("base64");
  const hashB64 = crypto.createHmac("sha1", salt).update(host).digest("base64");
  const content = `|1|${saltB64}|${hashB64} ssh-rsa ${keyB64}\n`;
  const found = findKnownHostKey(content, host, 22);
  assert.ok(found, "hashed-host entry should match");
  assert.equal(found.toString("base64"), keyB64);
});

test("findKnownHostKey: hashed-host with wrong host doesn't match", () => {
  const keyB64 = "AAAAB3NzaC1yc2E=";
  const salt = crypto.randomBytes(20);
  const saltB64 = salt.toString("base64");
  const hashB64 = crypto.createHmac("sha1", salt).update("real.example.com").digest("base64");
  const content = `|1|${saltB64}|${hashB64} ssh-rsa ${keyB64}\n`;
  assert.equal(findKnownHostKey(content, "evil.example.com", 22), null);
});

test("findKnownHostKey: malformed lines are skipped", () => {
  const keyB64 = "AAAAB3NzaC1yc2E=";
  const content = `garbage\nincomplete entry\nexample.com ssh-rsa ${keyB64}\n`;
  assert.ok(findKnownHostKey(content, "example.com", 22));
});
