import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  StatusDashboard,
  dashboardUrl,
  formatCount,
  formatRateLimits,
  formatRunningSummary,
  formatRuntimeSeconds,
  formatSnapshotContent,
  formatTps,
  humanizeCodexMessage,
  offlineStatusContent,
  rollingTps,
  sanitizeStatusText,
  throttledTps,
  tpsGraph,
  type TokenSample
} from "../src/observability/status-dashboard.js";
import type { OrchestratorSnapshot, RunningSnapshotEntry } from "../src/orchestrator/orchestrator.js";

describe("status dashboard", () => {
  test("sanitizes ANSI and control bytes for terminal status text", () => {
    assert.equal(sanitizeStatusText(`cmd: \x1B[31mRED\x1B[0m\x00 after\nline`), "cmd: RED after line");
  });

  test("humanizes common Codex app-server events", () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["turn/started", { params: { turn: { id: "turn-1" } } }, "turn started (turn-1)"],
      ["turn/completed", { params: { turn: { status: "completed" } } }, "turn completed (completed)"],
      ["turn/diff/updated", { params: { diff: "line1\nline2" } }, "turn diff updated (2 lines)"],
      ["turn/plan/updated", { params: { plan: [{ step: "a" }] } }, "plan updated (1 steps)"],
      [
        "thread/tokenUsage/updated",
        { params: { tokenUsage: { total: { inputTokens: 8, outputTokens: 3, totalTokens: 11 } } } },
        "thread token usage updated (in 8, out 3, total 11)"
      ],
      ["item/started", { params: { item: { id: "item-1234567890abcdef", type: "commandExecution", status: "running" } } }, "item started: command execution (item-1234567, running)"],
      ["item/completed", { params: { item: { type: "fileChange", status: "completed" } } }, "item completed: file change (completed)"],
      ["item/agentMessage/delta", { params: { delta: "hello" } }, "agent message streaming: hello"],
      ["item/commandExecution/requestApproval", { params: { parsedCmd: "git status" } }, "command approval requested (git status)"],
      ["item/fileChange/requestApproval", { params: { fileChangeCount: 2 } }, "file change approval requested (2 files)"],
      ["item/tool/call", { params: { tool: "linear_graphql" } }, "dynamic tool call requested (linear_graphql)"],
      ["item/tool/requestUserInput", { params: { question: "Continue?" } }, "tool requires user input: Continue?"]
    ];

    for (const [method, payload, expected] of cases) {
      assert.match(humanizeCodexMessage({ event: "notification", message: { method, ...payload } }), new RegExp(escapeRegExp(expected)));
    }
  });

  test("humanizes Codex wrapper events with Elixir parity context", () => {
    assert.equal(humanizeCodexMessage(null), "no codex message yet");
    assert.equal(
      humanizeCodexMessage({
        event: "session_started",
        message: { session_id: "thread-1234567890" }
      }),
      "session started (thread-1234567890)"
    );
    assert.equal(
      humanizeCodexMessage({
        event: "turn_input_required",
        message: { reason: "needs operator" }
      }),
      "turn blocked: waiting for user input"
    );
    assert.equal(
      humanizeCodexMessage({
        event: "notification",
        message: {
          method: "codex/event/agent_reasoning",
          params: { msg: { payload: { summaryText: "compare retry paths for Linear polling" } } }
        }
      }),
      "reasoning update: compare retry paths for Linear polling"
    );
    assert.equal(
      humanizeCodexMessage({
        event: "notification",
        message: {
          method: "codex/event/agent_message_delta",
          params: { msg: { payload: { delta: "writing workpad reconciliation update" } } }
        }
      }),
      "agent message streaming: writing workpad reconciliation update"
    );
    assert.equal(
      humanizeCodexMessage({
        event: "notification",
        message: {
          method: "codex/event/mcp_startup_update",
          params: { msg: { server: "linear", status: { state: "ready" } } }
        }
      }),
      "mcp startup: linear ready"
    );
  });

  test("humanizes additional Codex event and method parity variants", () => {
    const cases: Array<[unknown, string]> = [
      [{ event: "session_started", message: {} }, "session started"],
      [{ event: "turn_ended_with_error", message: { reason: { message: "rate limit" } } }, "turn ended with error: rate limit"],
      [{ event: "startup_failed", message: { reason: "missing codex binary" } }, "startup failed: missing codex binary"],
      [{ event: "turn_failed", message: { payload: { method: "turn/failed", params: { error: { message: "boom" } } } } }, "turn failed: boom"],
      [{ event: "turn_cancelled", message: {} }, "turn cancelled"],
      [{ event: "malformed", message: "not json" }, "malformed JSON event from codex"],
      [{ message: { sessionId: "thread-short" } }, "session started (thread-short)"],
      [{ message: { error: { message: "GraphQL failed" } } }, "error: GraphQL failed"],
      [{ event: "notification", message: { method: "thread/started", params: { thread: {} } } }, "thread started"],
      [{ event: "notification", message: { method: "turn/completed", usage: { prompt_tokens: "1", completion_tokens: "2", total: "3" } } }, "turn completed (completed) (in 1, out 2, total 3)"],
      [{ event: "notification", message: { method: "turn/diff/updated", params: {} } }, "turn diff updated"],
      [{ event: "notification", message: { method: "turn/plan/updated", params: { steps: ["a", "b"] } } }, "plan updated (2 steps)"],
      [{ event: "notification", message: { method: "thread/tokenUsage/updated", params: {} } }, "thread token usage updated"],
      [{ event: "notification", message: { method: "item/started", params: {} } }, "item started: item"],
      [{ event: "notification", message: { method: "item/plan/delta", params: { textDelta: "draft plan" } } }, "plan streaming: draft plan"],
      [{ event: "notification", message: { method: "item/commandExecution/outputDelta", params: { outputDelta: "ok" } } }, "command output streaming: ok"],
      [{ event: "notification", message: { method: "item/fileChange/requestApproval", params: {} } }, "file change approval requested"],
      [{ event: "notification", message: { method: "item/tool/requestUserInput", params: {} } }, "tool requires user input"],
      [{ event: "notification", message: { method: "tool/requestUserInput", params: { prompt: "Pick one\nnow" } } }, "tool requires user input: Pick one now"],
      [{ event: "notification", message: { method: "account/rateLimits/updated", params: { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 5 } } } } }, "rate limits updated: primary 25% / 5m"],
      [{ event: "notification", message: { method: "account/rateLimits/updated", params: { rateLimits: { secondary: { usedPercent: 50 } } } } }, "rate limits updated: secondary 50% used"],
      [{ event: "notification", message: { method: "account/chatgptAuthTokens/refresh", params: {} } }, "account auth token refresh requested"],
      [{ event: "notification", message: { method: "custom/method", params: { msg: { type: "rate_limit_notice" } } } }, "custom/method (rate_limit_notice)"]
    ];

    for (const [input, expected] of cases) {
      assert.equal(humanizeCodexMessage(input), expected);
    }
  });

  test("humanizes Codex wrapper event variants", () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["mcp_startup_complete", {}, "mcp startup complete"],
      ["task_started", {}, "task started"],
      ["user_message", {}, "user message received"],
      ["item_started", { params: { msg: { payload: { type: "commandExecution" } } } }, "item started (command execution)"],
      ["item_completed", { params: { msg: { payload: { type: "token_count", info: { total_token_usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } } } } } }, "token count update (in 1, out 2, total 3)"],
      ["agent_message_content_delta", { params: { msg: { payload: { content: "content update" } } } }, "agent message content streaming: content update"],
      ["agent_reasoning_delta", { params: { msg: { text: "thinking aloud" } } }, "reasoning streaming: thinking aloud"],
      ["reasoning_content_delta", { params: { msg: { payload: { textDelta: "reasoning chunk" } } } }, "reasoning content streaming: reasoning chunk"],
      ["agent_reasoning_section_break", {}, "reasoning section break"],
      ["agent_reasoning", { params: { msg: { payload: {} } } }, "reasoning update"],
      ["turn_diff", {}, "turn diff updated"],
      ["exec_command_begin", { params: { msg: { parsed_cmd: ["git", "status"] } } }, "git status"],
      ["exec_command_end", { params: { msg: { exitCode: 2 } } }, "command completed (exit 2)"],
      ["exec_command_end", { params: { msg: {} } }, "command completed"],
      ["exec_command_output_delta", {}, "command output streaming"],
      ["mcp_tool_call_begin", {}, "mcp tool call started"],
      ["mcp_tool_call_end", {}, "mcp tool call completed"],
      ["unknown_event", { params: { msg: { type: "custom" } } }, "unknown_event (custom)"],
      ["another_unknown", {}, "another_unknown"]
    ];

    for (const [suffix, payload, expected] of cases) {
      assert.equal(humanizeCodexMessage({ event: "notification", message: { method: `codex/event/${suffix}`, ...payload } }), expected);
    }
  });

  test("normalizes approval commands and basic formatting helpers", () => {
    assert.equal(
      humanizeCodexMessage({
        event: "notification",
        message: { method: "item/commandExecution/requestApproval", params: { parsedCmd: { command: "git", args: ["status", "--short"] } } }
      }),
      "command approval requested (git status --short)"
    );
    assert.equal(
      humanizeCodexMessage({
        event: "notification",
        message: { method: "item/commandExecution/requestApproval", params: { argv: ["npm", "test"] } }
      }),
      "command approval requested (npm test)"
    );
    assert.equal(
      humanizeCodexMessage({
        event: "notification",
        message: { method: "item/commandExecution/requestApproval", params: {} }
      }),
      "command approval requested"
    );

    assert.equal(formatRuntimeSeconds(75), "1m 15s");
    assert.equal(formatRuntimeSeconds(-1), "0m 0s");
    assert.equal(formatRuntimeSeconds("remote runtime"), "remote runtime");
    assert.equal(formatRuntimeSeconds(null), "0m 0s");
    assert.equal(formatCount(null), "0");
    assert.equal(formatCount(" -1234567 "), "-1,234,567");
    assert.equal(formatCount("not a number"), "not a number");
    assert.equal(formatCount(12.5), "12.5");
  });

  test("humanizes wrapper events and nested payload envelopes", () => {
    assert.equal(
      humanizeCodexMessage({
        event: "tool_call_completed",
        message: { payload: { method: "item/tool/call", params: { name: "linear_graphql" } } }
      }),
      "dynamic tool call completed (linear_graphql)"
    );

    const wrapped = humanizeCodexMessage({
      event: "notification",
      message: {
        payload: {
          method: "turn/completed",
          params: {
            turn: { status: "completed" },
            usage: { input_tokens: "10", output_tokens: 2, total_tokens: 12 }
          }
        }
      }
    });
    assert.match(wrapped, /turn completed/);
    assert.match(wrapped, /in 10/);
  });

  test("formats auto approvals and auto answered tool input", () => {
    assert.match(
      humanizeCodexMessage({
        event: "approval_auto_approved",
        message: {
          payload: { method: "item/commandExecution/requestApproval", params: { parsedCmd: "mix test" } },
          decision: "acceptForSession"
        }
      }),
      /auto-approved/
    );

    assert.match(
      humanizeCodexMessage({
        event: "tool_input_auto_answered",
        message: {
          payload: { method: "item/tool/requestUserInput", params: { question: "Continue?" } },
          answer: "This is a non-interactive session. Operator input is unavailable."
        }
      }),
      /auto-answered/
    );
  });

  test("formats running rows to the requested terminal width", () => {
    const row = formatRunningSummary(
      {
        issue_id: "issue-1",
        identifier: "MT-598",
        state: "running",
        worker_host: null,
        workspace_path: "/tmp/MT-598",
        session_id: "thread-1234567890",
        codex_app_server_pid: "4242",
        codex_input_tokens: 10,
        codex_output_tokens: 2,
        codex_total_tokens: 12,
        turn_count: 1,
        started_at: new Date("2026-05-09T00:00:00.000Z"),
        last_codex_timestamp: new Date("2026-05-09T00:00:01.000Z"),
        last_codex_event: "notification",
        last_codex_message: {
          event: "notification",
          message: {
            method: "turn/completed",
            params: { turn: { status: "completed" } }
          }
        },
        runtime_seconds: 15
      } satisfies RunningSnapshotEntry,
      140
    );

    assert.equal(row.length, 140);
    assert.match(row, /turn completed \(completed\)/);
  });

  test("computes rolling 5-second token throughput", () => {
    assert.equal(rollingTps([], 10_000, 0), 0.0);
    assert.equal(rollingTps([[9_000, 20]], 10_000, 40), 20.0);
    assert.equal(rollingTps([[4_900, 10]], 10_000, 90), 0.0);
    assert.equal(
      rollingTps(
        [
          [9_500, 10],
          [9_000, 40],
          [8_000, 80]
        ],
        10_000,
        95
      ),
      7.5
    );
  });

  test("throttles tps updates to once per second", () => {
    const first = throttledTps(null, null, 10_000, [[9_000, 20]], 40);
    const sameSecond = throttledTps(first.second, first.tps, 10_500, [[9_000, 20]], 200);

    assert.equal(sameSecond.second, first.second);
    assert.equal(sameSecond.tps, first.tps);

    const nextSecond = throttledTps(sameSecond.second, sameSecond.tps, 11_000, [[10_500, 200]], 260);
    assert.equal(nextSecond.second, 11);
    assert.notEqual(nextSecond.tps, sameSecond.tps);
  });

  test("formats tps with truncation and grouped thousands", () => {
    assert.equal(formatTps(1_842.9), "1,842");
  });

  test("renders 10-minute TPS graph snapshot for steady throughput", () => {
    const nowMs = 600_000;
    const currentTokens = 6_000;
    const samples: TokenSample[] = [];
    for (let timestamp = 575_000; timestamp >= 0; timestamp -= 25_000) {
      samples.push([timestamp, Math.trunc(timestamp / 100)]);
    }

    assert.equal(tpsGraph(samples, nowMs, currentTokens), "████████████████████████");
  });

  test("renders 10-minute TPS graph snapshot for ramping throughput", () => {
    const nowMs = 600_000;
    const ratesPerBucket = Array.from({ length: 24 }, (_, index) => (index + 1) * 2);
    const { currentTokens, samples } = graphSamplesFromRates(ratesPerBucket);

    assert.equal(tpsGraph(samples, nowMs, currentTokens), "▁▂▂▂▃▃▃▃▄▄▄▅▅▅▆▆▆▆▇▇▇██▅");
  });

  test("keeps historical TPS bars stable within the active bucket", () => {
    const nowMs = 600_000;
    const currentTokens = 74_400;
    const nextCurrentTokens = currentTokens + 120;
    const samples = graphSamplesForStabilityTest(nowMs);

    const graphAtNow = tpsGraph(samples, nowMs, currentTokens);
    const graphNextSecond = tpsGraph(samples, nowMs + 1_000, nextCurrentTokens);
    const graphAtNowChars = Array.from(graphAtNow);
    const graphNextSecondChars = Array.from(graphNextSecond);
    let historicalChanges = 0;
    for (let index = 0; index < 23; index += 1) {
      if (graphAtNowChars[index] !== graphNextSecondChars[index]) {
        historicalChanges += 1;
      }
    }

    assert.equal(historicalChanges, 0);
  });

  test("formats dashboard URLs with bound ports and wildcard hosts", () => {
    assert.equal(dashboardUrl("0.0.0.0", 0, 43_123), "http://127.0.0.1:43123/");
    assert.equal(dashboardUrl("", 4_000), "http://127.0.0.1:4000/");
    assert.equal(dashboardUrl("[::]", 4_000), "http://127.0.0.1:4000/");
    assert.equal(dashboardUrl("[::1]", 4_000), "http://[::1]:4000/");
    assert.equal(dashboardUrl("::1", 4_000), "http://[::1]:4000/");
    assert.equal(dashboardUrl("127.0.0.1", null), null);
    assert.equal(dashboardUrl("127.0.0.1", -1), null);
  });

  test("formats rate limit summaries", () => {
    assert.equal(
      formatRateLimits({
        limit_id: "paid",
        primary: { remaining: 1_000, limit: 2_000, reset_in_seconds: 30 },
        secondary: {},
        credits: { has_credits: true, balance: 12.5 }
      }),
      "paid | primary 1,000/2,000 reset 30s | secondary n/a | credits 12.50"
    );
    assert.equal(formatRateLimits(null), "unavailable");
    assert.equal(formatRateLimits("temporary outage"), "temporary outage");
    assert.equal(
      formatRateLimits({
        limitName: "free",
        primary: { remaining: 100 },
        secondary: { limit: 500, resetAt: "2026-05-10T00:00:00Z" },
        credits: { unlimited: true }
      }),
      "free | primary remaining 100 | secondary limit 500 reset 2026-05-10T00:00:00Z | credits unlimited"
    );
    assert.equal(
      formatRateLimits({
        limitId: "trial",
        primary: { custom: "unknown bucket shape" },
        secondary: null,
        credits: { hasCredits: true }
      }),
      'trial | primary {"custom":"unknown bucket shape"} | secondary n/a | credits available'
    );
  });

  test("formats full idle snapshot content", () => {
    const rendered = formatSnapshotContent(
      {
        running: [],
        retrying: [],
        codex_totals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, secondsRunning: 0 },
        rate_limits: null,
        polling: { checking: false, next_poll_in_ms: null, poll_interval_ms: 30_000 }
      } satisfies OrchestratorSnapshot,
      { tps: 0, maxAgents: 10, projectSlug: "project" }
    );

    assert.match(rendered, /╭─ SYMPHONY STATUS/);
    assert.match(rendered, /│ Agents: 0\/10/);
    assert.match(rendered, /│ Throughput: 0 tps/);
    assert.match(rendered, /│ Tokens: in 0 \| out 0 \| total 0/);
    assert.match(rendered, /https:\/\/linear\.app\/project\/project\/issues/);
    assert.match(rendered, /No active agents\r?\n│\r?\n├─ Backoff queue/);
    assert.equal(rendered.split("\n").at(-1), "╰─");
  });

  test("formats unavailable, running, retrying, and checking snapshot variants", () => {
    const unavailable = formatSnapshotContent(null, {
      tps: 12.7,
      projectSlug: "project",
      dashboardUrl: "http://127.0.0.1:4000/"
    });
    assert.match(unavailable, /Orchestrator snapshot unavailable/);
    assert.match(unavailable, /Throughput: 12 tps/);
    assert.match(unavailable, /Dashboard: http:\/\/127\.0\.0\.1:4000\//);
    assert.match(unavailable, /Next refresh: n\/a/);

    const rendered = formatSnapshotContent(
      {
        running: [
          runningEntry({ identifier: "MT-200", state: "In Progress", session_id: "thread-abcdef123456", codex_total_tokens: 12_345 }),
          runningEntry({ identifier: "MT-100", state: "Todo", last_codex_message: { event: "tool_call_failed", message: { payload: { method: "item/tool/call", params: { name: "linear_graphql" } } } } })
        ],
        retrying: [
          {
            issue_id: "",
            identifier: "MT-300",
            worker_host: null,
            workspace_path: "/tmp/MT-300",
            attempt: 2,
            due_in_ms: 1_234,
            error: "boom\\nwith details"
          }
        ],
        codex_totals: { inputTokens: 1_000, outputTokens: 2_000, totalTokens: 3_000, secondsRunning: 75 },
        rate_limits: { limit_id: "paid", primary: { usedPercent: 10 }, secondary: { usedPercent: 20, windowDurationMins: 1 } },
        polling: { "checking?": true, checking: false, next_poll_in_ms: 10_000, poll_interval_ms: 30_000 } as any
      },
      { tps: 99.9, maxAgents: 2, terminalColumns: 132 }
    );

    assert.match(rendered, /Agents: 2\/2/);
    assert.match(rendered, /Runtime: 1m 15s/);
    assert.match(rendered, /Tokens: in 1,000 \| out 2,000 \| total 3,000/);
    assert.match(rendered, /Next refresh: checking now/);
    assert.match(rendered, /MT-100[\s\S]*MT-200/);
    assert.match(rendered, /dynamic tool call failed \(linear_graphql\)/);
    assert.match(rendered, /MT-300 attempt=2 in 1\.234s error=boom with details/);
  });

  test("renders offline status content", () => {
    assert.equal(offlineStatusContent(), ["╭─ SYMPHONY STATUS", "│ app_status=offline", "╰─"].join("\n"));
  });

  test("runtime dashboard isolates snapshot and render failures", async () => {
    const rendered: string[] = [];
    let renderAttempts = 0;
    const dashboard = new StatusDashboard({
      orchestrator: {
        snapshot: async () => {
          throw new Error("snapshot unavailable");
        }
      },
      render: (content) => {
        renderAttempts += 1;
        if (renderAttempts === 1) {
          throw new Error("terminal closed");
        }
        rendered.push(content);
      },
      renderIntervalMs: 0
    });

    await dashboard.refresh(undefined, 0);
    await dashboard.refresh(undefined, 1_000);
    assert.equal(renderAttempts, 2);
    assert.match(rendered[0] ?? "", /Orchestrator snapshot unavailable/);

    dashboard.updateRuntimeConfig({ enabled: false });
    await dashboard.refresh(snapshotWithTotals(10), 2_000);
    assert.equal(rendered.length, 1);

    dashboard.updateRuntimeConfig({ enabled: true, refreshMs: 5, renderIntervalMs: 0 });
    await dashboard.refresh(snapshotWithTotals(20), 3_000);
    assert.equal(rendered.length, 2);
    assert.match(rendered[1] ?? "", /total 20/);
    dashboard.stop();
  });

  test("runtime dashboard ignores disabled notifications and catches offline render failures", async () => {
    let snapshotCalls = 0;
    const dashboard = new StatusDashboard({
      enabled: false,
      orchestrator: {
        snapshot: async () => {
          snapshotCalls += 1;
          return snapshotWithTotals(1);
        }
      },
      render: () => {
        throw new Error("render failed");
      }
    });

    dashboard.notifyUpdate();
    await dashboard.refresh(undefined, 0);
    await dashboard.renderOfflineStatus();

    assert.equal(snapshotCalls, 0);
    dashboard.stop();
  });

  test("runtime dashboard start and stop are idempotent around scheduled ticks", async () => {
    let snapshotCalls = 0;
    const renders: string[] = [];
    const dashboard = new StatusDashboard({
      enabled: false,
      refreshMs: 1,
      renderIntervalMs: 0,
      orchestrator: {
        snapshot: async () => {
          snapshotCalls += 1;
          return snapshotWithTotals(snapshotCalls);
        }
      },
      render: (content) => {
        renders.push(content);
      }
    });

    dashboard.start();
    await wait(5);
    assert.equal(snapshotCalls, 0);

    dashboard.setEnabled(true);
    dashboard.start();
    dashboard.start();
    await wait(10);
    dashboard.setEnabled(false);
    dashboard.stop();

    assert.equal(snapshotCalls > 0, true);
    assert.equal(renders.some((content) => content.includes("SYMPHONY STATUS")), true);
  });

  test("runtime dashboard tracks token samples and rolling throughput", async () => {
    const renders: string[] = [];
    const dashboard = new StatusDashboard({
      render: (content) => renders.push(content),
      maxAgents: 10,
      projectSlug: "project"
    });

    await dashboard.refresh(snapshotWithTotals(20), 9_000);
    await dashboard.refresh(snapshotWithTotals(40), 10_000);

    assert.equal(renders.length, 2);
    assert.match(renders[1] ?? "", /│ Throughput: 20 tps/);
    assert.match(renders[1] ?? "", /│ Tokens: in 40 \| out 0 \| total 40/);
    dashboard.stop();
  });

  test("runtime dashboard coalesces rapid updates to one render per interval", async () => {
    const renders: string[] = [];
    const dashboard = new StatusDashboard({
      render: (content) => renders.push(content),
      renderIntervalMs: 16,
      maxAgents: 10
    });

    await dashboard.refresh(snapshotWithTotals(1), 0);
    await dashboard.refresh(snapshotWithTotals(2), 1);
    await dashboard.refresh(snapshotWithTotals(3), 2);

    assert.equal(renders.length, 1);
    await dashboard.flushPending(17);

    assert.equal(renders.length, 2);
    assert.match(renders[1] ?? "", /total 3/);
    dashboard.stop();
  });
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function graphSamplesFromRates(ratesPerBucket: number[]): { currentTokens: number; samples: TokenSample[] } {
  const bucketMs = 25_000;
  let timestamp = 0;
  let tokens = 0;
  const samples: TokenSample[] = [];

  for (const rate of ratesPerBucket) {
    const nextTimestamp = timestamp + bucketMs;
    const nextTokens = tokens + Math.trunc((rate * bucketMs) / 1_000);
    samples.unshift([timestamp, tokens]);
    timestamp = nextTimestamp;
    tokens = nextTokens;
  }

  return { currentTokens: tokens, samples: [[timestamp, tokens], ...samples] };
}

function graphSamplesForStabilityTest(nowMs: number): TokenSample[] {
  const ratesPerBucket = Array.from({ length: 24 }, (_, index) => (index + 1) * 5);
  const bucketMs = 25_000;
  let tokens = 0;
  const samples: TokenSample[] = [];

  for (let timestamp = 0; timestamp <= nowMs - 1_000; timestamp += 1_000) {
    const bucketIndex = Math.min(Math.trunc(Math.max(timestamp, 0) / bucketMs), 23);
    tokens += ratesPerBucket[bucketIndex] ?? 0;
    samples.unshift([timestamp, tokens]);
  }

  return samples;
}

function snapshotWithTotals(totalTokens: number): OrchestratorSnapshot {
  return {
    running: [],
    retrying: [],
    codex_totals: { inputTokens: totalTokens, outputTokens: 0, totalTokens, secondsRunning: 0 },
    rate_limits: null,
    polling: { checking: false, next_poll_in_ms: null, poll_interval_ms: 30_000 }
  };
}

function runningEntry(overrides: Partial<RunningSnapshotEntry> = {}): RunningSnapshotEntry {
  return {
    issue_id: "issue-1",
    identifier: "MT-1",
    state: "Todo",
    worker_host: null,
    workspace_path: "/tmp/MT-1",
    session_id: "thread-1234567890",
    codex_app_server_pid: "4242",
    codex_input_tokens: 10,
    codex_output_tokens: 2,
    codex_total_tokens: 12,
    turn_count: 1,
    started_at: new Date("2026-05-09T00:00:00.000Z"),
    last_codex_timestamp: new Date("2026-05-09T00:00:01.000Z"),
    last_codex_event: "notification",
    last_codex_message: {
      event: "notification",
      message: {
        method: "turn/completed",
        params: { turn: { status: "completed" } }
      }
    },
    runtime_seconds: 15,
    ...overrides
  };
}
