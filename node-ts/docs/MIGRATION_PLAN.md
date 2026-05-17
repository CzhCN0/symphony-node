# Symphony Node.js + TypeScript Migration Plan

## Phase 0: Project Foundation

- Create `node-ts/` as an additive implementation directory.
- Add TypeScript project metadata, scripts, and compiler settings.
- Add migration report and parity plan.
- Add initial module boundaries mirroring the Elixir implementation.

Exit criteria:

- `npm run typecheck` passes.
- Initial unit tests run under Vitest.

Status: complete. The project uses Node's built-in test runner instead of Vitest to avoid native binding issues during early migration.

## Phase 1: Pure Core Modules

- Port workflow file parsing.
- Port config defaults, validation, and environment indirection.
- Port prompt rendering with strict Liquid semantics.
- Port normalized issue domain model.
- Port path safety canonicalization.

Exit criteria:

- Tests cover prompt-only workflow files, YAML front matter, missing files, non-map YAML, defaults, `$VAR` resolution, strict template failures, and symlink escape protection.

Status: substantially complete with automated coverage, including WorkflowStore reload and last-known-good behavior.

## Phase 2: Workspace And Hooks

- Implement local workspace create/reuse/remove.
- Implement `after_create`, `before_run`, `after_run`, and `before_remove`.
- Preserve fatal vs ignored hook failure semantics.
- Add remote SSH workspace lifecycle.

Exit criteria:

- Workspace parity tests pass for deterministic paths, reuse, stale non-directory replacement, hook timeouts, cleanup, and remote host command construction.

Status: local workspace lifecycle, reuse, stale path replacement, symlink escape rejection, remove-root rejection, hook failure/timeout behavior, before-remove tolerance, SSH command construction/parsing, remote canonical workspace path return, remote lifecycle hook command sequencing, remote malformed prepare output, and remote invalid path rejection are implemented and tested. Full live SSH execution remains part of Phase 8.

## Phase 3: Tracker Layer

- Implement `Tracker` interface and memory adapter.
- Implement Linear GraphQL client.
- Preserve candidate issue query shape, issue-by-id refresh, terminal fetch, pagination, blocker normalization, label normalization, assignee routing, and error categories.

Exit criteria:

- Ported Linear client tests pass without live credentials.

Status: memory tracker, Linear adapter, GraphQL query structure, normalization, candidate pagination, ID-refresh batching/order preservation, assignee=`me` routing, mutation success/failure validation, GraphQL error payloads, missing cursor errors, transport failures, non-200 GraphQL errors, and Linear failure logging context are implemented and tested.

## Phase 4: Codex App-Server Client

- Implement subprocess launch over local stdio and SSH.
- Implement JSON-RPC initialize, thread start, turn start, response matching, and streaming loop.
- Handle partial JSON lines, malformed protocol candidates, side output, turn completion/failure/cancel, read timeout, turn timeout, and port exit.
- Implement approval and user-input policy parity.
- Implement dynamic tool call dispatch.

Exit criteria:

- Fake app-server tests cover all current protocol branches.

Status: implemented with fake app-server coverage for startup, SSH launch, turn completion, default Linear-backed dynamic tool execution, dynamic tool calls, partial JSON line buffering, malformed protocol frames, side output including post-completion drain, aborting a running turn, approval auto-approval, approval-required failure, requestUserInput auto-answering, failed/cancelled turns, read timeout, turn timeout, and port exit. Additional protocol edge cases should now come from direct ExUnit parity review rather than known uncovered branches in the TypeScript client.

## Phase 5: Orchestrator Actor

- Implement serial actor queue.
- Port state shape and all message handlers.
- Port poll dispatch, reconciliation, stall restart, retry scheduling, stale timer protection, slot checks, per-state limits, worker host selection, and snapshot payload.

Exit criteria:

- Ported orchestrator tests pass against memory tracker and fake agent runner.

Status: actor queue, dispatch ordering, retry, stale retry timer protection, terminal/non-active/missing/reassigned reconciliation, active issue state refresh, revalidation skip, snapshots, token accounting, rate-limit capture, stop/abort handling, stall restart, per-state concurrency, blocker eligibility, remote worker host distribution, manual refresh coalescing, and fake runner coverage are implemented. Remaining parity tests are mostly around long-running timer edge cases and live tracker/worker interaction.

## Phase 6: Agent Runner Integration

- Implement issue attempt lifecycle.
- Connect workspace, prompt builder, Codex app-server, tracker state refresh, and continuation turns.
- Preserve `agent.max_turns` behavior.

Exit criteria:

- Agent runner tests pass for success, failure, continuation, max turns, and SSH startup failure.

Status: core lifecycle is implemented with workspace runtime info reporting, abort propagation into Codex app-server turns, SSH startup failure surfacing, and dedicated continuation/max-turn tests.

## Phase 7: Observability, CLI, And Packaging

