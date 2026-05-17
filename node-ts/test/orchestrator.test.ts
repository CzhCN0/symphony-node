import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { AgentRunner } from "../src/agent-runner.js";
import { parseConfig, type SymphonySettings } from "../src/config/schema.js";
import type { Issue } from "../src/domain.js";
import type { RuntimeLogger } from "../src/log-file.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import type { TrackerAdapter } from "../src/tracker/tracker.js";
import type { WorkspaceManager } from "../src/workspace.js";

interface RetryScheduler {
  scheduleIssueRetry(
    issueId: string,
    attempt: number | null,
    metadata: {
      identifier: string;
      error?: string | null;
      delayType?: "continuation" | "failure";
      workerHost?: string | null;
      workspacePath?: string | null;
    }
  ): void;
}

interface CapturedTimer {
  callback: () => void;
  delayMs: number;
  cleared: boolean;
}

describe("orchestrator parity", () => {
  test("terminal issue state stops running agent and cleans workspace", async () => {
    const issue = makeIssue({ id: "i-terminal", identifier: "SYM-TERM", state: "Todo" });
    const tracker = new MutableTracker([issue]);
    const cleanupCalls: Array<{ identifier: string | null | undefined; workerHost: string | null }> = [];
    const observed = abortObservingRunner();
    const orchestrator = makeOrchestrator({
      tracker,
      runner: observed.runner,
      workspaceManager: cleanupWorkspaceManager(cleanupCalls)
    });

    await orchestrator.runPollCycle();
    assert.equal((await orchestrator.snapshot()).running.length, 1);

    tracker.setIssues([makeIssue({ ...issue, state: "Done" })]);
    await orchestrator.runPollCycle();
    const snapshot = await orchestrator.snapshot();

    assert.equal(snapshot.running.length, 0);
    assert.equal(snapshot.retrying.length, 0);
    assert.equal(observed.signals[0]?.aborted, true);
    assert.equal(observed.abortCount, 1);
    assert.deepEqual(cleanupCalls, [{ identifier: "SYM-TERM", workerHost: null }]);
    orchestrator.stop();
  });

  test("non-active issue state stops running agent without cleaning workspace", async () => {
    const issue = makeIssue({ id: "i-review", identifier: "SYM-REVIEW", state: "Todo" });
    const tracker = new MutableTracker([issue]);
    const cleanupCalls: Array<{ identifier: string | null | undefined; workerHost: string | null }> = [];
    const orchestrator = makeOrchestrator({
      tracker,
      runner: hangingRunner(),
      workspaceManager: cleanupWorkspaceManager(cleanupCalls)
    });

    await orchestrator.runPollCycle();
    tracker.setIssues([makeIssue({ ...issue, state: "Human Review" })]);
    await orchestrator.runPollCycle();

    assert.equal((await orchestrator.snapshot()).running.length, 0);
    assert.deepEqual(cleanupCalls, []);
    orchestrator.stop();
  });

  test("missing running issues stop active agents without cleaning workspace", async () => {
    const issue = makeIssue({ id: "i-missing", identifier: "SYM-MISSING", state: "Todo" });
    const tracker = new MutableTracker([issue]);
    const cleanupCalls: Array<{ identifier: string | null | undefined; workerHost: string | null }> = [];
    const observed = abortObservingRunner();
    const orchestrator = makeOrchestrator({
      tracker,
      runner: observed.runner,
      workspaceManager: cleanupWorkspaceManager(cleanupCalls)
    });

    await orchestrator.runPollCycle();
    tracker.setIssues([]);
    await orchestrator.runPollCycle();

    assert.equal((await orchestrator.snapshot()).running.length, 0);
    assert.equal(observed.signals[0]?.aborted, true);
    assert.deepEqual(cleanupCalls, []);
    orchestrator.stop();
  });

  test("reconcile updates running issue state for active issues", async () => {
    const issue = makeIssue({ id: "i-active-update", identifier: "SYM-ACTIVE", state: "Todo" });
    const tracker = new MutableTracker([issue]);
    const orchestrator = makeOrchestrator({
      tracker,
      config: { tracker: { active_states: ["Todo", "In Progress"] } },
      runner: hangingRunner()
    });

    await orchestrator.runPollCycle();
    tracker.setIssues([makeIssue({ ...issue, state: "In Progress", title: "Updated title" })]);
    await orchestrator.runPollCycle();
    const snapshot = await orchestrator.snapshot();

    assert.equal(snapshot.running[0]?.state, "In Progress");
    assert.equal(snapshot.running[0]?.identifier, "SYM-ACTIVE");
    orchestrator.stop();
  });

  test("reconcile stops running issue when it is reassigned away from this worker", async () => {
    const issue = makeIssue({ id: "i-reassigned", identifier: "SYM-REASSIGNED", state: "Todo" });
    const tracker = new MutableTracker([issue]);
    const cleanupCalls: Array<{ identifier: string | null | undefined; workerHost: string | null }> = [];
    const observed = abortObservingRunner();
    const orchestrator = makeOrchestrator({
      tracker,
      runner: observed.runner,
      workspaceManager: cleanupWorkspaceManager(cleanupCalls)
    });

    await orchestrator.runPollCycle();
    tracker.setIssues([makeIssue({ ...issue, assigned_to_worker: false })]);
    await orchestrator.runPollCycle();

    assert.equal((await orchestrator.snapshot()).running.length, 0);
    assert.equal(observed.signals[0]?.aborted, true);
    assert.deepEqual(cleanupCalls, []);
    orchestrator.stop();
  });

  test("todo issue with non-terminal blocker is not dispatched", async () => {
    const tracker = new MutableTracker([
      makeIssue({
        id: "i-blocked",
        identifier: "SYM-BLOCKED",
        state: "Todo",
        blocked_by: [{ id: "blocker", identifier: "SYM-0", state: "In Progress" }]
      })
    ]);
    const calls: Issue[] = [];
    const orchestrator = makeOrchestrator({ tracker, runner: recordingRunner(calls) });

    await orchestrator.runPollCycle();

    assert.equal(calls.length, 0);
    assert.equal((await orchestrator.snapshot()).running.length, 0);
    orchestrator.stop();
  });

  test("todo issue with terminal blocker remains eligible", async () => {
    const issue = makeIssue({
      id: "i-unblocked",
      identifier: "SYM-UNBLOCKED",
      state: "Todo",
      blocked_by: [{ id: "blocker", identifier: "SYM-0", state: "Done" }]
    });
    const tracker = new MutableTracker([issue]);
    const calls: Issue[] = [];
    const orchestrator = makeOrchestrator({ tracker, runner: recordingRunner(calls) });

    await orchestrator.runPollCycle();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.id, "i-unblocked");
    orchestrator.stop();
  });

  test("sorts dispatch by priority then oldest created_at", async () => {
    const highOld = makeIssue({
      id: "i-high-old",
      identifier: "SYM-HIGH-OLD",
      priority: 1,
      created_at: new Date("2026-01-01T00:00:00.000Z")
    });
    const highNew = makeIssue({
      id: "i-high-new",
      identifier: "SYM-HIGH-NEW",
      priority: 1,
      created_at: new Date("2026-02-01T00:00:00.000Z")
    });
    const lowOld = makeIssue({
      id: "i-low-old",
      identifier: "SYM-LOW-OLD",
      priority: 3,
      created_at: new Date("2025-01-01T00:00:00.000Z")
    });
    const tracker = new MutableTracker([lowOld, highNew, highOld]);
    const calls: Issue[] = [];
    const orchestrator = makeOrchestrator({ tracker, runner: hangingRunner(calls) });

    await orchestrator.runPollCycle();

    assert.deepEqual(
      calls.map((issue) => issue.id),
      ["i-high-old", "i-high-new", "i-low-old"]
    );
    orchestrator.stop();
  });

  test("dispatch revalidation skips stale todo issue once a non-terminal blocker appears", async () => {
    const candidate = makeIssue({ id: "i-stale", identifier: "SYM-STALE", state: "Todo" });
    const refreshed = makeIssue({
      ...candidate,
      blocked_by: [{ id: "i-blocker", identifier: "SYM-BLOCKER", state: "In Progress" }]
    });
    const tracker = new RevalidatingTracker([candidate], [refreshed]);
    const calls: Issue[] = [];
    const orchestrator = makeOrchestrator({ tracker, runner: recordingRunner(calls) });

    await orchestrator.runPollCycle();

    assert.equal(calls.length, 0);
    assert.equal((await orchestrator.snapshot()).running.length, 0);
    orchestrator.stop();
  });

  test("per-state concurrency limit caps dispatch for that state", async () => {
    const tracker = new MutableTracker([
      makeIssue({ id: "i-1", identifier: "SYM-1", state: "Todo" }),
      makeIssue({ id: "i-2", identifier: "SYM-2", state: "Todo" }),
      makeIssue({ id: "i-3", identifier: "SYM-3", state: "In Progress" })
    ]);
    const calls: Issue[] = [];
    const orchestrator = makeOrchestrator({
      tracker,
      config: {
        tracker: { active_states: ["Todo", "In Progress"] },
        agent: { max_concurrent_agents: 10, max_concurrent_agents_by_state: { Todo: 1 } }
      },
      runner: hangingRunner(calls)
    });

    await orchestrator.runPollCycle();
    const snapshot = await orchestrator.snapshot();

    assert.deepEqual(
      snapshot.running.map((entry) => entry.issue_id).sort(),
      ["i-1", "i-3"]
    );
    assert.equal(calls.length, 2);
    orchestrator.stop();
  });

  test("dispatch distributes work across ssh hosts and skips full hosts", async () => {
    const tracker = new MutableTracker([
      makeIssue({ id: "i-host-1", identifier: "SYM-HOST-1", state: "Todo" }),
      makeIssue({ id: "i-host-2", identifier: "SYM-HOST-2", state: "Todo" }),
      makeIssue({ id: "i-host-3", identifier: "SYM-HOST-3", state: "Todo" })
    ]);
    const calls: Array<{ issueId: string | null; workerHost: string | null | undefined }> = [];
    const orchestrator = makeOrchestrator({
      tracker,
      config: {
        worker: { ssh_hosts: ["worker-a", "worker-b"], max_concurrent_agents_per_host: 1 },
        agent: { max_concurrent_agents: 3 }
      },
      runner: {
        run: async (issue, opts = {}) => {
          calls.push({ issueId: issue.id, workerHost: opts.workerHost });
          await new Promise(() => undefined);
        }
      }
    });

    await orchestrator.runPollCycle();
    const snapshot = await orchestrator.snapshot();

    assert.equal(snapshot.running.length, 2);
    assert.deepEqual(
      calls.map((call) => call.workerHost).sort(),
      ["worker-a", "worker-b"]
    );
    assert.deepEqual(
      snapshot.running.map((entry) => entry.worker_host).sort(),
      ["worker-a", "worker-b"]
    );
    orchestrator.stop();
  });

  test("manual refresh coalesces repeated requests and ignores superseded ticks", async () => {
    const tracker = new MutableTracker([]);
    const orchestrator = makeOrchestrator({ tracker });

    const first = await orchestrator.requestRefresh();
    const second = await orchestrator.requestRefresh();

    assert.equal(first.queued, true);
    assert.equal(first.coalesced, false);
    assert.equal(second.queued, true);
    assert.equal(second.coalesced, true);
    orchestrator.stop();
  });

  test("skips dispatch when dispatch config is invalid or candidate fetch fails", async () => {
    const issue = makeIssue({ id: "i-invalid-config", identifier: "SYM-INVALID-CONFIG" });
    const invalidCalls: Issue[] = [];
    const invalidConfig = makeOrchestrator({
      tracker: new MutableTracker([issue]),
      config: { codex: { command: " " } },
      runner: recordingRunner(invalidCalls)
    });

    await invalidConfig.runPollCycle();
    assert.equal(invalidCalls.length, 0);
    assert.equal((await invalidConfig.snapshot()).running.length, 0);
    invalidConfig.stop();

    const failingCalls: Issue[] = [];
    const failingFetch = makeOrchestrator({
      tracker: new CandidateFailTracker(),
      runner: recordingRunner(failingCalls)
    });

    await failingFetch.runPollCycle();
    assert.equal(failingCalls.length, 0);
    assert.equal((await failingFetch.snapshot()).running.length, 0);
    failingFetch.stop();
  });

  test("abnormal worker exit schedules exponential retry attempts", async () => {
    const tracker = new MutableTracker([makeIssue({ id: "i-fail", identifier: "SYM-FAIL", state: "Todo" })]);
    const logger = captureLogger();
    let calls = 0;
    const orchestrator = makeOrchestrator({
      tracker,
      config: { agent: { max_retry_backoff_ms: 30_000 } },
      logger,
      runner: {
        run: async () => {
          calls += 1;
          throw new Error(`boom-${calls}`);
        }
      }
    });

    await orchestrator.runPollCycle();
    await eventually(async () => (await orchestrator.snapshot()).retrying.length === 1);
    const firstRetry = (await orchestrator.snapshot()).retrying[0];

    assert.equal(firstRetry?.attempt, 1);
    assert.match(firstRetry?.error ?? "", /boom-1/);
    assert.ok((firstRetry?.due_in_ms ?? 0) > 9_000);
    assert.ok((firstRetry?.due_in_ms ?? 0) <= 10_000);
    assert.deepEqual(
      logger.entries.find((entry) => entry.message === "Dispatching issue to agent")?.fields,
      {
        issue_id: "i-fail",
        issue_identifier: "SYM-FAIL",
        attempt: "initial",
        worker_host: "local"
      }
    );
    assert.equal(
      logger.entries.some(
        (entry) =>
          entry.level === "warning" &&
          entry.message === "Retrying issue" &&
          entry.fields.issue_id === "i-fail" &&
          entry.fields.issue_identifier === "SYM-FAIL" &&
          entry.fields.attempt === 1
      ),
      true
    );
    orchestrator.stop();
  });

  test("retry poll failures reschedule with incremented attempts and preserve metadata", async () => {
    await withCapturedTimers(async (timers) => {
      const orchestrator = makeOrchestrator({ tracker: new CandidateFailTracker() });
      const scheduleRetry = (orchestrator as unknown as RetryScheduler).scheduleIssueRetry.bind(orchestrator);

      scheduleRetry("i-retry-poll-fail", 1, {
        identifier: "SYM-RETRY-POLL-FAIL",
        error: "first failure",
        workerHost: "worker-a",
        workspacePath: "/remote/SYM-RETRY-POLL-FAIL"
      });
      timers.at(-1)?.callback();
      await Promise.resolve();
      await Promise.resolve();

      const retry = (await orchestrator.snapshot()).retrying[0];
      assert.equal(retry?.issue_id, "i-retry-poll-fail");
      assert.equal(retry?.identifier, "SYM-RETRY-POLL-FAIL");
      assert.equal(retry?.attempt, 2);
      assert.equal(retry?.worker_host, "worker-a");
      assert.equal(retry?.workspace_path, "/remote/SYM-RETRY-POLL-FAIL");
      assert.match(retry?.error ?? "", /retry poll failed/);
      orchestrator.stop();
    });
  });

  test("stale retry timers cannot consume newer retry entries", async () => {
    await withCapturedTimers(async (timers) => {
      const tracker = new MutableTracker([makeIssue({ id: "i-stale-retry", identifier: "SYM-STALE-RETRY", state: "Todo" })]);
      const orchestrator = makeOrchestrator({ tracker });
      const scheduleRetry = (orchestrator as unknown as RetryScheduler).scheduleIssueRetry.bind(orchestrator);

      scheduleRetry("i-stale-retry", 1, {
        identifier: "SYM-STALE-RETRY",
        error: "first retry"
      });
      scheduleRetry("i-stale-retry", 2, {
        identifier: "SYM-STALE-RETRY",
        error: "second retry"
      });

      assert.equal(timers.length, 2);
      assert.equal(timers[0]?.cleared, true);

      timers[0]?.callback();
      await Promise.resolve();
      await Promise.resolve();

      const snapshot = await orchestrator.snapshot();
      assert.equal(snapshot.retrying.length, 1);
      assert.equal(snapshot.retrying[0]?.attempt, 2);
      assert.equal(snapshot.retrying[0]?.error, "second retry");
      orchestrator.stop();
    });
  });

  test("retry terminal candidates clean associated workspace and release the claim", async () => {
    await withCapturedTimers(async (timers) => {
      const terminal = makeIssue({ id: "i-terminal-retry", identifier: "SYM-TERMINAL-RETRY", state: "Done" });
      const cleanupCalls: Array<{ identifier: string | null | undefined; workerHost: string | null }> = [];
      const orchestrator = makeOrchestrator({
        tracker: new MutableTracker([terminal]),
        workspaceManager: cleanupWorkspaceManager(cleanupCalls)
      });
      const scheduleRetry = (orchestrator as unknown as RetryScheduler).scheduleIssueRetry.bind(orchestrator);

      scheduleRetry("i-terminal-retry", 1, {
        identifier: "SYM-TERMINAL-RETRY",
        workerHost: "worker-a",
        workspacePath: "/remote/SYM-TERMINAL-RETRY"
      });
      timers.at(-1)?.callback();
      await Promise.resolve();
      await Promise.resolve();

      const snapshot = await orchestrator.snapshot();
      assert.equal(snapshot.retrying.length, 0);
      assert.equal(snapshot.running.length, 0);
      assert.deepEqual(cleanupCalls, [{ identifier: "SYM-TERMINAL-RETRY", workerHost: "worker-a" }]);
      orchestrator.stop();
    });
  });

  test("retry waits and preserves worker metadata when no dispatch slots are available", async () => {
    await withCapturedTimers(async (timers) => {
      const runningIssue = makeIssue({ id: "i-running", identifier: "SYM-RUNNING", state: "Todo" });
      const retryIssue = makeIssue({ id: "i-retry-no-slots", identifier: "SYM-RETRY-NO-SLOTS", state: "Todo" });
      const tracker = new MutableTracker([runningIssue, retryIssue]);
      const orchestrator = makeOrchestrator({
        tracker,
        config: { agent: { max_concurrent_agents: 1 } },
        runner: hangingRunner()
      });
      await orchestrator.runPollCycle();

      const scheduleRetry = (orchestrator as unknown as RetryScheduler).scheduleIssueRetry.bind(orchestrator);
      scheduleRetry("i-retry-no-slots", 1, {
        identifier: "SYM-RETRY-NO-SLOTS",
        workerHost: "worker-b",
        workspacePath: "/remote/SYM-RETRY-NO-SLOTS"
      });
      timers.at(-1)?.callback();
      await Promise.resolve();
      await Promise.resolve();

      const retry = (await orchestrator.snapshot()).retrying[0];
      assert.equal(retry?.issue_id, "i-retry-no-slots");
      assert.equal(retry?.attempt, 2);
      assert.equal(retry?.worker_host, "worker-b");
      assert.equal(retry?.workspace_path, "/remote/SYM-RETRY-NO-SLOTS");
      assert.equal(retry?.error, "no available orchestrator slots");
      orchestrator.stop();
    });
  });

  test("normal worker exit schedules short continuation retry", async () => {
    const tracker = new MutableTracker([makeIssue({ id: "i-normal", identifier: "SYM-NORMAL", state: "Todo" })]);
    const orchestrator = makeOrchestrator({
      tracker,
      runner: {
        run: async () => undefined
      }
    });

    await orchestrator.runPollCycle();
    await eventually(async () => (await orchestrator.snapshot()).retrying.length === 1);
    const retry = (await orchestrator.snapshot()).retrying[0];

    assert.equal(retry?.attempt, 1);
    assert.ok((retry?.due_in_ms ?? 0) <= 1_000);
    orchestrator.stop();
  });

  test("stall timeout restarts running workers with retry backoff", async () => {
    const tracker = new MutableTracker([makeIssue({ id: "i-stall", identifier: "SYM-STALL", state: "Todo" })]);
    const orchestrator = makeOrchestrator({
      tracker,
      config: { codex: { stall_timeout_ms: 1 }, agent: { max_retry_backoff_ms: 30_000 } },
      runner: hangingRunner()
    });

    await orchestrator.runPollCycle();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await orchestrator.runPollCycle();
    const snapshot = await orchestrator.snapshot();

    assert.equal(snapshot.running.length, 0);
    assert.equal(snapshot.retrying.length, 1);
    assert.match(snapshot.retrying[0]?.error ?? "", /stalled/);
    orchestrator.stop();
  });

  test("stop aborts running workers and clears orchestration state", async () => {
    const tracker = new MutableTracker([makeIssue({ id: "i-stop", identifier: "SYM-STOP", state: "Todo" })]);
    const observed = abortObservingRunner();
    const orchestrator = makeOrchestrator({ tracker, runner: observed.runner });

    await orchestrator.runPollCycle();
    orchestrator.stop();
    const snapshot = await orchestrator.snapshot();

    assert.equal(observed.signals[0]?.aborted, true);
    assert.equal(snapshot.running.length, 0);
    assert.equal(snapshot.retrying.length, 0);
  });

  test("tracks cumulative token usage, turn-completed usage, app-server pid, and rate limits", async () => {
    const tracker = new MutableTracker([makeIssue({ id: "i-usage", identifier: "SYM-USAGE", state: "Todo" })]);
    const rateLimits = {
      limit_id: "codex",
      primary: { remaining: 90, limit: 100 },
      secondary: null,
      credits: { has_credits: false, unlimited: false, balance: null }
    };
    const orchestrator = makeOrchestrator({
      tracker,
      runner: emittingHangingRunner([
        {
          event: "session_started",
          session_id: "thread-usage-turn-1",
          timestamp: new Date(),
          codex_app_server_pid: "4242"
        },
        {
          event: "notification",
          timestamp: new Date(),
          payload: {
            method: "codex/event/token_count",
            params: {
              msg: {
                type: "token_count",
                info: {
                  total_token_usage: {
                    input_tokens: "2",
                    output_tokens: 2,
                    total_tokens: 4
                  }
                }
              }
            }
          }
        },
        {
          event: "notification",
          timestamp: new Date(),
          payload: {
            method: "codex/event/token_count",
            params: {
              msg: {
                type: "event_msg",
                payload: {
                  type: "token_count",
                  info: {
                    last_token_usage: {
                      input_tokens: 1,
                      output_tokens: 1,
                      total_tokens: 2
                    },
                    total_token_usage: {
                      prompt_tokens: 10,
                      completion_tokens: 5,
                      total_tokens: 15
                    }
                  },
                  rate_limits: rateLimits
                }
              }
            }
          }
        },
        {
          event: "turn_completed",
          timestamp: new Date(),
          payload: {
            method: "turn/completed",
            usage: {
              input_tokens: "12",
              output_tokens: 6,
              total_tokens: 18
            }
          }
        }
      ])
    });

    await orchestrator.runPollCycle();
    await eventually(async () => (await orchestrator.snapshot()).running[0]?.codex_total_tokens === 18);
    const snapshot = await orchestrator.snapshot();
    const running = snapshot.running[0];

    assert.equal(running?.session_id, "thread-usage-turn-1");
    assert.equal(running?.turn_count, 1);
    assert.equal(running?.codex_app_server_pid, "4242");
    assert.equal(running?.codex_input_tokens, 12);
    assert.equal(running?.codex_output_tokens, 6);
    assert.equal(running?.codex_total_tokens, 18);
    assert.deepEqual(snapshot.rate_limits, rateLimits);
    assert.deepEqual(snapshot.codex_totals, {
      inputTokens: 12,
      outputTokens: 6,
      totalTokens: 18,
      secondsRunning: 0
    });
    orchestrator.stop();
  });
});

