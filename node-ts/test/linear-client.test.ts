import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test } from "node:test";
import { parseConfig } from "../src/config/schema.js";
import { LinearAdapter } from "../src/linear/adapter.js";
import { LinearClient } from "../src/linear/client.js";

describe("linear client", () => {
  test("paginates candidate issues with the returned cursor", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = new LinearClient({
      settings: linearSettings(),
      request: async (payload) => {
        calls.push(payload);
        return {
          status: 200,
          body:
            calls.length === 1
              ? issuePage([rawIssue("id-1", "MT-1")], { hasNextPage: true, endCursor: "cursor-1" })
              : issuePage([rawIssue("id-2", "MT-2")], { hasNextPage: false, endCursor: null })
        };
      }
    });

    const issues = await client.fetchCandidateIssues();

    assert.deepEqual(
      issues.map((issue) => issue.identifier),
      ["MT-1", "MT-2"]
    );
    assert.equal(getPath(calls[0], ["variables", "after"]), null);
    assert.equal(getPath(calls[1], ["variables", "after"]), "cursor-1");
  });

  test("batches issue state refreshes by id and restores requested order", async () => {
    const ids = Array.from({ length: 55 }, (_, index) => `id-${index}`);
    const calls: Array<Record<string, unknown>> = [];
    const client = new LinearClient({
      settings: linearSettings(),
      request: async (payload) => {
        calls.push(payload);
        const batchIds = getPath(payload, ["variables", "ids"]);
        assert.ok(Array.isArray(batchIds));
        return {
          status: 200,
          body: issuePage(
            [...batchIds].reverse().map((id) => rawIssue(String(id), `MT-${String(id).slice(3)}`)),
            { hasNextPage: false, endCursor: null }
          )
        };
      }
    });

    const issues = await client.fetchIssueStatesByIds(ids);

    assert.equal(calls.length, 2);
    assert.equal((getPath(calls[0], ["variables", "ids"]) as unknown[]).length, 50);
    assert.equal((getPath(calls[1], ["variables", "ids"]) as unknown[]).length, 5);
    assert.deepEqual(
      issues.map((issue) => issue.id),
      ids
    );
  });

  test("empty Linear read requests return empty results without requiring credentials", async () => {
    const client = new LinearClient({
      settings: linearSettings({ api_key: null, project_slug: null }),
      request: async () => {
        throw new Error("request should not be called");
      }
    });

    assert.deepEqual(await client.fetchIssuesByStates([]), []);
    assert.deepEqual(await client.fetchIssueStatesByIds([]), []);
  });

  test("reports missing Linear configuration before polling non-empty reads", async () => {
    const missingTokenClient = new LinearClient({
      settings: linearSettings({ api_key: null }),
      request: async () => ({ status: 200, body: issuePage([], { hasNextPage: false, endCursor: null }) })
    });
    await assert.rejects(missingTokenClient.fetchCandidateIssues(), /missing_linear_api_token/);

    const missingProjectClient = new LinearClient({
      settings: linearSettings({ project_slug: null }),
      request: async () => ({ status: 200, body: issuePage([], { hasNextPage: false, endCursor: null }) })
    });
    await assert.rejects(missingProjectClient.fetchCandidateIssues(), /missing_linear_project_slug/);
  });

  test("deduplicates state and id reads while preserving GraphQL payload details", async () => {
    const calls: Array<{ payload: Record<string, unknown>; headers: Record<string, string> }> = [];
    const client = new LinearClient({
      settings: linearSettings(),
      request: async (payload, headers) => {
        calls.push({ payload, headers });
        return { status: 200, body: issuePage([], { hasNextPage: false, endCursor: null }) };
      }
    });

    await client.fetchIssuesByStates(["Todo", "Todo", "In Progress"]);
    await client.fetchIssueStatesByIds(["id-1", "id-1", "id-2"]);
    await client.graphql("query Viewer { viewer { id } }", { includeTeams: false }, "  Viewer  ");
    await client.graphql("query Blank { viewer { id } }", {}, "   ");

    assert.deepEqual(getPath(calls[0]?.payload, ["variables", "stateNames"]), ["Todo", "In Progress"]);
    assert.deepEqual(getPath(calls[1]?.payload, ["variables", "ids"]), ["id-1", "id-2"]);
    assert.equal(calls[2]?.payload.operationName, "Viewer");
    assert.equal(Object.hasOwn(calls[3]?.payload ?? {}, "operationName"), false);
    assert.equal(calls[0]?.headers.Authorization, "linear-token");
    assert.equal(calls[0]?.headers["Content-Type"], "application/json");
  });

  test("reports missing pagination cursors as stable errors", async () => {
    const client = new LinearClient({
      settings: linearSettings(),
      request: async () => ({
        status: 200,
        body: issuePage([rawIssue("id-1", "MT-1")], { hasNextPage: true, endCursor: "" })
      })
    });

    await assert.rejects(client.fetchCandidateIssues(), /linear_missing_end_cursor/);
  });

  test("reports unknown successful payloads as stable Linear errors", async () => {
    const unknownClient = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 200, body: { data: { viewer: { id: "not-an-issues-page" } } } })
    });
    await assert.rejects(unknownClient.fetchCandidateIssues(), /linear_unknown_payload/);

    const nonJsonClient = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 200, body: "not json" })
    });
    await assert.rejects(nonJsonClient.fetchCandidateIssues(), /linear_unknown_payload/);
  });

  test("reports non-200 GraphQL responses as stable errors", async () => {
    const logs: Array<{ message: string; fields: Record<string, unknown> }> = [];
    const client = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 503, body: { errors: [{ message: "unavailable" }] } }),
      logger: {
        error: (message, fields = {}) => {
          logs.push({ message, fields });
        }
      }
    });

    await assert.rejects(client.graphql("query Test { viewer { id } }", {}, "ViewerTest"), /linear_api_status:503/);

    assert.deepEqual(logs, [
      {
        message: "Linear GraphQL request failed",
        fields: {
          status: 503,
          operation: "ViewerTest",
          body: '{"errors":[{"message":"unavailable"}]}'
        }
      }
    ]);
  });

  test("resolves assignee=me through viewer identity and marks non-matching issues as unassigned to worker", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = new LinearClient({
      settings: linearSettings({ assignee: "me" }),
      request: async (payload) => {
        calls.push(payload);
        if (String(payload.query).includes("SymphonyLinearViewer")) {
          return { status: 200, body: { data: { viewer: { id: "usr-me" } } } };
        }
        return {
          status: 200,
          body: issuePage(
            [rawIssue("id-1", "MT-1", "Todo", "usr-me"), rawIssue("id-2", "MT-2", "Todo", "usr-other")],
            { hasNextPage: false, endCursor: null }
          )
        };
      }
    });

    const issues = await client.fetchCandidateIssues();

    assert.equal(calls.length, 2);
    assert.deepEqual(
      issues.map((issue) => [issue.identifier, issue.assigned_to_worker]),
      [
        ["MT-1", true],
        ["MT-2", false]
      ]
    );
  });

  test("reports missing viewer identity when assignee=me cannot be resolved", async () => {
    const client = new LinearClient({
      settings: linearSettings({ assignee: "me" }),
      request: async () => ({ status: 200, body: { data: { viewer: {} } } })
    });

    await assert.rejects(client.fetchCandidateIssues(), /missing_linear_viewer_identity/);
  });

  test("reports GraphQL error payloads and transport failures as stable errors", async () => {
    const graphqlErrorClient = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 200, body: { errors: [{ message: "bad query" }] } })
    });
    await assert.rejects(graphqlErrorClient.fetchCandidateIssues(), /linear_graphql_errors/);

    const transportErrorClient = new LinearClient({
      settings: linearSettings(),
      request: async () => {
        throw new Error("timeout");
      },
      logger: {
        error: (message, fields = {}) => {
          assert.equal(message, "Linear GraphQL request failed");
          assert.deepEqual(fields, { reason: "timeout" });
        }
      }
    });
    await assert.rejects(transportErrorClient.graphql("query Test { viewer { id } }"), /linear_api_request:timeout/);
  });

  test("keeps Linear client failures stable when error logging fails", async () => {
    const client = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 502, body: { error: "bad gateway" } }),
      logger: {
        error: () => {
          throw new Error("logger_down");
        }
      }
    });

    await assert.rejects(client.graphql("query Test { viewer { id } }"), /linear_api_status:502/);
  });

  test("truncates large non-200 GraphQL response bodies in logs", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const client = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 500, body: "x ".repeat(800) }),
      logger: {
        error: (_message, fields = {}) => {
          logs.push(fields);
        }
      }
    });

    await assert.rejects(client.graphql("query Test { viewer { id } }"), /linear_api_status:500/);

    assert.equal(typeof logs[0]?.body, "string");
    assert.ok(String(logs[0]?.body).length <= 1_020);
    assert.match(String(logs[0]?.body), /<truncated>$/);
  });

  test("summarizes unusual non-200 response bodies without throwing", async () => {
    const logs: Array<Record<string, unknown>> = [];
    const circular: Record<string, unknown> = { status: "bad" };
    circular.self = circular;
    const client = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 500, body: circular }),
      logger: {
        error: (_message, fields = {}) => {
          logs.push(fields);
        }
      }
    });

    await assert.rejects(client.graphql("query Test { viewer { id } }"), /linear_api_status:500/);
    assert.match(String(logs[0]?.body), /unserializable_error_body:/);

    const bigintLogs: Array<Record<string, unknown>> = [];
    const bigintClient = new LinearClient({
      settings: linearSettings(),
      request: async () => ({ status: 500, body: { code: 1n } }),
      logger: {
        error: (_message, fields = {}) => {
          bigintLogs.push(fields);
        }
      }
    });

    await assert.rejects(bigintClient.graphql("query Test { viewer { id } }"), /linear_api_status:500/);
    assert.equal(bigintLogs[0]?.body, '{"code":"1"}');
  });

  test("preserves HTTP status for non-JSON GraphQL error responses from the default transport", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("Service unavailable");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      assert.equal(typeof address, "object");
      assert.ok(address !== null);
      const port = (address as AddressInfo).port;

      const logs: Array<Record<string, unknown>> = [];
      const client = new LinearClient({
        settings: linearSettings({ endpoint: `http://127.0.0.1:${port}/graphql` }),
        logger: {
          error: (_message, fields = {}) => {
            logs.push(fields);
          }
        }
      });

      await assert.rejects(client.graphql("query Test { viewer { id } }"), /linear_api_status:503/);

      assert.equal(logs[0]?.status, 503);
      assert.equal(logs[0]?.body, "Service unavailable");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  test("default transport returns null for empty successful bodies", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const address = server.address();
      assert.equal(typeof address, "object");
      assert.ok(address !== null);
      const port = (address as AddressInfo).port;
      const client = new LinearClient({
        settings: linearSettings({ endpoint: `http://127.0.0.1:${port}/graphql` })
      });

      assert.equal(await client.graphql("query Test { viewer { id } }"), null);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  test("adapter mutations validate Linear success payloads", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const adapter = new LinearAdapter(linearSettings(), {
      request: async (payload) => {
        calls.push(payload);
        const query = String(payload.query);
        if (query.includes("SymphonyCreateComment")) {
          return { status: 200, body: { data: { commentCreate: { success: true } } } };
        }
        if (query.includes("SymphonyResolveStateId")) {
          return { status: 200, body: { data: { issue: { team: { states: { nodes: [{ id: "state-done" }] } } } } } };
        }
        if (query.includes("SymphonyUpdateIssueState")) {
          return { status: 200, body: { data: { issueUpdate: { success: true } } } };
        }
        return { status: 200, body: {} };
      }
    });

    await adapter.createComment("issue-1", "hello");
    await adapter.updateIssueState("issue-1", "Done");

    assert.equal(calls.length, 3);
    assert.equal(getPath(calls[0], ["variables", "issueId"]), "issue-1");
    assert.equal(getPath(calls[0], ["variables", "body"]), "hello");
    assert.equal(getPath(calls[1], ["variables", "stateName"]), "Done");
    assert.equal(getPath(calls[2], ["variables", "stateId"]), "state-done");
  });

  test("adapter mutations reject failed or missing success payloads", async () => {
    const commentAdapter = new LinearAdapter(linearSettings(), {
      request: async () => ({ status: 200, body: { data: { commentCreate: { success: false } } } })
    });
    await assert.rejects(commentAdapter.createComment("issue-1", "hello"), /comment_create_failed/);

    const stateAdapter = new LinearAdapter(linearSettings(), {
      request: async () => ({ status: 200, body: { data: { issue: { team: { states: { nodes: [] } } } } } })
    });
    await assert.rejects(stateAdapter.updateIssueState("issue-1", "Done"), /state_not_found/);

    let updateCall = 0;
    const updateAdapter = new LinearAdapter(linearSettings(), {
      request: async (payload) => {
        updateCall += 1;
        if (String(payload.query).includes("SymphonyResolveStateId")) {
          return { status: 200, body: { data: { issue: { team: { states: { nodes: [{ id: "state-done" }] } } } } } };
        }
        return { status: 200, body: { data: { issueUpdate: { success: false } } } };
      }
    });
    await assert.rejects(updateAdapter.updateIssueState("issue-1", "Done"), /issue_update_failed/);
    assert.equal(updateCall, 2);
  });
});

function linearSettings(overrides: Record<string, unknown> = {}) {
  return parseConfig({
    tracker: {
      kind: "linear",
      api_key: "linear-token",
      project_slug: "project",
      active_states: ["Todo"],
      ...overrides
    }
  });
}

function issuePage(nodes: unknown[], pageInfo: Record<string, unknown>): Record<string, unknown> {
  return {
    data: {
      issues: {
        nodes,
        pageInfo
      }
    }
  };
}

function rawIssue(id: string, identifier: string, state = "Todo", assigneeId: string | null = null): Record<string, unknown> {
  return {
    id,
    identifier,
    title: `Issue ${identifier}`,
    description: null,
    priority: 1,
    state: { name: state },
    branchName: null,
    url: null,
    assignee: assigneeId === null ? null : { id: assigneeId },
    labels: { nodes: [] },
    inverseRelations: { nodes: [] },
    createdAt: "2026-05-07T00:00:00.000Z",
    updatedAt: "2026-05-07T00:00:00.000Z"
  };
}

function getPath(value: unknown, segments: string[]): unknown {
  return segments.reduce<unknown>((current, segment) => {
    if (typeof current === "object" && current !== null && !Array.isArray(current)) {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, value);
}
