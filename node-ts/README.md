# Symphony Node.js + TypeScript

This directory contains the in-progress Node.js + TypeScript migration of Symphony.

The implementation is being built additively beside the existing Elixir reference implementation. The target is behavioral parity with the repository root `SPEC.md` and practical parity with `elixir/`.

## Current Status

Implemented foundation:

- TypeScript project skeleton
- Domain model types
- Workflow loader
- Workflow hot-reload store with last-known-good behavior
- Config parser defaults, validation, env indirection, and raw remote workspace root handling
- Strict Liquid prompt builder
- Symlink-aware path canonicalization helper
- Local and SSH workspace lifecycle helpers with parity tests for reuse, replacement, removal, hooks, symlink escapes, host parsing, remote canonical paths, and shell escaping
- Memory tracker and Linear GraphQL client/adapter with pagination, assignee, mutation, deduplicated reads, stable error parity coverage, and failure logging context
- Dynamic tool registry foundation with Linear executor guardrail and transport/error normalization tests
- Codex app-server JSON-RPC client with fake-server coverage for turns, SSH launch, tools, Linear-backed default dynamic tools, partial lines, malformed frames, side output, approvals, input prompts, aborts, failures, cancellations, timeouts, and process exits
- Agent runner lifecycle with continuation turns, max-turn behavior, worker host selection, SSH startup failure surfacing, runtime info reporting, cleanup guarantees, and abort propagation
- Orchestrator actor with poll, dispatch ordering, reconciliation, retry, SSH host distribution, stall restart, token/rate-limit accounting, abort/stop, and snapshot support
- Observability presenter, richer HTTP API/dashboard, terminal status dashboard runtime/formatting/TPS helpers, and CLI shell with parity-oriented startup/shutdown tests
- Rotating structured log file foundation, path parity, runtime logger injection, and robust serialization for unusual log fields

See:

- `docs/MIGRATION_STATUS.md`
- `docs/MIGRATION_REPORT.md`
- `docs/MIGRATION_PLAN.md`

## Development

```bash
npm install
make all
npm run check
npm run typecheck
npm test
npm run coverage
npm run smoke:linear
npm run smoke:linear:e2e
npm run smoke:codex
npm run smoke:ssh
```

Current verification is `npm run check`: `tsc --noEmit` plus Node test coverage thresholds (lines 95%, branches 85%, functions 95%). The suite currently reports 186 tests: 182 passing and 4 skipped live smoke tests by default. It covers workflow parsing, config resolution, strict prompt rendering, workspace hooks, SSH argument handling, remote SSH lifecycle command flows, SSH subprocess edge cases, path safety boundaries, Linear normalization/pagination/batching/deduplicated reads/assignee/config guardrails/mutations/failure logging/non-JSON and unusual transport responses, orchestrator dispatch/retry/reconciliation/token/rate-limit/stale-timer/logging behavior, retry/dispatch error paths, serialized queue continuation after failures, agent continuation/logging/cleanup/worker-host selection edge cases, dynamic tools, missing Linear executor handling, non-Error dynamic-tool failures, WorkflowStore reloads, scheduled polling and last-known-good behavior, workspace default paths, created-vs-existing hook behavior, remote failure surfacing, multi-SSH workspace cleanup, HTTP/CLI behavior, observability presenter failure payloads, default CLI runtime wiring, humanized observability API/dashboard rendering, rotating log file helpers, robust log value serialization, status dashboard event formatting/TPS/snapshot rendering/runtime coalescing/scheduled lifecycle behavior, richer Elixir-parity Codex event summaries, tracker memory/error helper coverage, gated Linear/Codex/SSH live smoke profiles, gated live Linear issue E2E, and fake Codex app-server protocol flows, including MCP approval auto-approval, unsupported dynamic-tool call classification, usage promotion, array-like diagnostic output handling, `other_message` events, dynamic-tool result normalization, invalid response payloads, startup noise, post-completion drain output, legacy approval decisions, input-required signals, invalid workspaces, and named tool-call failures.

To run the live Linear smoke profile, set `SYMPHONY_RUN_LIVE_SMOKE=1` and `LINEAR_API_KEY`, then run `npm run smoke:linear`.
To run the live Linear issue E2E profile, set `LINEAR_API_KEY`, `SYMPHONY_LINEAR_E2E_TEAM_KEY`, and `SYMPHONY_LINEAR_E2E_PROJECT_SLUG`, then run `npm run smoke:linear:e2e`.
To run the live Codex smoke profile, set `SYMPHONY_RUN_CODEX_SMOKE=1`, optionally set `SYMPHONY_CODEX_COMMAND`, then run `npm run smoke:codex`.
To run the live SSH worker smoke profile, set `SYMPHONY_RUN_SSH_SMOKE=1` and `SYMPHONY_SSH_HOST`, optionally set `SYMPHONY_SSH_WORKSPACE_ROOT`, then run `npm run smoke:ssh`.
