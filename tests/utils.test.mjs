// Unit tests for src/utils.ts. Pure-functional, no SSH server required.
// Run with: node --test tests/utils.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  shArg,
  parseOctalMode,
  modeToOctalString,
  modeToType,
  redact,
  fmtExec,
} from "../dist/utils.js";

// ─── shArg ────────────────────────────────────────────────────────────────────

test("shArg quotes a simple string", () => {
  assert.equal(shArg("/tmp/foo"), "'/tmp/foo'");
});

test("shArg escapes single quotes via the '\\'' trick", () => {
  assert.equal(shArg("a'b"), "'a'\\''b'");
});

test("shArg neutralizes $(...) command substitution", () => {
  assert.equal(shArg("$(rm -rf /)"), "'$(rm -rf /)'");
});

test("shArg neutralizes backticks", () => {
  assert.equal(shArg("`pwd`"), "'`pwd`'");
});

test("shArg passes through double quotes", () => {
  assert.equal(shArg('he"llo'), `'he"llo'`);
});

test("shArg handles empty string", () => {
  assert.equal(shArg(""), "''");
});

test("shArg rejects null bytes", () => {
  assert.throws(() => shArg("a\0b"), /null byte/i);
});

test("shArg with multiple single quotes", () => {
  assert.equal(shArg("''"), "''\\'''\\'''");
});

// ─── parseOctalMode ───────────────────────────────────────────────────────────

test("parseOctalMode 755", () => {
  assert.equal(parseOctalMode("755"), 0o755);
});

test("parseOctalMode 0644 (4-digit form)", () => {
  assert.equal(parseOctalMode("0644"), 0o644);
});

test("parseOctalMode rejects non-octal", () => {
  assert.equal(parseOctalMode("xyz"), undefined);
  assert.equal(parseOctalMode("888"), undefined);
  assert.equal(parseOctalMode("75"), undefined); // too short
  assert.equal(parseOctalMode("12345"), undefined); // too long
});

test("parseOctalMode handles undefined input", () => {
  assert.equal(parseOctalMode(undefined), undefined);
  assert.equal(parseOctalMode(""), undefined);
});

// ─── modeToOctalString ────────────────────────────────────────────────────────

test("modeToOctalString masks file-type bits", () => {
  // 0o100755 = regular file with 755 perms
  assert.equal(modeToOctalString(0o100755), "755");
});

test("modeToOctalString pads short modes", () => {
  assert.equal(modeToOctalString(0o7), "007");
});

test("modeToOctalString handles full perm range", () => {
  assert.equal(modeToOctalString(0o777), "777");
  assert.equal(modeToOctalString(0o000), "000");
});

// ─── modeToType ───────────────────────────────────────────────────────────────

test("modeToType: regular file", () => {
  assert.equal(modeToType(0o100644), "file");
});

test("modeToType: directory", () => {
  assert.equal(modeToType(0o040755), "directory");
});

test("modeToType: symlink", () => {
  assert.equal(modeToType(0o120777), "symlink");
});

test("modeToType: other (block device, etc.)", () => {
  assert.equal(modeToType(0o060000), "other");
});

// ─── redact ───────────────────────────────────────────────────────────────────

test("redact replaces secret with [REDACTED]", () => {
  assert.equal(redact("password is hunter2", "hunter2"), "password is [REDACTED]");
});

test("redact replaces multiple occurrences", () => {
  assert.equal(redact("foo SECRET bar SECRET baz", "SECRET"), "foo [REDACTED] bar [REDACTED] baz");
});

test("redact with no secret returns input unchanged", () => {
  assert.equal(redact("hello world", undefined), "hello world");
  assert.equal(redact("hello world", null), "hello world");
  assert.equal(redact("hello world", ""), "hello world");
});

test("redact when secret not present", () => {
  assert.equal(redact("hello world", "xyz"), "hello world");
});

// ─── fmtExec ──────────────────────────────────────────────────────────────────

test("fmtExec successful command", () => {
  const out = fmtExec({ stdout: "hello\n", stderr: "", exitCode: 0, success: true });
  assert.equal(out, "hello");
});

test("fmtExec with stderr", () => {
  const out = fmtExec({ stdout: "", stderr: "warning\n", exitCode: 0, success: true });
  assert.match(out, /\[stderr\]/);
  assert.match(out, /warning/);
});

test("fmtExec failed command shows exit code", () => {
  const out = fmtExec({ stdout: "", stderr: "boom", exitCode: 2, success: false });
  assert.match(out, /\[exit code: 2\]/);
});

test("fmtExec timed out", () => {
  const out = fmtExec({
    stdout: "partial",
    stderr: "",
    exitCode: 124,
    success: false,
    timedOut: true,
  });
  assert.match(out, /\[killed: command exceeded timeout\]/);
});

test("fmtExec truncated", () => {
  const out = fmtExec({
    stdout: "lots",
    stderr: "",
    exitCode: 0,
    success: true,
    truncated: true,
  });
  assert.match(out, /\[output truncated by server cap\]/);
});

test("fmtExec empty result", () => {
  const out = fmtExec({ stdout: "", stderr: "", exitCode: 0, success: true });
  assert.equal(out, "(no output)");
});
