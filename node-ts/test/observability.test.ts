import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ObservabilityHttpServer } from "../src/observability/http-server.js";
import type { OrchestratorSnapshot } from "../src/orchestrator/orchestrator.js";
import { issuePayload, refreshPayload, snapshotForStatus, statePayload, type ObservableOrchestrator } from "../src/observability/presenter.js";

describe("observability http api", () => {
  test("serves state, issue details, refresh, and error envelopes", async () => {
    const orchestrator = fakeOrchestrator();
    const server = new ObservabilityHttpServer({ orchestrator: orchestrator.server, port: 0 });
    const port = await server.start();
    const base = `http://127.0.0.1:${port}`;

    try {
      const state = await getJson(`${base}/api/v1/state`);
      assert.equal(state.status, 200);
      assert.equal(state.body.counts.running, 1);
      assert.equal(state.body.running[0].issue_identifier, "MT-HTTP");
      assert.equal(state.body.running[0].last_message, "turn completed (completed)");
      assert.equal(state.body.running[0].started_at, "2026-05-07T00:00:00Z");
      assert.deepEqual(state.body.codex_totals, {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        seconds_running: 4
      });

      const runningIssue = await getJson(`${base}/api/v1/MT-HTTP`);
      assert.equal(runningIssue.status, 200);
      assert.equal(runningIssue.body.status, "running");
      assert.equal(runningIssue.body.workspace.path, "/tmp/MT-HTTP");
      assert.equal(runningIssue.body.running.last_message, "turn completed (completed)");
      assert.equal(runningIssue.body.recent_events[0].message, "turn completed (completed)");

      const retryIssue = await getJson(`${base}/api/v1/MT-RETRY`);
      assert.equal(retryIssue.status, 200);
      assert.equal(retryIssue.body.status, "retrying");
      assert.equal(retryIssue.body.last_error, "no available orchestrator slots");

      const missing = await getJson(`${base}/api/v1/MT-MISSING`);
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, "issue_not_found");

      const refresh = await postJson(`${base}/api/v1/refresh`);
      assert.equal(refresh.status, 202);
      assert.equal(refresh.body.queued, true);
      assert.equal(refresh.body.requested_at, "2026-05-07T00:00:03Z");
      assert.equal(orchestrator.refreshCount, 1);

      const badMethod = await getJson(`${base}/api/v1/refresh`);
      assert.equal(badMethod.status, 405);
      assert.equal(badMethod.body.error.code, "method_not_allowed");

      const notFound = await getJson(`${base}/missing`);
      assert.equal(notFound.status, 404);
      assert.equal(notFound.body.error.code, "not_found");

      const dashboard = await getText(`${base}/`);
      assert.equal(dashboard.status, 200);
      assert.match(dashboard.body, /data-dashboard/);
      assert.match(dashboard.body, /Running sessions/);
      assert.match(dashboard.body, /\/api\/v1\/state/);
    } finally {
      await server.stop();
    }
  });
});

describe("observability presenter", () => {
  test("reports snapshot failures without throwing", async () => {
    const payload = await statePayload({
      snapshot: async () => {
        throw new Error("snapshot failed");
      },
      requestRefresh: async () => ({
        queued: true as const,
        coalesced: false,
        requested_at: new Date("2026-05-07T00:00:00.000Z"),
        operations: []
      })
    });

    assert.equal((payload.error as any).code, "snapshot_unavailable");
    assert.match(String(payload.generated_at), /T/);
  });

  test("formats issue and refresh payloads with empty recent events", async () => {
    const snapshot: OrchestratorSnapshot = {
      running: [
        {
          issue_id: "issue-running-empty",
          identifier: "MT-EMPTY-EVENT",
          state: "Todo",
          worker_host: "worker-1",
          workspace_path: "/tmp/MT-EMPTY-EVENT",
          session_id: "thread-empty",
          codex_app_server_pid: null,
          codex_input_tokens: 0,
          codex_output_tokens: 0,
          codex_total_tokens: 0,
          turn_count: 0,
          started_at: new Date("2026-05-07T00:00:00.000Z"),
          last_codex_timestamp: null,
          last_codex_message: null,
          last_codex_event: null,
          runtime_seconds: 0
        }
      ],
      retrying: [],
      codex_totals: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        secondsRunning: 0
      },
      rate_limits: null,
      polling: {
        checking: false,
        next_poll_in_ms: null,
        poll_interval_ms: 60_000
      }
    };
    const orchestrator: ObservableOrchestrator = {
      snapshot: async () => snapshot,
      requestRefresh: async () => ({
        queued: true as const,
        coalesced: true,
        requested_at: new Date("2026-05-07T00:00:03.000Z"),
        operations: ["poll"]
      })
    };

    const issue = await issuePayload("MT-EMPTY-EVENT", orchestrator);
    assert.equal(issue.ok, true);
    assert.deepEqual(issue.ok ? issue.payload.recent_events : null, []);
    assert.equal(issue.ok ? (issue.payload.running as any).last_message : null, null);

    assert.deepEqual(await refreshPayload(orchestrator), {
      queued: true,
      coalesced: true,
      requested_at: "2026-05-07T00:00:03Z",
      operations: ["poll"]
    });
    assert.match(snapshotForStatus(snapshot), /SYMPHONY STATUS/);
  });
});

function fakeOrchestrator(): { server: ObservableOrchestrator; refreshCount: number } {
  const state = {
    refreshCount: 0,
    server: {
      snapshot: async (): Promise<OrchestratorSnapshot> => ({
        running: [
          {
            issue_id: "issue-running",
            identifier: "MT-HTTP",
            state: "In Progress",
            worker_host: null,
            workspace_path: "/tmp/MT-HTTP",
            session_id: "thread-turn",
            codex_app_server_pid: "123",
            codex_input_tokens: 10,
            codex_output_tokens: 5,
            codex_total_tokens: 15,
            turn_count: 2,
            started_at: new Date("2026-05-07T00:00:00.000Z"),
            last_codex_timestamp: new Date("2026-05-07T00:00:02.000Z"),
            last_codex_message: {
              event: "notification",
              message: {
                method: "turn/completed",
                params: { turn: { status: "completed" } }
              }
            },
            last_codex_event: "notification",
            runtime_seconds: 2
          }
        ],
        retrying: [
          {
            issue_id: "issue-retry",
            identifier: "MT-RETRY",
            attempt: 3,
            due_in_ms: 5_000,
            error: "no available orchestrator slots",
            worker_host: "worker-1",
            workspace_path: "/tmp/MT-RETRY"
          }
        ],
        codex_totals: {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          secondsRunning: 4
        },
        rate_limits: null,
        polling: {
          checking: false,
          next_poll_in_ms: 60_000,
          poll_interval_ms: 60_000
        }
      }),
      requestRefresh: async () => {
        state.refreshCount += 1;
        return {
          queued: true as const,
          coalesced: false,
          requested_at: new Date("2026-05-07T00:00:03.000Z"),
          operations: ["poll", "reconcile"]
        };
      }
    }
  };
  return state;
}

async function getJson(url: string): Promise<{ status: number; body: any }> {
  const response = await fetch(url);
  return { status: response.status, body: await response.json() };
}

async function getText(url: string): Promise<{ status: number; body: string }> {
  const response = await fetch(url);
  return { status: response.status, body: await response.text() };
}

async function postJson(url: string): Promise<{ status: number; body: any }> {
  const response = await fetch(url, { method: "POST", body: "{}" });
  return { status: response.status, body: await response.json() };
}
