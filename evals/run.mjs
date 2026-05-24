#!/usr/bin/env node
// Eval runner stub.
//
// Reads evals/scenarios.json, validates the shape, prints a summary.
// Real execution against a live MCP server is Sprint 4 work — the scenarios
// schema is locked in here so future runners can plug in without changes.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const scenariosPath = path.join(__dirname, "scenarios.json");

function loadScenarios() {
  const raw = fs.readFileSync(scenariosPath, "utf8");
  const parsed = JSON.parse(raw);
  if (parsed.version !== 1) {
    throw new Error(`Unsupported scenarios version: ${parsed.version}`);
  }
  if (!Array.isArray(parsed.scenarios)) {
    throw new Error("scenarios.json must have a 'scenarios' array");
  }
  for (const s of parsed.scenarios) {
    if (!s.id || !s.title || !Array.isArray(s.oracle)) {
      throw new Error(`Invalid scenario: ${JSON.stringify(s).slice(0, 80)}…`);
    }
    for (const step of s.oracle) {
      if (!step.tool) {
        throw new Error(`Scenario ${s.id}: step missing 'tool': ${JSON.stringify(step)}`);
      }
    }
  }
  return parsed;
}

function listScenarios() {
  const { scenarios } = loadScenarios();
  console.log(`${scenarios.length} scenarios loaded:\n`);
  for (const s of scenarios) {
    const tools = s.oracle.map((o) => o.tool).join(" → ");
    console.log(`  ${s.id.padEnd(24)} ${s.title}`);
    console.log(`  ${" ".repeat(24)} ${tools}\n`);
  }
}

function runScenarios() {
  console.log("Eval runner is not yet wired to a live MCP server.");
  console.log("This stub only validates scenarios.json shape.\n");
  console.log("Sprint 4 will:");
  console.log("  1. Spawn the server (stdio or http)");
  console.log("  2. Connect via @modelcontextprotocol/sdk client");
  console.log("  3. For each scenario:");
  console.log("       - Execute the oracle tool sequence");
  console.log("       - Sum response bytes");
  console.log("       - Compare against a Sprint 2 baseline\n");
  listScenarios();
}

const arg = process.argv[2] ?? "--list";
if (arg === "--list") listScenarios();
else if (arg === "--run") runScenarios();
else if (arg === "--validate") {
  loadScenarios();
  console.log("scenarios.json is valid.");
} else {
  console.error("Usage: node evals/run.mjs [--list|--run|--validate]");
  process.exit(2);
}