class MutableTracker implements TrackerAdapter {
  private issues: Issue[];

  constructor(issues: Issue[]) {
    this.issues = issues;
  }

  setIssues(issues: Issue[]): void {
    this.issues = issues;
  }

  async fetchCandidateIssues(): Promise<Issue[]> {
    return [...this.issues];
  }

  async fetchIssuesByStates(states: string[]): Promise<Issue[]> {
    const wanted = new Set(states.map((state) => state.trim().toLowerCase()));
    return this.issues.filter((issue) => typeof issue.state === "string" && wanted.has(issue.state.trim().toLowerCase()));
  }

  async fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]> {
    const wanted = new Set(issueIds);
    return this.issues.filter((issue) => issue.id !== null && wanted.has(issue.id));
  }

  async createComment(_issueId: string, _body: string): Promise<void> {}

  async updateIssueState(_issueId: string, _stateName: string): Promise<void> {}
}

class RevalidatingTracker implements TrackerAdapter {
  constructor(
    private readonly candidates: Issue[],
    private readonly refreshed: Issue[]
  ) {}

  async fetchCandidateIssues(): Promise<Issue[]> {
    return [...this.candidates];
  }

  async fetchIssuesByStates(_states: string[]): Promise<Issue[]> {
    return [];
  }

  async fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]> {
    const wanted = new Set(issueIds);
    return this.refreshed.filter((issue) => issue.id !== null && wanted.has(issue.id));
  }

  async createComment(_issueId: string, _body: string): Promise<void> {}

  async updateIssueState(_issueId: string, _stateName: string): Promise<void> {}
}

