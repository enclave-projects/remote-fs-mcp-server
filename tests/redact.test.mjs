// Tests for src/redact.ts

import { test } from "node:test";
import assert from "node:assert/strict";

const { redactSecrets, redactValue } = await import("../dist/redact.js");

test("redacts AWS access key", () => {
  const out = redactSecrets("key=AKIAIOSFODNN7EXAMPLE");
  assert.match(out, /\[REDACTED:AWS_ACCESS_KEY_ID\]/);
  assert.equal(out.includes("AKIAIOSFODNN7EXAMPLE"), false);
});

test("redacts GitHub PAT (ghp_, ghs_, gho_, ghu_)", () => {
  const out = redactSecrets("see ghp_abcdefghijklmnopqrstuvwxyz0123456789 in logs");
  assert.match(out, /\[REDACTED:GITHUB_TOKEN\]/);
  const out2 = redactSecrets("ghs_abcdefghijklmnopqrstuvwxyz0123456789 leaked");
  assert.match(out2, /\[REDACTED:GITHUB_TOKEN\]/);
});

test("redacts GitLab personal access token", () => {
  const out = redactSecrets("glpat-abcdefghijklmnopqrst");
  assert.match(out, /\[REDACTED:GITLAB_TOKEN\]/);
});

test("redacts JWT token", () => {
  const out = redactSecrets("Authorization: eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIi.signature");
  assert.match(out, /\[REDACTED:JWT\]/);
});

test("redacts RSA private key block", () => {
  const block = "-----BEGIN RSA PRIVATE KEY-----\nABCDEF\n-----END RSA PRIVATE KEY-----";
  const out = redactSecrets(`config: ${block}`);
  assert.match(out, /\[REDACTED:PRIVATE_KEY\]/);
});

test("redacts password=value style assignments", () => {
  assert.match(redactSecrets("password=hunter2"), /\[REDACTED:PASSWORD_ASSIGN\]/);
  assert.match(redactSecrets('password="my secret"'), /\[REDACTED:PASSWORD_ASSIGN\]/);
  assert.match(redactSecrets("token=abcdef123"), /\[REDACTED:PASSWORD_ASSIGN\]/);
});

test("redacts Bearer header values", () => {
  const out = redactSecrets("Authorization: Bearer abc123def456ghi789jkl000");
  assert.match(out, /\[REDACTED:BEARER\]/);
});

test("redacts user-supplied known secrets verbatim", () => {
  const out = redactSecrets("connecting with hunter2!", ["hunter2!"]);
  assert.match(out, /\[REDACTED:USER\]/);
  assert.equal(out.includes("hunter2!"), false);
});

test("redactSecrets is idempotent", () => {
  const first = redactSecrets("key=AKIAIOSFODNN7EXAMPLE");
  const second = redactSecrets(first);
  assert.equal(first, second);
});

test("redactSecrets leaves benign text untouched", () => {
  const msg = "fs_list completed in 12ms";
  assert.equal(redactSecrets(msg), msg);
});

test("redactValue redacts strings recursively in objects", () => {
  const input = {
    cmd: "curl -H Authorization: Bearer abc123def456ghi789jkl000 https://x",
    other: "fine",
  };
  const out = redactValue(input);
  assert.match(out.cmd, /\[REDACTED:BEARER\]/);
  assert.equal(out.other, "fine");
});

test("redactValue drops password/passphrase/token field names entirely", () => {
  const input = {
    user: "admin",
    password: "hunter2",
    sudoPassword: "anotherSecret",
    apiKey: "abc",
    nested: { passphrase: "x" },
  };
  const out = redactValue(input);
  assert.equal(out.user, "admin");
  assert.equal(out.password, "[REDACTED:FIELD]");
  assert.equal(out.sudoPassword, "[REDACTED:FIELD]");
  assert.equal(out.apiKey, "[REDACTED:FIELD]");
  assert.equal(out.nested.passphrase, "[REDACTED:FIELD]");
});

test("redactValue preserves arrays", () => {
  const out = redactValue(["a", "b", "AKIAIOSFODNN7EXAMPLE"]);
  assert.equal(out[0], "a");
  assert.equal(out[1], "b");
  assert.match(out[2], /\[REDACTED:AWS_ACCESS_KEY_ID\]/);
});

test("redactValue passes numbers/bools through untouched", () => {
  assert.equal(redactValue(42), 42);
  assert.equal(redactValue(true), true);
  assert.equal(redactValue(null), null);
});
