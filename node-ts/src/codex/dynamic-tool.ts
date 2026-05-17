export type DynamicToolExecutor = (query: string, variables: Record<string, unknown>) => Promise<unknown>;

export interface DynamicToolResult {
  success: boolean;
  output: string;
  contentItems: Array<{
    type: "inputText";
    text: string;
  }>;
}

export interface DynamicToolOptions {
  linearGraphql?: DynamicToolExecutor;
}

const linearGraphqlTool = "linear_graphql";

export function toolSpecs(): Array<Record<string, unknown>> {
  return [
    {
      name: linearGraphqlTool,
      description: "Execute a raw GraphQL query or mutation against Linear using Symphony's configured auth.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: {
            type: "string",
            description: "GraphQL query or mutation document to execute against Linear."
          },
          variables: {
            type: ["object", "null"],
            description: "Optional GraphQL variables object.",
            additionalProperties: true
          }
        }
      }
    }
  ];
}

export async function executeDynamicTool(
  tool: string | null | undefined,
  argumentsValue: unknown,
  opts: DynamicToolOptions = {}
): Promise<DynamicToolResult> {
  if (tool !== linearGraphqlTool) {
    return failureResponse({
      error: {
        message: `Unsupported dynamic tool: ${JSON.stringify(tool)}.`,
        supportedTools: toolSpecs().map((spec) => spec.name)
      }
    });
  }

  return executeLinearGraphql(argumentsValue, opts.linearGraphql);
}

async function executeLinearGraphql(
  argumentsValue: unknown,
  executor: DynamicToolExecutor | undefined
): Promise<DynamicToolResult> {
  const normalized = normalizeLinearGraphqlArguments(argumentsValue);

  if (!normalized.ok) {
    return failureResponse(toolErrorPayload(normalized.error));
  }

  if (executor === undefined) {
    return failureResponse({
      error: {
        message: "No Linear GraphQL executor is configured."
      }
    });
  }

  try {
    const response = await executor(normalized.query, normalized.variables);
    const success = !hasGraphqlErrors(response);
    return dynamicToolResponse(success, encodePayload(response));
  } catch (error) {
    return failureResponse(toolErrorPayload(linearClientErrorCode(error)));
  }
}

function normalizeLinearGraphqlArguments(
  argumentsValue: unknown
): { ok: true; query: string; variables: Record<string, unknown> } | { ok: false; error: string } {
  if (typeof argumentsValue === "string") {
    const query = argumentsValue.trim();
    return query === "" ? { ok: false, error: "missing_query" } : { ok: true, query, variables: {} };
  }

  if (!isRecord(argumentsValue)) {
    return { ok: false, error: "invalid_arguments" };
  }

  const queryValue = argumentsValue.query;
  if (typeof queryValue !== "string" || queryValue.trim() === "") {
    return { ok: false, error: "missing_query" };
  }

  const variablesValue = argumentsValue.variables ?? {};
  if (variablesValue === null) {
    return {
      ok: true,
      query: queryValue.trim(),
      variables: {}
    };
  }
  if (!isRecord(variablesValue)) {
    return { ok: false, error: "invalid_variables" };
  }

  return {
    ok: true,
    query: queryValue.trim(),
    variables: variablesValue
  };
}

function hasGraphqlErrors(response: unknown): boolean {
  if (!isRecord(response)) {
    return false;
  }

  const errors = response.errors;
  return Array.isArray(errors) && errors.length > 0;
}

function failureResponse(payload: unknown): DynamicToolResult {
  return dynamicToolResponse(false, encodePayload(payload));
}

function dynamicToolResponse(success: boolean, output: string): DynamicToolResult {
  return {
    success,
    output,
    contentItems: [
      {
        type: "inputText",
        text: output
      }
    ]
  };
}

function toolErrorPayload(error: string): Record<string, unknown> {
  const statusMatch = /^linear_api_status:(\d+)$/.exec(error);
  if (statusMatch) {
    const status = Number.parseInt(statusMatch[1] ?? "0", 10);
    return {
      error: {
        message: `Linear GraphQL request failed with HTTP ${status}.`,
        status
      }
    };
  }

  if (error.startsWith("linear_api_request:")) {
    return {
      error: {
        message: "Linear GraphQL request failed before receiving a successful response.",
        reason: error.slice("linear_api_request:".length)
      }
    };
  }

  switch (error) {
    case "missing_query":
      return { error: { message: "`linear_graphql` requires a non-empty `query` string." } };
    case "invalid_variables":
      return { error: { message: "`linear_graphql.variables` must be a JSON object when provided." } };
    case "missing_linear_api_token":
      return {
        error: {
          message: "Symphony is missing Linear auth. Set `linear.api_key` in `WORKFLOW.md` or export `LINEAR_API_KEY`."
        }
      };
    default:
      return {
        error: {
          message:
            error === "invalid_arguments"
              ? "`linear_graphql` expects either a GraphQL query string or an object with `query` and optional `variables`."
              : "Linear GraphQL tool execution failed.",
          ...(error === "invalid_arguments" ? {} : { reason: error })
        }
      };
  }
}

function encodePayload(payload: unknown): string {
  if (typeof payload === "object" && payload !== null) {
    return JSON.stringify(payload, null, 2) ?? String(payload);
  }
  return String(payload);
}

function linearClientErrorCode(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