class CandidateFailTracker implements TrackerAdapter {
  async fetchCandidateIssues(): Promise<Issue[]> {
    throw new Error("tracker unavailable");
  }

  async fetchIssuesByStates(_states: string[]): Promise<Issue[]> {
    return [];
  }

  async fetchIssueStatesByIds(_issueIds: string[]): Promise<Issue[]> {
    return [];
  }

  async createComment(_issueId: string, _body: string): Promise<void> {}

  async updateIssueState(_issueId: string, _stateName: string): Promise<void> {}
}

function makeOrchestrator(opts: {
  tracker: TrackerAdapter;
  config?: Record<string, unknown>;
  runner?: Pick<AgentRunner, "run">;
  workspaceManager?: Pick<WorkspaceManager, "removeIssueWorkspaces">;
  logger?: RuntimeLogger;
}): Orchestrator {
  const settings = makeSettings(opts.config);
  return new Orchestrator({
    settings,
    tracker: opts.tracker,
    promptTemplate: "Do {{ issue.identifier }}",
    agentRunnerFactory: () => (opts.runner ?? hangingRunner()) as AgentRunner,
    workspaceManager: (opts.workspaceManager ?? cleanupWorkspaceManager([])) as WorkspaceManager,
    ...(opts.logger === undefined ? {} : { logger: opts.logger })
  });
}

