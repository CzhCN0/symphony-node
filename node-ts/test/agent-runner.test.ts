import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { AgentRunner } from "../src/agent-runner.js";
import type { CodexAppServer, CodexSession, RunTurnOptions } from "../src/codex/app-server.js";
import { parseConfig, type SymphonySettings } from "../src/config/schema.js";
import type { Issue } from "../src/domain.js";
import type { RuntimeLogger } from "../src/log-file.js";
import type { TrackerAdapter } from "../src/tracker/tracker.js";
import type { WorkspaceManager } from "../src/workspace.js";

describe("agent runner", () => {
  test("continues active issues and stops when the issue leaves an active state", async () => {
    const issue = makeIssue({ id: "i-continue", identifier: "SYM-CONTINUE", state: "Todo" });
    const tracker = new SequenceTracker([
      makeIssue({ ...issue, state: "Todo" }),
      makeIssue({ ...issue, state: "Done" })
    ]);
    const appServer = fakeAppServer();
    const hooks: string[] = [];
    const messages: Record<string, unknown>[] = [];
    const runner = makeRunner({
      tracker,
      appServer: appServer.server,
      workspaceManager: fakeWorkspaceManager(hooks)
    });

    await runner.run(issue, { attempt: 2, maxTurns: 3, onCodexMessage: (message) => messages.push(message) });

    assert.equal(appServer.prompts.length, 2);
    assert.match(appServer.prompts[0] ?? "", /SYM-CONTINUE attempt=2/);
    assert.match(appServer.prompts[1] ?? "", /Continuation guidance/);
    assert.match(appServer.prompts[1] ?? "", /#2 of 3/);
    assert.deepEqual(messages[0], {
      event: "worker_runtime_info",
      worker_host: null,
      workspace_path: path.join(os.tmpdir(), "symphony-agent-runner-workspace"),
      timestamp: messages[0]?.timestamp
    });
    assert.deepEqual(hooks, ["create", "before_run", "after_run"]);
    assert.equal(appServer.stopCount, 1);
  });

  test("stops at max turns even if the issue remains active", async () => {
    const issue = makeIssue({ id: "i-max", identifier: "SYM-MAX", state: "Todo" });
    const tracker = new SequenceTracker([
      makeIssue({ ...issue, state: "Todo" }),
      makeIssue({ ...issue, state: "Todo" }),
      makeIssue({ ...issue, state: "Todo" })
    ]);
    const appServer = fakeAppServer();
    const runner = makeRunner({ tracker, appServer: appServer.server });

    await runner.run(issue, { maxTurns: 2 });

    assert.equal(appServer.prompts.length, 2);
    assert.match(appServer.prompts[1] ?? "", /#2 of 2/);
    assert.equal(appServer.stopCount, 1);
  });

  test("stops after one turn when the issue has no tracker id", async () => {
    const issue = makeIssue({ id: null, identifier: "SYM-NO-ID", state: "Todo" });
    const tracker = new CountingTracker([]);
    const appServer = fakeAppServer();
    const runner = makeRunner({ tracker, appServer: appServer.server });

    await runner.run(issue, { maxTurns: 3 });

    assert.equal(appServer.prompts.length, 1);
    assert.equal(tracker.fetchIssueStatesByIdsCount, 0);
    assert.equal(appServer.stopCount, 1);
  });

  test("stops continuation when tracker no longer returns the issue", async () => {
    const issue = makeIssue({ id: "i-missing", identifier: "SYM-MISSING", state: "Todo" });
    const tracker = new CountingTracker([]);
    const appServer = fakeAppServer();
    const runner = makeRunner({ tracker, appServer: appServer.server });

    await runner.run(issue, { maxTurns: 3 });

    assert.equal(appServer.prompts.length, 1);
    assert.equal(tracker.fetchIssueStatesByIdsCount, 1);
    assert.equal(appServer.stopCount, 1);
  });

  test("cleans up Codex session and runs after_run when issue state refresh fails", async () => {
    const issue = makeIssue({ id: "i-refresh-fails", identifier: "SYM-REFRESH-FAILS", state: "Todo" });
    const appServer = fakeAppServer();
    const hooks: string[] = [];
    const tracker = new ThrowingRefreshTracker(new Error("linear_down"));
    const runner = makeRunner({
      tracker,
      appServer: appServer.server,
      workspaceManager: fakeWorkspaceManager(hooks)
    });

    await assert.rejects(runner.run(issue), /issue_state_refresh_failed:Error: linear_down/);

    assert.equal(appServer.prompts.length, 1);
    assert.equal(appServer.stopCount, 1);
    assert.deepEqual(hooks, ["create", "before_run", "after_run"]);
  });

  test("passes abort signals through to Codex turns", async () => {
    const issue = makeIssue({ id: "i-abort", identifier: "SYM-ABORT", state: "Todo" });
    const tracker = new SequenceTracker([makeIssue({ ...issue, state: "Done" })]);
    const appServer = fakeAppServer();
    const controller = new AbortController();
    const runner = makeRunner({ tracker, appServer: appServer.server });

    await runner.run(issue, { signal: controller.signal });

    assert.equal(appServer.turnSignals[0], controller.signal);
  });

  test("surfaces ssh startup failures without hopping to another host", async () => {
    const issue = makeIssue({ id: "i-ssh", identifier: "SYM-SSH", state: "Todo" });
    const tracker = new SequenceTracker([makeIssue({ ...issue, state: "Done" })]);
    const hooks: string[] = [];
    const startHosts: Array<string | null | undefined> = [];
    const runner = makeRunner({
      tracker,
      settings: makeSettings({
        worker: { ssh_hosts: ["worker-a", "worker-b"] }
      }),
      workspaceManager: fakeWorkspaceManager(hooks),
      appServer: {
        startSession: async (_workspace: string, opts: { workerHost?: string | null } = {}) => {
          startHosts.push(opts.workerHost);
          throw new Error("ssh_start_failed:worker-a");
        },
        runTurn: async () => ({ result: "unreachable" }),
        stopSession: () => {
          throw new Error("stopSession should not be called when startSession fails");
        }
      } as unknown as CodexAppServer
    });

    await assert.rejects(runner.run(issue), /ssh_start_failed:worker-a/);

    assert.deepEqual(startHosts, ["worker-a"]);
    assert.deepEqual(hooks, ["create", "before_run", "after_run"]);
  });

  test("selects configured and preferred worker hosts for workspace and Codex startup", async () => {
    const issue = makeIssue({ id: "i-worker-host", identifier: "SYM-WORKER-HOST", state: "Todo" });
    const tracker = new SequenceTracker([makeIssue({ ...issue, state: "Done" })]);
    const defaultHosts: Array<string | null | undefined> = [];
    const defaultHooks: string[] = [];
    const defaultRunner = makeRunner({
      tracker,
      settings: makeSettings({ worker: { ssh_hosts: ["worker-a", "worker-b"] } }),
      workspaceManager: fakeWorkspaceManager(defaultHooks, defaultHosts),
      appServer: fakeAppServer(defaultHosts).server
    });

    await defaultRunner.run(issue);
    assert.deepEqual(defaultHosts, ["worker-a", "worker-a"]);

    const preferredTracker = new SequenceTracker([makeIssue({ ...issue, state: "Done" })]);
    const preferredHosts: Array<string | null | undefined> = [];
    const preferredRunner = makeRunner({
      tracker: preferredTracker,
      settings: makeSettings({ worker: { ssh_hosts: ["worker-a", "worker-b"] } }),
      workspaceManager: fakeWorkspaceManager([], preferredHosts),
      appServer: fakeAppServer(preferredHosts).server
    });

    await preferredRunner.run(issue, { workerHost: "worker-b" });
    assert.deepEqual(preferredHosts, ["worker-b", "worker-b"]);
  });

  test("cleans up Codex sessions and hooks when a turn fails", async () => {
    const issue = makeIssue({ id: "i-turn-fails", identifier: "SYM-TURN-FAILS", state: "Todo" });
    const hooks: string[] = [];
    const appServer = fakeAppServer();
    appServer.failTurn = new Error("codex_turn_failed");
    const runner = makeRunner({
      tracker: new SequenceTracker([makeIssue({ ...issue, state: "Todo" })]),
      appServer: appServer.server,
      workspaceManager: fakeWorkspaceManager(hooks)
    });

    await assert.rejects(runner.run(issue), /codex_turn_failed/);

    assert.equal(appServer.stopCount, 1);
    assert.deepEqual(hooks, ["create", "before_run", "after_run"]);
  });

  test("honors aborts before workspace creation and isolates logger failures", async () => {
    const issue = makeIssue({ id: "i-aborted", identifier: "SYM-ABORTED", state: "Todo" });
    const controller = new AbortController();
    controller.abort("operator_cancelled");
    const hooks: string[] = [];
    const runner = makeRunner({
      tracker: new CountingTracker([]),
      appServer: fakeAppServer().server,
      workspaceManager: fakeWorkspaceManager(hooks)
    });

    await assert.rejects(runner.run(issue, { signal: controller.signal }), /aborted:operator_cancelled/);
    assert.deepEqual(hooks, []);

    const loggerRunner = makeRunner({
      tracker: new SequenceTracker([makeIssue({ ...issue, state: "Done" })]),
      appServer: fakeAppServer().server,
      logger: throwingLogger()
    });
    await loggerRunner.run(issue);
  });

  test("continues issues whose active state differs only by case and whitespace", async () => {
    const issue = makeIssue({ id: "i-state-case", identifier: "SYM-STATE-CASE", state: "Todo" });
    const tracker = new SequenceTracker([
      makeIssue({ ...issue, state: " in progress " }),
      makeIssue({ ...issue, state: "Done" })
    ]);
    const appServer = fakeAppServer();
    const runner = makeRunner({
      tracker,
      settings: makeSettings({ tracker: { active_states: ["Todo", "In Progress"], terminal_states: ["Done"] } }),
      appServer: appServer.server
    });

    await runner.run(issue, { maxTurns: 3 });

    assert.equal(appServer.prompts.length, 2);
  });

  test("logs agent lifecycle with issue and session context", async () => {
    const issue = makeIssue({ id: "i-log", identifier: "SYM-LOG", state: "Todo" });
    const tracker = new SequenceTracker([makeIssue({ ...issue, state: "Done" })]);
    const appServer = fakeAppServer();
    const logger = captureLogger();
    const runner = makeRunner({ tracker, appServer: appServer.server, logger });

    await runner.run(issue, { attempt: 2 });

    assert.equal(logger.entries.some((entry) => entry.level === "info" && entry.message === "Starting agent run"), true);
    assert.deepEqual(
      logger.entries.find((entry) => entry.message === "Completed Codex turn")?.fields,
      {
        issue_id: "i-log",
        issue_identifier: "SYM-LOG",
        session_id: "thread-fake-turn-fake",
        workspace: path.join(os.tmpdir(), "symphony-agent-runner-workspace"),
        turn: "1/3"
      }
    );
    assert.equal(logger.entries.some((entry) => entry.level === "info" && entry.message === "Completed agent run"), true);
  });
});

class SequenceTracker implements TrackerAdapter {
  private readonly states: Issue[];
  private index = 0;

  constructor(states: Issue[]) {
    this.states = states;
  }

  async fetchCandidateIssues(): Promise<Issue[]> {
    return [];
  }

  async fetchIssuesByStates(_states: string[]): Promise<Issue[]> {
    return [];
  }

  async fetchIssueStatesByIds(_issueIds: string[]): Promise<Issue[]> {
    const issue = this.states[Math.min(this.index, this.states.length - 1)];
    this.index += 1;
    return issue === undefined ? [] : [issue];
  }

  async createComment(_issueId: string, _body: string): Promise<void> {}

  async updateIssueState(_issueId: string, _stateName: string): Promise<void> {}
}

class CountingTracker implements TrackerAdapter {
  fetchIssueStatesByIdsCount = 0;
  private readonly states: Issue[];

  constructor(states: Issue[]) {
    this.states = states;
  }

  async fetchCandidateIssues(): Promise<Issue[]> {
    return [];
  }

  async fetchIssuesByStates(_states: string[]): Promise<Issue[]> {
    return [];
  }

  async fetchIssueStatesByIds(_issueIds: string[]): Promise<Issue[]> {
    this.fetchIssueStatesByIdsCount += 1;
    return this.states;
  }

  async createComment(_issueId: string, _body: string): Promise<void> {}

  async updateIssueState(_issueId: string, _stateName: string): Promise<void> {}
}

class ThrowingRefreshTracker implements TrackerAdapter {
  constructor(private readonly error: Error) {}

  async fetchCandidateIssues(): Promise<Issue[]> {
    return [];
  }

  async fetchIssuesByStates(_states: string[]): Promise<Issue[]> {
    return [];
  }

  async fetchIssueStatesByIds(_issueIds: string[]): Promise<Issue[]> {
    throw this.error;
  }

  async createComment(_issueId: string, _body: string): Promise<void> {}

  async updateIssueState(_issueId: string, _stateName: string): Promise<void> {}
}

function makeRunner(opts: {
  tracker: TrackerAdapter;
  appServer: CodexAppServer;
  workspaceManager?: WorkspaceManager;
  settings?: SymphonySettings;
  logger?: RuntimeLogger;
}): AgentRunner {
  const settings = opts.settings ?? makeSettings();
  return new AgentRunner({
    settings,
    tracker: opts.tracker,
    promptTemplate: "{{ issue.identifier }} attempt={{ attempt }}",
    appServer: opts.appServer,
    workspaceManager: opts.workspaceManager ?? fakeWorkspaceManager([]),
    ...(opts.logger === undefined ? {} : { logger: opts.logger })
  });
}

function fakeAppServer(startHosts?: Array<string | null | undefined>): {
  server: CodexAppServer;
  prompts: string[];
  turnSignals: Array<AbortSignal | undefined>;
  stopCount: number;
  failTurn: Error | null;
} {
  const fake = {
    prompts: [] as string[],
    turnSignals: [] as Array<AbortSignal | undefined>,
    stopCount: 0,
    failTurn: null as Error | null,
    server: {
      startSession: async (_workspace: string, opts: { workerHost?: string | null } = {}): Promise<CodexSession> => {
        startHosts?.push(opts.workerHost);
        return { id: "session" } as unknown as CodexSession;
      },
      runTurn: async (_session: CodexSession, prompt: string, _issue: Issue, opts: RunTurnOptions = {}) => {
        if (fake.failTurn !== null) {
          throw fake.failTurn;
        }
        fake.prompts.push(prompt);
        fake.turnSignals.push(opts.signal);
        return { result: "ok", session_id: "thread-fake-turn-fake" };
      },
      stopSession: (_session: CodexSession) => {
        fake.stopCount += 1;
      }
    } as unknown as CodexAppServer
  };
  return fake;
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

function throwingLogger(): RuntimeLogger {
  return {
    debug: () => {
      throw new Error("logger down");
    },
    info: () => {
      throw new Error("logger down");
    },
    warning: () => {
      throw new Error("logger down");
    },
    error: () => {
      throw new Error("logger down");
    }
  };
}

function fakeWorkspaceManager(hooks: string[], workerHosts?: Array<string | null | undefined>): WorkspaceManager {
  return {
    createForIssue: async (_issue: Issue | string | null, workerHost?: string | null) => {
      hooks.push("create");
      workerHosts?.push(workerHost);
      return path.join(os.tmpdir(), "symphony-agent-runner-workspace");
    },
    runBeforeRunHook: async () => {
      hooks.push("before_run");
    },
    runAfterRunHook: async () => {
      hooks.push("after_run");
    }
  } as unknown as WorkspaceManager;
}

function makeSettings(overrides: Record<string, unknown> = {}): SymphonySettings {
  return parseConfig(
    deepMerge(
      {
        tracker: { kind: "memory", active_states: ["Todo"], terminal_states: ["Done"] },
        workspace: { root: path.join(os.tmpdir(), "symphony-agent-runner-root") },
        agent: { max_turns: 3 }
      },
      overrides
    ),
    { tmpDir: os.tmpdir() }
  );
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
