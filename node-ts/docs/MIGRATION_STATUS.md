# Node.js + TypeScript Migration Status

Date: 2026-05-10

## Current Read

Overall completion: about 85-90%.

The migration is past the feasibility and scaffolding stage. The TypeScript implementation now has the main architecture, core runtime flow, observability surfaces, CLI entrypoint, logging foundation, and parity-oriented tests. The remaining work is mostly about proving replacement-level confidence against the Elixir implementation, not about discovering whether the architecture can work.

## Current Verification Baseline

Command:

```bash
cd node-ts
npm run check
```

Latest verified result:

- 186 tests total.
- 182 passing.
- 4 skipped live smoke tests by default: Linear auth, Linear issue E2E, local Codex app-server, and SSH worker.
- Coverage: lines 95.19%, branches 85.83%, functions 95.54%.
- Coverage gate: lines 95%, branches 85%, functions 95%.

Live smoke profiles are available separately:

```bash
cd node-ts
SYMPHONY_RUN_LIVE_SMOKE=1 LINEAR_API_KEY=... npm run smoke:linear
LINEAR_API_KEY=... SYMPHONY_LINEAR_E2E_TEAM_KEY=... SYMPHONY_LINEAR_E2E_PROJECT_SLUG=... npm run smoke:linear:e2e
SYMPHONY_RUN_CODEX_SMOKE=1 npm run smoke:codex
SYMPHONY_RUN_SSH_SMOKE=1 SYMPHONY_SSH_HOST=... npm run smoke:ssh
```

## Completed Core Surface

- Workflow parsing and prompt extraction.
- Workflow hot reload with last-known-good behavior, lazy current loading, forced path switching, malformed reload isolation, and scheduled poll reload coverage.
- Config defaults, validation, environment indirection, and path expansion.
- Strict Liquid prompt rendering.
- Path safety with symlink escape protection.
- Local workspace lifecycle and hook semantics.
- Remote SSH workspace command construction and lifecycle coverage.
- Memory tracker.
- Linear GraphQL client and adapter.
- Linear GraphQL config/error guardrails, deduplicated read payloads, stable unknown-payload errors, unusual error body logging, empty successful response handling, and non-JSON HTTP error response handling.
- `linear_graphql` dynamic tool.
- Dynamic tool guardrails for missing executors and non-Error transport failures.
- Codex app-server JSON-RPC client over stdio and SSH launch path.
- Codex app-server fake protocol coverage for turns, dynamic tools, side output, malformed frames, approvals, input prompts, aborts, failures, cancellations, timeouts, process exits, usage promotion, array-like diagnostic output handling, `other_message` routing, dynamic-tool result normalization, invalid response payloads, startup noise, post-completion drain output, legacy approval decisions, input-required signals, invalid workspaces, and named tool-call failures.
- Agent runner lifecycle, continuation turns, max-turn handling, abort propagation, worker host selection, SSH startup failure surfacing, cleanup edge cases, hook failure cleanup, logger isolation, and lifecycle logging.
- Actor-style orchestrator with serialized queue, dispatch, retry, reconciliation, stall restart, SSH host distribution, token/rate-limit accounting, snapshots, worker stop semantics, invalid dispatch config handling, candidate fetch failure tolerance, retry poll failure rescheduling, terminal retry cleanup, and retry metadata preservation when slots are unavailable.
- Serial queue behavior, including continued processing after a failed queued operation.
- HTTP observability API and framework-free dashboard.
- Observability presenter failure payloads and empty recent-event formatting.
- Terminal status dashboard runtime and Elixir-parity event summaries.
- Terminal status dashboard scheduled lifecycle, enable/disable, and idempotent stop behavior.
- CLI parser, startup, default runtime wiring, dashboard binding, signal shutdown, offline marker rendering.
- Rotating structured log file foundation with issue/session context, disabled-rotation behavior, and robust serialization for circular/BigInt log fields.
- Local `make all`, `npm run check`, coverage gate, gated live Linear auth smoke profile, gated live Linear issue E2E profile, gated live local Codex app-server smoke profile, and gated live SSH worker smoke profile. Linear auth, Linear issue E2E, and local Codex app-server smoke have each passed once against real services.

## Remaining Work

### 1. Raise Test Coverage Toward Elixir's Gate

Target: keep ratcheting from the current 95.19% line coverage toward Elixir's effective 100% discipline.

Highest-value modules to cover next:

- `codex/app-server.ts`: remaining protocol edge branches and process/timeout variants.
- `linear/client.ts`: transport, malformed payload, pagination, and mutation edge cases.
- `agent-runner.ts`: failure cleanup and hook/Codex interaction boundaries.
- `workspace.ts`: remote/local hook failure variants and path edge cases.
- `path-safety.ts`: unusual canonicalization and containment cases.

### 2. Complete Live Integration Proof

Already present:

- Gated live Linear authentication smoke.
- Gated live Linear issue E2E that creates a test issue, creates a workspace side effect, comments, reaches the configured handoff state, and attempts cleanup to a cancellation/completion state.
- Gated live local Codex app-server smoke, verified once with the local Codex CLI.
- Gated live SSH worker smoke.

Still needed:

- Run SSH worker smoke against a configured host.
- End-to-end issue execution through a real Codex app-server and real tracker together.

### 3. Finish Direct Elixir Parity Review

Keep checking behavior against `elixir/` for:

- Codex protocol edge cases.
- Linear GraphQL query/mutation behavior.
- Orchestrator timer/retry/reconciliation edge cases.
- Dashboard snapshot/content parity.
- CLI startup and shutdown defaults.
- Logging field consistency.

### 4. Resolve One Product Decision

Open decision:

- Should `linear_graphql` preserve current Elixir behavior and pass through multi-operation documents, or follow `SPEC.md` more strictly and reject them?

Until decided, keep preserving current Elixir behavior so the migration remains behavior-compatible.

## Focus Order

Work should proceed in this order:

1. Add focused tests for remaining `codex/app-server.ts` branches.
2. Add focused tests for `linear/client.ts` remaining error and pagination branches.
3. Add focused tests for `agent-runner.ts` and `workspace.ts` failure/cleanup paths.
4. Raise the coverage gate one small step after the suite has enough buffer.
5. Run live smoke profiles in an environment with Linear credentials, Codex CLI, and an SSH worker host.
6. Extend the live E2E profile to include real Codex app-server execution when a local Codex binary is available.

## Explicit Non-Focus For Now

Do not spend time on these until the above is done:

- Replacing the framework-free dashboard with a frontend framework.
- Large refactors of module boundaries.
- Style-only UI changes.
- Changing `linear_graphql` semantics before the multi-operation decision is made.
- Adding GitHub CI workflows before local gates and live smoke profiles are settled.

## Definition Of Complete Migration

The migration can be considered complete when:

- The Node.js + TypeScript implementation satisfies `SPEC.md`.
- Remaining known Elixir parity behaviors are either matched or intentionally documented as accepted differences.
- `npm run check` passes with a coverage gate close to the Elixir standard.
- Live Linear smoke passes.
- Live local Codex smoke passes.
- Live SSH worker smoke passes.
- A real end-to-end issue execution smoke passes.
- The Elixir implementation is no longer needed as the day-to-day behavioral oracle.
