# Eval Suite

This directory holds eval scenarios for measuring how well the server serves
LLMs on realistic admin/deploy tasks.

## Files

- `scenarios.json` — 10 scenarios, each with an "oracle" tool sequence (the
  ideal tool calls a competent LLM would make).
- `run.mjs` — runner that, given an already-connected MCP server, executes
  each oracle sequence and reports byte cost per scenario.

## Running

The runner is intentionally a stub right now. It validates the JSON shape and
prints the scenario list.

```bash
node evals/run.mjs --list
```

To run scenarios end-to-end you need:

1. A reachable test SSH host (set `SSH_HOST`, `SSH_AUTH_MODE`, etc.).
2. Optional: `MCP_TRANSPORT=stdio` (default).
3. Run: `node evals/run.mjs --run`.

The runner currently prints scenario IDs; **wiring an MCP client to actually
issue tool calls is Sprint 4 work** (it requires either spawning the server
binary and speaking the JSON-RPC protocol, or running the stages in-process
via the SDK client). The scenarios.json schema is finalized so future runners
can be drop-in.

## Adding a scenario

1. Pick a realistic admin task.
2. Write the *oracle* tool sequence — the calls a competent operator would
   make. Use the lowest-token-cost tool for each step (prefer workflows like
   `deploy_static_site` over multi-step primitives).
3. Append to `scenarios.json`.

A future Sprint will compare:
- Baseline (oracle byte cost)
- Real LLM (cost when an LLM picks the tool sequence freely)

The delta tells us whether tool descriptions, examples, and error messages
are guiding the LLM toward the cheapest path.
