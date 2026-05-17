# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

Symphony is a long-running agent orchestration service that polls Linear for issues, creates isolated per-issue workspaces, and runs Codex (OpenAI's coding agent) in app-server mode inside each workspace. The reference implementation is in `elixir/`.

The system scheduler/runner manages work dispatch, retry, reconciliation, and workspace lifecycle. Ticket writes (state transitions, comments, PR links) are performed by the coding agent using tools available in the workflow/runtime environment, not by Symphony itself.

## Build & test

The Elixir implementation uses `mise` for Erlang/Elixir version management (Elixir 1.19.x, OTP 28).

```bash
cd elixir
mise exec -- mix setup        # install deps
mise exec -- mix build        # build escript → bin/symphony
mise exec -- mix test         # run unit tests
make all                      # full CI gate: setup + build + format-check + lint + coverage + dialyzer
make test                     # run tests only
make e2e                      # live E2E test (requires LINEAR_API_KEY, creates real Linear resources)
```

Individual tests: `mix test test/symphony_elixir/core_test.exs`

The project enforces 100% test coverage (with explicit `ignore_modules` in `mix.exs`), strict Credo linting, and Dialyzer. `mix specs.check` validates that all public functions in `lib/` have `@spec` annotations.

## Running Symphony

```bash
cd elixir
./bin/symphony WORKFLOW.md                              # start the orchestrator
./bin/symphony --port 4000 WORKFLOW.md                 # also start web dashboard on port 4000
./bin/symphony --logs-root /path/to/logs WORKFLOW.md   # custom log directory
```

When started with `--port`, a Phoenix LiveView dashboard is available at `/` and a JSON API at `/api/v1/state`.

## Architecture

Runtime behavior is driven by `WORKFLOW.md` — a YAML front matter config file + Markdown prompt body that serves as the Codex session prompt template (rendered with Liquid via the `solid` library). The `Workflow` module loads it, `WorkflowStore` caches it and hot-reloads on file change, and `Config` provides typed access via Ecto embedded schemas.

**Core components** (`elixir/lib/symphony_elixir/`):

- **Orchestrator** (`orchestrator.ex`) — GenServer that owns the poll tick, dispatches issues to Codex workers, reconciles running issues against tracker state, manages retries with exponential backoff, and handles workspace cleanup for terminal issues. Dispatch respects per-state concurrency limits (`max_concurrent_agents_by_state`) and SSH worker host distribution.

- **AgentRunner** (`agent_runner.ex`) — Executes a single issue: creates a workspace, runs `before_run` hook, then runs up to `agent.max_turns` Codex turns. Between turns, checks if the issue is still in an active state before continuing. Sends Codex runtime updates back to the orchestrator for observability.

- **Workspace** (`workspace.ex`) — Creates/manages per-issue directories under `workspace.root`. Runs lifecycle hooks (`after_create`, `before_run`, `after_run`, `before_remove`) locally or via SSH for remote workers. Enforces path safety so workspaces stay within the configured root (symlink escape detection for local, character validation for remote).

- **Codex.AppServer** (`codex/app_server.ex`) — JSON-RPC 2.0 client over stdio that manages Codex threads/turns. Spawns the `codex` CLI binary, initializes sessions, starts threads, runs turns with prompts, and parses streaming JSON-RPC responses. Supports the `linear_graphql` dynamic tool so agent skills can make raw Linear GraphQL calls through Symphony.

- **Tracker** (`tracker.ex`) — Adapter boundary. Switches between `Linear.Adapter` and `Tracker.Memory` (for testing) based on `tracker.kind` config.

- **SSH** (`ssh.ex`) — Runs commands on remote worker hosts for distributed agent execution.

- **PathSafety** (`path_safety.ex`) — Canonicalizes paths and validates workspace containment.

**Web layer** (`elixir/lib/symphony_elixir_web/`): Minimal Phoenix app — LiveView dashboard (`DashboardLive`), JSON API (`ObservabilityApiController`), static asset serving, and error views. Bandit is the HTTP server.

**Config schema** (`config/schema.ex`): Ecto embedded schemas with changesets that validate and apply defaults for all WORKFLOW.md config sections (tracker, polling, workspace, hooks, agent, codex, server, worker).

**CLI** (`cli.ex`): Escript entrypoint. Parses CLI flags, expands paths, sets env config (workflow file path, logs root, server port), then starts the OTP application supervisor tree.

**Supervision tree** (`symphony_elixir.ex`): `one_for_one` strategy — PubSub, TaskSupervisor, WorkflowStore, Orchestrator, HttpServer, StatusDashboard.

## Key conventions

- Runtime config flows through `WORKFLOW.md` → `Workflow` → `WorkflowStore` → `Config` → `Config.Schema`. Never do ad-hoc `Application.get_env` for runtime behavior — add typed access through `Config` instead.
- Public functions (`def`) in `lib/` **must** have an adjacent `@spec`. `defp` specs are optional. `@impl` callbacks are exempt.
- Workspace safety: Codex must never execute in the source repository. Workspace directories must always stay under the configured workspace root.
- Orchestrator state is concurrency-sensitive — preserve retry, reconciliation, and cleanup semantics when modifying dispatch logic.
- Logging: use `key=value` pairs for `issue_id`, `issue_identifier`, `session_id`. See `docs/logging.md` for full conventions.
- PR body must follow `.github/pull_request_template.md`. Validate with `mix pr_body.check --file /path/to/pr_body.md`.
- Keep implementation aligned with `SPEC.md` at the repo root. The implementation may be a superset but must not conflict. If implementation behavior changes meaningfully, update the spec in the same change.

## Project layout

```
SPEC.md                  # Language-agnostic service specification
WORKFLOW.md              # Example workflow contract (used by Symphony to self-host)
elixir/
  lib/symphony_elixir/   # Core application logic
  lib/symphony_elixir_web/ # Phoenix web layer (dashboard + API)
  lib/mix/tasks/         # Custom Mix tasks (pr_body.check, specs.check, workspace.before_remove)
  test/                  # ExUnit tests
  config/                # Phoenix/Bandit config
  WORKFLOW.md            # Development workflow contract
  docs/logging.md        # Logging conventions
.codex/skills/           # Codex skills (commit, push, pull, land, linear, debug)
```
