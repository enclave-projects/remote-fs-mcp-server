// Tests for src/format.ts

import { test } from "node:test";
import assert from "node:assert/strict";

const { formatDirEntries, formatStat } = await import("../dist/format.js");

const sampleEntries = [
  { name: "index.html", type: "file", size: 4096, mode: "644", uid: 1000, gid: 1000, mtime: "2024-01-15T10:23:45.000Z" },
  { name: "static", type: "directory", size: 4096, mode: "755", uid: 1000, gid: 1000, mtime: "2024-01-14T08:00:00.000Z" },
  { name: "config.lnk", type: "symlink", size: 12, mode: "777", uid: 1000, gid: 1000, mtime: "2024-01-15T09:00:00.000Z" },
];

test("formatDirEntries compact returns line-per-entry text", () => {
  const out = formatDirEntries(sampleEntries, "compact");
  const lines = out.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[0], /index\.html/);
  assert.match(lines[0], / f /);
  assert.match(lines[0], /4096/);
  assert.match(lines[1], / d /);
  assert.match(lines[2], / l /);
});

test("formatDirEntries compact handles empty array", () => {
  assert.equal(formatDirEntries([], "compact"), "(empty)");
});

test("formatDirEntries detailed returns pretty JSON", () => {
  const out = formatDirEntries(sampleEntries, "detailed");
  assert.match(out, /^\[\n/);
  // Pretty-printed contains 2-space indentation
  assert.match(out, /  "name":/);
  const parsed = JSON.parse(out);
  assert.equal(parsed.length, 3);
});

test("formatDirEntries json returns single-line minified JSON", () => {
  const out = formatDirEntries(sampleEntries, "json");
  assert.equal(out.includes("\n"), false);
  const parsed = JSON.parse(out);
  assert.equal(parsed.length, 3);
});

test("formatDirEntries compact is much smaller than detailed", () => {
  const compact = formatDirEntries(sampleEntries, "compact");
  const detailed = formatDirEntries(sampleEntries, "detailed");
  // Compact should be at least 2x smaller for typical entries
  assert.ok(compact.length * 2 < detailed.length, `compact=${compact.length} detailed=${detailed.length}`);
});

const sampleStat = {
  path: "/var/www/index.html",
  size: 4096,
  mode: "644",
  uid: 1000,
  gid: 1000,
  atime: "2024-01-15T10:00:00.000Z",
  mtime: "2024-01-15T10:23:45.000Z",
  type: "file",
  isDirectory: false,
  isFile: true,
  isSymlink: false,
};

test("formatStat compact returns single line with key=value pairs", () => {
  const out = formatStat(sampleStat, "compact");
  assert.equal(out.includes("\n"), false);
  assert.match(out, /size=4096/);
  assert.match(out, /mode=644/);
  assert.match(out, /type=file/);
  assert.match(out, /\/var\/www\/index\.html/);
});

test("formatStat detailed returns pretty JSON", () => {
  const out = formatStat(sampleStat, "detailed");
  assert.match(out, /^\{\n/);
  assert.deepEqual(JSON.parse(out), sampleStat);
});

test("formatStat json returns single-line minified", () => {
  const out = formatStat(sampleStat, "json");
  assert.equal(out.includes("\n"), false);
  assert.deepEqual(JSON.parse(out), sampleStat);
});
