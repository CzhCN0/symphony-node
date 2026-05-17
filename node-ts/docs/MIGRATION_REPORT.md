# Symphony Node.js + TypeScript Migration Report

Date: 2026-05-10

## Executive Summary

Migrating Symphony from the current Elixir/OTP reference implementation to Node.js + TypeScript is feasible. The target should be behavioral parity with `SPEC.md` and practical parity with the existing Elixir implementation, not a line-by-line runtime clone.

The main design constraint is preserving the Elixir implementation's strongest property: a single authoritative orchestrator state owner. In Node.js, this should be implemented as an actor-style orchestrator with a serialized message queue. All poll ticks, retry timers, worker exits, Codex updates, manual refresh requests, and snapshot reads must pass through that queue.

The migration should be additive at first. The new implementation lives under `node-ts/` while `elixir/` remains the reference implementation used for behavior comparison.

## Architecture Module Assessment

| Layer | Elixir Implementation | TypeScript Target | Parity Risk | Notes |
| --- | --- | --- | --- | --- |
| Workflow Loader | `Workflow` parses `WORKFLOW.md` front matter and prompt | `fs/promises` + `yaml` parser | Low | Straightforward parsing and typed error mapping. |
| Workflow Store | `WorkflowStore` polls file stamp/hash and keeps last known good | Polling reload store with stat/hash | Low | Prefer polling over `fs.watch` for parity and reliability. |
| Config Layer | Ecto embedded schema applies defaults and validation | `zod` or explicit parser | Medium | Must preserve defaults, `$VAR` semantics, and path resolution. |
| Prompt Builder | Solid/Liquid strict rendering | LiquidJS strict rendering | Medium | Liquid dialect differences require golden tests. |
| Orchestrator | GenServer single state owner | Actor class with serialized message queue | High | Most important module to preserve exactly. |
| Agent Runner | Task worker around workspace and Codex turns | Abortable async worker | Medium | Must preserve continuation turns and hook semantics. |
| Workspace | Path safety, hooks, local/SSH lifecycle | `fs`, `child_process`, symlink-aware canonicalization | High | Security-sensitive. Avoid naive `path.resolve` only checks. |
| Codex App Server | JSON-RPC line protocol over stdio | Node stream line reader + child process | High | Must handle partial lines, approvals, dynamic tools, timeout, port exit. |
| Tracker Adapter | Linear + memory adapter boundary | Interface with Linear and memory implementations | Medium | Query shape, pagination, and normalization must match. |
| Dynamic Tools | `linear_graphql` app-server tool | Tool registry with `linear_graphql` | Medium | Current implementation and `SPEC.md` differ on multi-operation rejection. |
| SSH Worker Extension | OpenSSH subprocess | `spawn("ssh", args)` | Medium | Host parsing, quoting, and remote cwd behavior need tests. |
| Observability | Terminal dashboard + Phoenix API | Terminal renderer + HTTP API/dashboard | Medium | JSON API parity is easier than visual parity. |
| CLI | Escript entrypoint | Node CLI | Low | Preserve flags, startup validation, and guardrail acknowledgement behavior. |
| Logging | Rotating OTP disk log | Structured logger with rotation | Medium | Keep `key=value` issue/session fields. |
| Test Gate | ExUnit, coverage, Credo, Dialyzer | Vitest, coverage, ESLint, `tsc --noEmit` | Medium | Port existing tests module by module. |

## Required Behavioral Parity Points

- `WORKFLOW.md` reload failure keeps the last known good workflow.
- Dispatch state is mutated by one authority only.
- Normal worker exit schedules a 1 second active-state continuation retry.
- Failure retries use exponential backoff capped by `agent.max_retry_backoff_ms`.
- Stale retry timers cannot consume newer retry entries.
- Terminal issue reconciliation stops the worker and cleans the workspace.
- Non-active issue reconciliation stops the worker without cleanup.
- Workspace paths must remain under `workspace.root`, including symlink cases.
- Codex must run only with cwd equal to the per-issue workspace path.
- Codex app-server request/response and turn stream timeouts must map to stable error categories.
- Dynamic tool calls must never stall a turn indefinitely.
- Snapshot/API output must keep the current JSON shape.

## Decisions Applied For Initial Port

- Keep `elixir/` untouched as the reference implementation.
- Create the new implementation in `node-ts/`.
- Use npm for package management because Node and npm are already available in the workspace.
- Use TypeScript ESM modules.
- Use LiquidJS for prompt rendering and YAML for workflow front matter parsing.
- Model the orchestrator as an actor with a serial queue, not as scattered callbacks.
- Start with pure modules and safety-critical helpers before full Codex/Linear integration.

## Current Migration Status

