import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { executeDynamicTool, toolSpecs } from "../src/codex/dynamic-tool.js";

describe("dynamic tools", () => {
  test("tool specs advertise the linear_graphql input contract", () => {
    const specs = toolSpecs();

    assert.equal(specs.length, 1);
    assert.equal(specs[0]?.name, "linear_graphql");
    assert.match(String(specs[0]?.description), /Linear/);
    assert.deepEqual(getPath(specs[0], ["inputSchema", "required"]), ["query"]);
    assert.equal(getPath(specs[0], ["inputSchema", "properties", "query", "type"]), "string");
  });

  test("unsupported tools return a failure payload with supported tool names", async () => {
    const response = await executeDynamicTool("not_a_real_tool", {});

    assert.equal(response.success, false);
    assert.deepEqual(JSON.parse(response.output), {
      error: {
        message: 'Unsupported dynamic tool: "not_a_real_tool".',
        supportedTools: ["linear_graphql"]
      }
    });
    assert.deepEqual(response.contentItems, [{ type: "inputText", text: response.output }]);
  });

  test("linear_graphql normalizes raw strings, operationName, multi-operation documents, and null variables", async () => {
    const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];

    const raw = await executeDynamicTool("linear_graphql", "  query Viewer { viewer { id } }  ", {
      linearGraphql: async (query, variables) => {
        calls.push({ query, variables });
        return { data: { viewer: { id: "usr-1" } } };
      }
    });

    assert.equal(raw.success, true);
    assert.deepEqual(calls.pop(), { query: "query Viewer { viewer { id } }", variables: {} });

    const withOperationName = await executeDynamicTool(
      "linear_graphql",
      { query: "query Viewer { viewer { id } }", operationName: "Viewer", variables: null },
      {
        linearGraphql: async (query, variables) => {
          calls.push({ query, variables });
          return { data: { viewer: { id: "usr-2" } } };
        }
      }
    );

    assert.equal(withOperationName.success, true);
    assert.deepEqual(calls.pop(), { query: "query Viewer { viewer { id } }", variables: {} });

    const multiOperationQuery = `
      query Viewer { viewer { id } }
      query Teams { teams { nodes { id } } }
    `;
    const multi = await executeDynamicTool(
      "linear_graphql",
      { query: multiOperationQuery },
      {
        linearGraphql: async (query, variables) => {
          calls.push({ query, variables });
          return { errors: [{ message: "Must provide operation name if query contains multiple operations." }] };
        }
      }
    );

    assert.equal(multi.success, false);
    assert.deepEqual(calls.pop(), { query: multiOperationQuery.trim(), variables: {} });
  });

  test("linear_graphql validates arguments before calling Linear", async () => {
    const executor = async () => {
      throw new Error("should_not_call_linear");
    };

    assert.deepEqual(JSON.parse((await executeDynamicTool("linear_graphql", "   ", { linearGraphql: executor })).output), {
      error: { message: "`linear_graphql` requires a non-empty `query` string." }
    });
    assert.deepEqual(JSON.parse((await executeDynamicTool("linear_graphql", { variables: {} }, { linearGraphql: executor })).output), {
      error: { message: "`linear_graphql` requires a non-empty `query` string." }
    });
    assert.deepEqual(JSON.parse((await executeDynamicTool("linear_graphql", [], { linearGraphql: executor })).output), {
      error: {
        message: "`linear_graphql` expects either a GraphQL query string or an object with `query` and optional `variables`."
      }
    });
    assert.deepEqual(
      JSON.parse(
        (
          await executeDynamicTool(
            "linear_graphql",
            { query: "query Viewer { viewer { id } }", variables: ["bad"] },
            { linearGraphql: executor }
          )
        ).output
      ),
      {
        error: { message: "`linear_graphql.variables` must be a JSON object when provided." }
      }
    );
  });

  test("linear_graphql reports missing executors before transport work", async () => {
    const response = await executeDynamicTool("linear_graphql", { query: "query Viewer { viewer { id } }" });

    assert.deepEqual(JSON.parse(response.output), {
      error: {
        message: "No Linear GraphQL executor is configured."
      }
    });
  });

  test("linear_graphql marks GraphQL errors as failures while preserving the body", async () => {
    const response = await executeDynamicTool(
      "linear_graphql",
      { query: "mutation BadMutation { nope }" },
      {
        linearGraphql: async () => ({ data: null, errors: [{ message: "Unknown field `nope`" }] })
      }
    );

    assert.equal(response.success, false);
    assert.deepEqual(JSON.parse(response.output), {
      data: null,
      errors: [{ message: "Unknown field `nope`" }]
    });
  });

  test("linear_graphql formats transport, auth, and unexpected failures", async () => {
    const missingToken = await executeDynamicTool(
      "linear_graphql",
      { query: "query Viewer { viewer { id } }" },
      { linearGraphql: async () => Promise.reject(new Error("missing_linear_api_token")) }
    );
    assert.deepEqual(JSON.parse(missingToken.output), {
      error: {
        message: "Symphony is missing Linear auth. Set `linear.api_key` in `WORKFLOW.md` or export `LINEAR_API_KEY`."
      }
    });

    const statusError = await executeDynamicTool(
      "linear_graphql",
      { query: "query Viewer { viewer { id } }" },
      { linearGraphql: async () => Promise.reject(new Error("linear_api_status:503")) }
    );
    assert.deepEqual(JSON.parse(statusError.output), {
      error: {
        message: "Linear GraphQL request failed with HTTP 503.",
        status: 503
      }
    });

    const requestError = await executeDynamicTool(
      "linear_graphql",
      { query: "query Viewer { viewer { id } }" },
      { linearGraphql: async () => Promise.reject(new Error("linear_api_request:timeout")) }
    );
    assert.deepEqual(JSON.parse(requestError.output), {
      error: {
        message: "Linear GraphQL request failed before receiving a successful response.",
        reason: "timeout"
      }
    });

    const unexpected = await executeDynamicTool(
      "linear_graphql",
      { query: "query Viewer { viewer { id } }" },
      { linearGraphql: async () => Promise.reject(new Error("boom")) }
    );
    assert.deepEqual(JSON.parse(unexpected.output), {
      error: {
        message: "Linear GraphQL tool execution failed.",
        reason: "boom"
      }
    });

    const nonError = await executeDynamicTool(
      "linear_graphql",
      { query: "query Viewer { viewer { id } }" },
      { linearGraphql: async () => Promise.reject("string failure") }
    );
    assert.deepEqual(JSON.parse(nonError.output), {
      error: {
        message: "Linear GraphQL tool execution failed.",
        reason: "string failure"
      }
    });
  });

  test("linear_graphql falls back to string output for non-JSON payloads", async () => {
    const response = await executeDynamicTool(
      "linear_graphql",
      { query: "query Viewer { viewer { id } }" },
      { linearGraphql: async () => "ok" }
    );

    assert.equal(response.success, true);
    assert.equal(response.output, "ok");
  });
});

function getPath(value: unknown, segments: string[]): unknown {
  return segments.reduce<unknown>((current, segment) => {
    if (typeof current === "object" && current !== null && !Array.isArray(current)) {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, value);
}