- Implement structured logging.
- Implement terminal dashboard.
- Implement HTTP API endpoints:
  - `GET /api/v1/state`
  - `GET /api/v1/:issue_identifier`
  - `POST /api/v1/refresh`
- Implement dashboard page.
- Implement CLI flags and startup validation.

Exit criteria:

- API parity tests pass.
- CLI tests pass.
- Dashboard snapshot or screenshot checks pass at the chosen fidelity level.

Status: HTTP API/dashboard and CLI shell are implemented. API parity tests cover state, issue details, humanized event summaries, refresh, method errors, not-found envelopes, and dashboard HTML. CLI tests cover the guardrail flag, default/custom workflow path, `--port`, `--logs-root`, usage errors, runtime startup, default runtime wiring, log-file setup, logger injection, HTTP dashboard binding, terminal status dashboard startup, offline marker rendering, and signal-driven shutdown. Rotating structured log file foundation is implemented with key-value formatting, size rotation, disabled rotation, robust circular/BigInt field serialization, default-path setup, Linear failure logging, and lifecycle log hooks in Orchestrator/AgentRunner/Codex. Status dashboard coverage now includes control-byte sanitization, Codex event humanization, richer wrapper event context, auto-approval/auto-answer text, fixed-width running rows, retry queue text, rate-limit summaries, dashboard URL normalization, rolling TPS, throttled TPS, 10-minute TPS sparkline buckets, full idle snapshot content, unavailable snapshot content, checking refresh content, retry error cleanup, token sample tracking, render failure isolation, snapshot failure isolation, scheduled tick lifecycle, enable/disable behavior, idempotent stop, and render coalescing. Codex app-server coverage now includes invalid response payloads, startup noise, post-completion drain output, legacy approval decisions, input-required signals, invalid workspaces, line-reader abort/exit behavior, named tool-call failures, and a live local Codex app-server smoke pass. Orchestrator coverage now includes invalid dispatch config, candidate fetch failures, retry poll failures, terminal retry cleanup, and retry metadata preservation when slots are unavailable. Linear coverage now includes deduplicated read payloads, unknown successful payloads, circular/unusual error body logging, empty successful transport responses, missing dynamic-tool executors, non-Error dynamic-tool failures, adapter update failures, and a gated live issue E2E profile for create/comment/state handoff/workspace side effects. Agent runner coverage now includes worker host selection, pre-workspace aborts, logger isolation, turn failure cleanup, and case/whitespace-tolerant active-state continuation. Workspace and serial queue coverage now includes default issue workspace naming, created-vs-existing hook behavior, before_run failure surfacing, remote prepare/remove failures, multi-SSH cleanup, and continued processing after a failed queued operation. `npm run check` and `make all` now gate `tsc --noEmit` plus Node coverage thresholds (lines 95%, branches 85%, functions 95%). The default suite currently reports 186 tests with 182 passing and 4 live smoke tests skipped unless their smoke env flags are set. Remaining work is live SSH integration, combined real Codex+Linear E2E, and raising coverage thresholds toward Elixir's 100% target.

## Phase 8: Live Integration

- Run a real Linear smoke test.
- Run a real local Codex app-server session.
- Run SSH worker scenario.

Exit criteria:

- End-to-end issue execution creates expected workspace side effect and reaches the workflow-defined handoff state.

Status: a gated live Linear authentication smoke test exists behind `npm run smoke:linear` with `SYMPHONY_RUN_LIVE_SMOKE=1` and `LINEAR_API_KEY`. A gated Linear issue E2E test exists behind `npm run smoke:linear:e2e` with `LINEAR_API_KEY`, `SYMPHONY_LINEAR_E2E_TEAM_KEY`, and `SYMPHONY_LINEAR_E2E_PROJECT_SLUG`; it has passed once against a real Linear workspace and moved the created test issue to `Canceled` afterward. A gated local Codex app-server smoke test exists behind `npm run smoke:codex` with `SYMPHONY_RUN_CODEX_SMOKE=1` and optional `SYMPHONY_CODEX_COMMAND`; it has passed once against the local Codex CLI. A gated SSH worker smoke test exists behind `npm run smoke:ssh` with `SYMPHONY_RUN_SSH_SMOKE=1`, `SYMPHONY_SSH_HOST`, and optional `SYMPHONY_SSH_WORKSPACE_ROOT`. The remaining Phase 8 gap is running SSH in a real worker environment and then combining real Codex execution with real Linear tracker writes in one end-to-end profile.

## Parity Test Strategy

Port the existing ExUnit tests in this order:

1. Workflow/config/prompt/path safety.
2. Workspace and hooks.
3. Linear client and dynamic tool.
4. Codex fake app-server protocol tests.
5. Orchestrator retry/reconciliation/snapshot tests.
6. Agent runner continuation tests.
7. API/CLI/dashboard tests.
8. Live E2E tests.

The Elixir implementation remains the oracle until the TypeScript implementation has equivalent tests and live behavior.