function makeSettings(overrides: Record<string, unknown> = {}): SymphonySettings {
  const base = {
    tracker: {
      kind: "memory",
      active_states: ["Todo"],
      terminal_states: ["Done"]
    },
    polling: { interval_ms: 60_000 },
    workspace: {
      root: path.join(os.tmpdir(), "symphony-node-ts-orchestrator-parity")
    },
    codex: { stall_timeout_ms: 300_000 },
    agent: { max_concurrent_agents: 10, max_retry_backoff_ms: 300_000 }
  };

  return parseConfig(deepMerge(base, overrides), { tmpDir: os.tmpdir() });
}

function hangingRunner(calls?: Issue[]): Pick<AgentRunner, "run"> {
  return {
    run: async (issue: Issue) => {
      calls?.push(issue);
      await new Promise(() => undefined);
    }
  };
}

function emittingHangingRunner(messages: Record<string, unknown>[]): Pick<AgentRunner, "run"> {
  return {
    run: async (_issue, opts = {}) => {
      for (const message of messages) {
        opts.onCodexMessage?.(message);
      }
      await new Promise(() => undefined);
    }
  };
}

function abortObservingRunner(): { runner: Pick<AgentRunner, "run">; signals: AbortSignal[]; abortCount: number } {
  const observed = {
    signals: [] as AbortSignal[],
    abortCount: 0,
    runner: {
      run: async (_issue, opts = {}) => {
        if (opts.signal) {
          observed.signals.push(opts.signal);
          opts.signal.addEventListener(
            "abort",
            () => {
              observed.abortCount += 1;
            },
            { once: true }
          );
        }
        await new Promise(() => undefined);
      }
    } satisfies Pick<AgentRunner, "run">
  };
  return observed;
}