As of 2026-05-10, the additive TypeScript port has moved beyond scaffolding. The following modules now have runnable implementations and automated coverage:

- Workflow parsing, hot-reload store behavior, last-known-good fallback, and strict prompt rendering.
- Typed config defaults, environment indirection, raw workspace-root preservation for remote workers, and runtime path expansion.
- Path safety, workspace reuse/replacement/removal, hook failure semantics, symlink escape protection, local lifecycle hooks, default issue workspace naming, created-vs-existing hook behavior, and remote SSH workspace lifecycle command/failure coverage.
- Memory tracker, Linear GraphQL client/adapter, issue normalization, candidate pagination, ID-refresh batching/order preservation, deduplicated issue/state reads, assignee routing, mutations, stable Linear error categories, unusual transport response handling, dynamic-tool executor guardrails, and Linear failure logging context.
- Codex app-server JSON-RPC client with fake app-server coverage for startup, turns, SSH launch, default `linear_graphql` execution, dynamic tools, partial-line buffering, malformed protocol frames, side output including post-completion drain, aborting a running turn, approvals, requestUserInput prompts, failed/cancelled turns, read vs turn timeouts, and app-server port exit.
- Agent runner lifecycle, including workspace hooks, prompt construction, Codex turns, active-state continuation checks, worker host selection, SSH startup failure surfacing, hook/Codex cleanup guarantees, logger failure isolation, and abort signal propagation.
- Actor-style Orchestrator with dispatch ordering, retry, stale retry timer protection, terminal/non-active/missing/reassigned reconciliation, revalidation skip, manual refresh coalescing, SSH worker host distribution, stall restart, per-state concurrency limits, broader token accounting, rate-limit capture, snapshots, worker stop semantics, and late-callback timer protection.
- HTTP observability API/dashboard and CLI entrypoint, with API, presenter failure payloads, CLI parser, runtime startup, default runtime wiring, humanized API event summaries, richer client-side dashboard rendering, HTTP dashboard binding, terminal status dashboard lifecycle, scheduled dashboard ticks, `--logs-root` log-file setup, and signal shutdown/offline marker parity tests.
- SSH helper parity coverage for host/port parsing, optional SSH config args, user-prefixed hosts, bracketed IPv6, unbracketed IPv6 preservation, and remote shell escaping.
- Rotating structured log file foundation with key-value formatting, robust serialization of circular/BigInt field values, disabled-rotation behavior, path parity for the default `log/symphony.log` location, CLI logger injection, Linear failure logging, and Orchestrator/AgentRunner/Codex lifecycle log hooks carrying issue/session context.
- Terminal status dashboard parity helpers and runtime for sanitizing control bytes, humanizing Codex events, richer wrapper/event context, fixed-width running rows, retry queue rendering, rate-limit summaries, rolling TPS, throttled TPS, 10-minute TPS sparkline buckets, dashboard URL normalization, full idle snapshot content, token sample tracking, render coalescing, and offline status content.

Current verification:

- `npm run check`
- `tsc --noEmit`
- Node test runner with 186 tests: 182 passing and 4 live smoke tests skipped by default.
- Coverage over `dist/src/**/*.js`: lines 95.19%, branches 85.83%, functions 95.54%.
- Coverage gate over `dist/src/**/*.js`: lines 95%, branches 85%, functions 95%.
- Optional live Linear smoke profile via `SYMPHONY_RUN_LIVE_SMOKE=1 LINEAR_API_KEY=... npm run smoke:linear`.
- Optional live Linear issue E2E profile via `LINEAR_API_KEY=... SYMPHONY_LINEAR_E2E_TEAM_KEY=... SYMPHONY_LINEAR_E2E_PROJECT_SLUG=... npm run smoke:linear:e2e`.
- Optional live Codex app-server smoke profile via `SYMPHONY_RUN_CODEX_SMOKE=1 npm run smoke:codex`.
- Optional live SSH worker smoke profile via `SYMPHONY_RUN_SSH_SMOKE=1 SYMPHONY_SSH_HOST=... npm run smoke:ssh`.

Remaining parity work is concentrated in broader ExUnit test migration, raising coverage thresholds toward the Elixir gate, and running the SSH live smoke profile after a worker host is available. The Linear auth, Linear issue E2E, and local Codex app-server profiles have each been run successfully once against real services.

## Open Decisions For Later

- Whether `linear_graphql` should follow `SPEC.md` and reject multi-operation documents, or preserve current Elixir behavior that passes them through.
- Whether the web dashboard should remain a framework-free client-side page or move to a richer app framework later.
- Whether to keep the CLI guardrail acknowledgement flag exactly as the Elixir implementation currently requires.
- Whether terminal dashboard output should stay enabled by default in all non-test CLI sessions, or gain a dedicated CLI flag for quiet/headless deployments.
