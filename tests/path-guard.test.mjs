// Unit tests for src/path-guard.ts.
// Important: this module reads env vars at import time, so we set them BEFORE
// importing. Each test uses different scope by spawning sub-tests with fresh
// imports via dynamic import + cache busting.
//
// Strategy: we test the canonicalization + isUnder logic via the public
// assertRemotePath/assertLocalPath functions, with the env vars set at the
// top of this file before any imports.

import { test } from "node:test";
import assert from "node:assert/strict";

process.env.MCP_ALLOWED_REMOTE_ROOTS = "/var/www,/srv,/tmp";
process.env.MCP_ALLOWED_LOCAL_ROOTS = "/home/user/projects,/tmp";

const { assertRemotePath, assertLocalPath, remoteRoots, localRoots, isPathGuardActive } =
  await import("../dist/path-guard.js");

// ─── isPathGuardActive ────────────────────────────────────────────────────────

test("path guard reports active when env vars set", () => {
  assert.equal(isPathGuardActive(), true);
});

test("remoteRoots returns parsed list", () => {
  const roots = remoteRoots();
  assert.deepEqual(roots, ["/var/www", "/srv", "/tmp"]);
});

test("localRoots returns parsed list", () => {
  const roots = localRoots();
  assert.equal(roots.length, 2);
});

// ─── assertRemotePath ─────────────────────────────────────────────────────────

test("assertRemotePath accepts a path inside an allowed root", () => {
  assert.equal(assertRemotePath("/var/www/index.html", "path"), "/var/www/index.html");
});

test("assertRemotePath accepts the root itself", () => {
  assert.equal(assertRemotePath("/var/www", "path"), "/var/www");
});

test("assertRemotePath accepts deep nesting", () => {
  assert.equal(
    assertRemotePath("/var/www/site/foo/bar/baz.txt", "path"),
    "/var/www/site/foo/bar/baz.txt",
  );
});

test("assertRemotePath rejects sibling paths", () => {
  assert.throws(() => assertRemotePath("/etc/shadow", "path"), /outside the allowed remote roots/);
});

test("assertRemotePath rejects parent of allowed root", () => {
  assert.throws(() => assertRemotePath("/var", "path"), /outside the allowed remote roots/);
});

test("assertRemotePath canonicalizes .. traversal", () => {
  // /var/www/../../etc/passwd → /etc/passwd
  assert.throws(
    () => assertRemotePath("/var/www/../../etc/passwd", "path"),
    /outside the allowed remote roots/,
  );
});

test("assertRemotePath canonicalizes redundant slashes", () => {
  assert.equal(assertRemotePath("/var//www///foo", "path"), "/var/www/foo");
});

test("assertRemotePath canonicalizes . segments", () => {
  assert.equal(assertRemotePath("/var/www/./foo/./bar", "path"), "/var/www/foo/bar");
});

test("assertRemotePath rejects similar-prefix attack (/var/wwwx)", () => {
  assert.throws(
    () => assertRemotePath("/var/wwwxxx", "path"),
    /outside the allowed remote roots/,
  );
});

test("assertRemotePath includes the label and roots in error message", () => {
  try {
    assertRemotePath("/etc/passwd", "src");
    assert.fail("should have thrown");
  } catch (e) {
    assert.match(e.message, /src/);
    assert.match(e.message, /\/etc\/passwd/);
    assert.match(e.message, /\/var\/www/);
  }
});

test("assertRemotePath rejects empty string", () => {
  assert.throws(() => assertRemotePath("", "path"), /required/);
});

// ─── assertLocalPath ──────────────────────────────────────────────────────────

test("assertLocalPath accepts inside allowed root", () => {
  // path.resolve will absolutify and normalize; pass an absolute one.
  // (On Windows path.resolve returns drive-letter paths, but our test fixture
  // uses POSIX-style roots which won't match on Windows. Skip if not POSIX.)
  if (process.platform !== "win32") {
    assert.equal(
      assertLocalPath("/home/user/projects/myapp", "localPath"),
      "/home/user/projects/myapp",
    );
  }
});

test("assertLocalPath rejects outside allowed root", () => {
  if (process.platform !== "win32") {
    assert.throws(
      () => assertLocalPath("/etc/passwd", "localPath"),
      /outside the allowed local roots/,
    );
  }
});