function recordingRunner(calls: Issue[]): Pick<AgentRunner, "run"> {
  return {
    run: async (issue: Issue) => {
      calls.push(issue);
    }
  };
}

function cleanupWorkspaceManager(calls: Array<{ identifier: string | null | undefined; workerHost: string | null }>): Pick<WorkspaceManager, "removeIssueWorkspaces"> {
  return {
    removeIssueWorkspaces: async (identifier: string | null | undefined, workerHost: string | null = null) => {
      calls.push({ identifier, workerHost });
    }
  };
}

function captureLogger(): RuntimeLogger & { entries: Array<{ level: string; message: string; fields: Record<string, unknown> }> } {
  const entries: Array<{ level: string; message: string; fields: Record<string, unknown> }> = [];
  const push = (level: string, message: string, fields: Record<string, unknown>) => {
    entries.push({ level, message, fields });
  };
  return {
    entries,
    debug: (message, fields = {}) => push("debug", message, fields),
    info: (message, fields = {}) => push("info", message, fields),
    warning: (message, fields = {}) => push("warning", message, fields),
    error: (message, fields = {}) => push("error", message, fields)
  };
}

async function withCapturedTimers(run: (timers: CapturedTimer[]) => Promise<void>): Promise<void> {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers: CapturedTimer[] = [];

  globalThis.setTimeout = ((callback: Parameters<typeof setTimeout>[0], delay?: number) => {
    const timer: CapturedTimer = {
      callback: typeof callback === "function" ? () => callback() : () => undefined,
      delayMs: Number(delay ?? 0),
      cleared: false
    };
    timers.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    const timer = handle as unknown as CapturedTimer | undefined;
    if (timer !== undefined && typeof timer === "object" && "cleared" in timer) {
      timer.cleared = true;
    }
  }) as typeof clearTimeout;

  try {
    await run(timers);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    identifier: "SYM-1",
    title: "Example",
    description: "Example description",
    priority: 1,
    state: "Todo",
    branch_name: null,
    url: null,
    assignee_id: null,
    labels: [],
    blocked_by: [],
    assigned_to_worker: true,
    created_at: null,
    updated_at: null,
    ...overrides
  };
}

async function eventually(predicate: () => Promise<boolean>, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("condition was not met before timeout");
}

function deepMerge(left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> {
  const output = { ...left };
  for (const [key, value] of Object.entries(right)) {
    const existing = output[key];
    if (isRecord(existing) && isRecord(value)) {
      output[key] = deepMerge(existing, value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
