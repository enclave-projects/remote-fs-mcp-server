// Tests for src/metrics.ts — Prometheus text format and counters/histograms.

import { test } from "node:test";
import assert from "node:assert/strict";

const { metrics } = await import("../dist/metrics.js");

test("counter increments by 1 and renders", () => {
  metrics._reset();
  metrics.inc("tool_calls_total", { tool: "fs_list", ok: "true" });
  metrics.inc("tool_calls_total", { tool: "fs_list", ok: "true" });
  const snap = metrics._snapshot();
  assert.deepEqual(snap.tool_calls_total, { 'ok="true",tool="fs_list"': 2 });
});

test("counter with no labels", () => {
  metrics._reset();
  metrics.inc("ssh_exec_truncated_total");
  const snap = metrics._snapshot();
  assert.deepEqual(snap.ssh_exec_truncated_total, { "": 1 });
});

test("counter render emits HELP and TYPE", () => {
  metrics._reset();
  metrics.inc("tool_calls_total", { tool: "fs_list", ok: "true" });
  const out = metrics.render();
  assert.match(out, /^# HELP tool_calls_total/m);
  assert.match(out, /^# TYPE tool_calls_total counter/m);
  assert.match(out, /tool_calls_total\{ok="true",tool="fs_list"\} 1/);
});

test("counter render with no observations emits zero line", () => {
  metrics._reset();
  const out = metrics.render();
  assert.match(out, /^tool_calls_total 0$/m);
});

test("gauge set and render", () => {
  metrics._reset();
  metrics.setGauge("current_sessions", 7);
  const out = metrics.render();
  assert.match(out, /^# TYPE current_sessions gauge$/m);
  assert.match(out, /^current_sessions 7$/m);
});

test("histogram observe records buckets and count", () => {
  metrics._reset();
  metrics.observe("tool_duration_seconds", 0.05, { tool: "fs_list" });
  metrics.observe("tool_duration_seconds", 0.5, { tool: "fs_list" });
  metrics.observe("tool_duration_seconds", 7, { tool: "fs_list" });
  const out = metrics.render();
  assert.match(out, /^# TYPE tool_duration_seconds histogram$/m);
  // count must be 3
  assert.match(out, /tool_duration_seconds_count\{tool="fs_list"\} 3/);
  // sum must be 7.55
  assert.match(out, /tool_duration_seconds_sum\{tool="fs_list"\} 7\.55/);
  // +Inf bucket must include all 3
  assert.match(out, /tool_duration_seconds_bucket\{tool="fs_list",le="\+Inf"\} 3/);
});

test("histogram with no observations renders empty buckets", () => {
  metrics._reset();
  const out = metrics.render();
  assert.match(out, /tool_duration_seconds_bucket\{le="\+Inf"\} 0/);
  assert.match(out, /tool_duration_seconds_count 0/);
});

test("label values are escaped (quotes, backslashes, newlines)", () => {
  metrics._reset();
  metrics.inc("tool_calls_total", { tool: 'fs"weird', ok: "true" });
  const out = metrics.render();
  assert.match(out, /tool="fs\\"weird"/);
});

test("unknown counter/gauge/histogram name is a no-op", () => {
  metrics._reset();
  metrics.inc("nonexistent_metric", { foo: "bar" });
  metrics.setGauge("nonexistent_metric", 1);
  metrics.observe("nonexistent_metric", 1);
  // No throw — and the snapshot shouldn't contain it.
  const snap = metrics._snapshot();
  assert.equal("nonexistent_metric" in snap, false);
});

test("render output ends with newline", () => {
  metrics._reset();
  const out = metrics.render();
  assert.equal(out.endsWith("\n"), true);
});
