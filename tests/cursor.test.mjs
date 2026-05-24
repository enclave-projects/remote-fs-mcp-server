// Tests for src/cursor.ts

import { test } from "node:test";
import assert from "node:assert/strict";

const { encodeCursor, decodeCursor } = await import("../dist/cursor.js");

test("encodeCursor returns a non-empty base64url string", () => {
  const c = encodeCursor({ offset: 100 });
  assert.ok(c.length > 0);
  // base64url uses [A-Za-z0-9_-]
  assert.match(c, /^[A-Za-z0-9_-]+$/);
});

test("decodeCursor reverses encodeCursor", () => {
  const c = encodeCursor({ offset: 42 });
  assert.deepEqual(decodeCursor(c), { offset: 42 });
});

test("decodeCursor handles offset 0", () => {
  const c = encodeCursor({ offset: 0 });
  assert.deepEqual(decodeCursor(c), { offset: 0 });
});

test("decodeCursor returns null for undefined / empty", () => {
  assert.equal(decodeCursor(undefined), null);
  assert.equal(decodeCursor(null), null);
  assert.equal(decodeCursor(""), null);
});

test("decodeCursor returns null for malformed base64", () => {
  assert.equal(decodeCursor("!!!not-base64!!!"), null);
});

test("decodeCursor returns null for valid base64 of non-JSON", () => {
  const garbage = Buffer.from("hello world", "utf8").toString("base64url");
  assert.equal(decodeCursor(garbage), null);
});

test("decodeCursor returns null for JSON with wrong shape", () => {
  const wrong = Buffer.from(JSON.stringify({ foo: "bar" }), "utf8").toString("base64url");
  assert.equal(decodeCursor(wrong), null);
});

test("decodeCursor rejects negative offsets", () => {
  const neg = Buffer.from(JSON.stringify({ offset: -5 }), "utf8").toString("base64url");
  assert.equal(decodeCursor(neg), null);
});

test("decodeCursor rejects non-integer offsets", () => {
  const frac = Buffer.from(JSON.stringify({ offset: 1.5 }), "utf8").toString("base64url");
  assert.equal(decodeCursor(frac), null);
});

test("encodeCursor produces stable output for same input", () => {
  assert.equal(encodeCursor({ offset: 100 }), encodeCursor({ offset: 100 }));
});
