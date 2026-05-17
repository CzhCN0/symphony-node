import type { Issue } from "../domain.js";
import type { SymphonySettings } from "../config/schema.js";

const issuePageSize = 50;
const maxErrorBodyLogBytes = 1_000;

const candidateQuery = `
query SymphonyLinearPoll($projectSlug: String!, $stateNames: [String!]!, $first: Int!, $relationFirst: Int!, $after: String) {
  issues(filter: {project: {slugId: {eq: $projectSlug}}, state: {name: {in: $stateNames}}}, first: $first, after: $after) {
    nodes {
      id
      identifier
      title
      description
      priority
      state { name }
      branchName
      url
      assignee { id }
      labels { nodes { name } }
      inverseRelations(first: $relationFirst) {
        nodes {
          type
          issue { id identifier state { name } }
        }
      }
      createdAt
      updatedAt
    }
    pageInfo { hasNextPage endCursor }
  }
}
`;

const issuesByIdQuery = `
query SymphonyLinearIssuesById($ids: [ID!]!, $first: Int!, $relationFirst: Int!) {
  issues(filter: {id: {in: $ids}}, first: $first) {
    nodes {
      id
      identifier
      title
      description
      priority
      state { name }
      branchName
      url
      assignee { id }
      labels { nodes { name } }
      inverseRelations(first: $relationFirst) {
        nodes {
          type
          issue { id identifier state { name } }
        }
      }
      createdAt
      updatedAt
    }
  }
}
`;

const viewerQuery = `
query SymphonyLinearViewer {
  viewer { id }
}
`;

export interface LinearClientOptions {
  settings: SymphonySettings;
  request?: (payload: Record<string, unknown>, headers: Record<string, string>) => Promise<{ status: number; body: unknown }>;
  logger?: {
    error(message: string, fields?: Record<string, unknown>): Promise<void> | void;
  };
}

export class LinearClient {
  private readonly settings: SymphonySettings;
  private readonly request: (payload: Record<string, unknown>, headers: Record<string, string>) => Promise<{ status: number; body: unknown }>;
  private readonly logger: LinearClientOptions["logger"];

  constructor(opts: LinearClientOptions) {
    this.settings = opts.settings;
    this.request = opts.request ?? ((payload, headers) => postGraphql(this.settings.tracker.endpoint, payload, headers));
    this.logger = opts.logger;
  }

  async fetchCandidateIssues(): Promise<Issue[]> {
    this.ensureLinearConfig();
    const assigneeFilter = await this.routingAssigneeFilter();
    return this.fetchByStates(this.settings.tracker.activeStates, assigneeFilter);
  }

  async fetchIssuesByStates(stateNames: string[]): Promise<Issue[]> {
    const normalizedStates = Array.from(new Set(stateNames.map(String)));
    if (normalizedStates.length === 0) {
      return [];
    }
    this.ensureLinearConfig();
    return this.fetchByStates(normalizedStates, null);
  }

  async fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]> {
    const ids = Array.from(new Set(issueIds));
    if (ids.length === 0) {
      return [];
    }
    const assigneeFilter = await this.routingAssigneeFilter();
    const issueOrderIndex = new Map(ids.map((id, index) => [id, index]));
    const pages: Issue[] = [];

    for (let index = 0; index < ids.length; index += issuePageSize) {
      const batchIds = ids.slice(index, index + issuePageSize);
      const response = await this.graphql(issuesByIdQuery, {
        ids: batchIds,
        first: batchIds.length,
        relationFirst: issuePageSize
      });
      pages.push(...decodeIssueNodes(response, assigneeFilter));
    }

    return pages.sort((left, right) => {
      const leftIndex = left.id === null ? ids.length : issueOrderIndex.get(left.id) ?? ids.length;
      const rightIndex = right.id === null ? ids.length : issueOrderIndex.get(right.id) ?? ids.length;
      return leftIndex - rightIndex;
    });
  }

  async graphql(query: string, variables: Record<string, unknown> = {}, operationName?: string): Promise<unknown> {
    const token = this.settings.tracker.apiKey;
    if (token === null) {
      throw new Error("missing_linear_api_token");
    }

    const payload: Record<string, unknown> = { query, variables };
    if (operationName && operationName.trim() !== "") {
      payload.operationName = operationName.trim();
    }

    let response: { status: number; body: unknown };
    try {
      response = await this.request(payload, {
        Authorization: token,
        "Content-Type": "application/json"
      });
    } catch (error) {
      await this.logError("Linear GraphQL request failed", {
        reason: error instanceof Error ? error.message : String(error)
      });
      throw new Error(`linear_api_request:${error instanceof Error ? error.message : String(error)}`);
    }

    if (response.status !== 200) {
      await this.logError("Linear GraphQL request failed", {
        status: response.status,
        ...(typeof payload.operationName === "string" ? { operation: payload.operationName } : {}),
        body: summarizeErrorBody(response.body)
      });
      throw new Error(`linear_api_status:${response.status}`);
    }

    return response.body;
  }

  private async fetchByStates(stateNames: string[], assigneeFilter: AssigneeFilter | null): Promise<Issue[]> {
    const projectSlug = this.settings.tracker.projectSlug;
    if (projectSlug === null) {
      throw new Error("missing_linear_project_slug");
    }

    let after: string | null = null;
    const issues: Issue[] = [];

    while (true) {
      const response = await this.graphql(candidateQuery, {
        projectSlug,
        stateNames,
        first: issuePageSize,
        relationFirst: issuePageSize,
        after
      });
      const { nodes, pageInfo } = decodeIssuePage(response);
      issues.push(...nodes.map((node) => normalizeIssue(node, assigneeFilter)).filter((issue) => issue !== null));

      if (pageInfo.hasNextPage !== true) {
        return issues;
      }

      if (typeof pageInfo.endCursor !== "string" || pageInfo.endCursor === "") {
        throw new Error("linear_missing_end_cursor");
      }

      after = pageInfo.endCursor;
    }
  }

  private ensureLinearConfig(): void {
    if (this.settings.tracker.apiKey === null) {
      throw new Error("missing_linear_api_token");
    }
    if (this.settings.tracker.projectSlug === null) {
      throw new Error("missing_linear_project_slug");
    }
  }

  private async routingAssigneeFilter(): Promise<AssigneeFilter | null> {
    const assignee = this.settings.tracker.assignee;
    if (assignee === null || assignee.trim() === "") {
      return null;
    }

    const normalized = assignee.trim();
    if (normalized.toLowerCase() !== "me") {
      return { matchValues: new Set([normalized]) };
    }

    const response = await this.graphql(viewerQuery, {});
    const viewerId = getPath(response, ["data", "viewer", "id"]);
    if (typeof viewerId !== "string" || viewerId === "") {
      throw new Error("missing_linear_viewer_identity");
    }

    return { matchValues: new Set([viewerId]) };
  }

  private async logError(message: string, fields: Record<string, unknown>): Promise<void> {
    try {
      await this.logger?.error(message, fields);
    } catch {
      // Logging must not change Linear client behavior.
    }
  }
}

export function normalizeIssue(rawIssue: unknown, assigneeFilter: AssigneeFilter | null = null): Issue | null {
  if (!isRecord(rawIssue)) {
    return null;
  }

  const assignee = isRecord(rawIssue.assignee) ? rawIssue.assignee : null;

  return {
    id: stringOrNull(rawIssue.id),
    identifier: stringOrNull(rawIssue.identifier),
    title: stringOrNull(rawIssue.title),
    description: stringOrNull(rawIssue.description),
    priority: typeof rawIssue.priority === "number" && Number.isInteger(rawIssue.priority) ? rawIssue.priority : null,
    state: stringOrNull(getPath(rawIssue, ["state", "name"])),
    branch_name: stringOrNull(rawIssue.branchName),
    url: stringOrNull(rawIssue.url),
    assignee_id: assignee ? stringOrNull(assignee.id) : null,
    blocked_by: extractBlockers(rawIssue),
    labels: extractLabels(rawIssue),
    assigned_to_worker: assignedToWorker(assignee, assigneeFilter),
    created_at: parseDate(rawIssue.createdAt),
    updated_at: parseDate(rawIssue.updatedAt)
  };
}

async function postGraphql(
  endpoint: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000)
  });
  const bodyText = await response.text();

  return {
    status: response.status,
    body: parseGraphqlResponseBody(bodyText)
  };
}

function parseGraphqlResponseBody(bodyText: string): unknown {
  if (bodyText.trim() === "") {
    return null;
  }

  try {
    return JSON.parse(bodyText);
  } catch {
    return bodyText;
  }
}

interface AssigneeFilter {
  matchValues: Set<string>;
}

function decodeIssuePage(response: unknown): { nodes: unknown[]; pageInfo: Record<string, unknown> } {
  const issues = getPath(response, ["data", "issues"]);
  if (!isRecord(issues)) {
    if (isRecord(response) && Array.isArray(response.errors)) {
      throw new Error(`linear_graphql_errors:${JSON.stringify(response.errors)}`);
    }
    throw new Error("linear_unknown_payload");
  }

  const nodes = Array.isArray(issues.nodes) ? issues.nodes : [];
  const pageInfo = isRecord(issues.pageInfo) ? issues.pageInfo : {};
  return { nodes, pageInfo };
}

function decodeIssueNodes(response: unknown, assigneeFilter: AssigneeFilter | null): Issue[] {
  const { nodes } = decodeIssuePage(response);
  return nodes.map((node) => normalizeIssue(node, assigneeFilter)).filter((issue): issue is Issue => issue !== null);
}

function extractLabels(rawIssue: Record<string, unknown>): string[] {
  const nodes = getPath(rawIssue, ["labels", "nodes"]);
  if (!Array.isArray(nodes)) {
    return [];
  }

  return nodes.flatMap((node) => {
    const name = isRecord(node) ? node.name : null;
    return typeof name === "string" ? [name.toLowerCase()] : [];
  });
}

function extractBlockers(rawIssue: Record<string, unknown>): Issue["blocked_by"] {
  const nodes = getPath(rawIssue, ["inverseRelations", "nodes"]);
  if (!Array.isArray(nodes)) {
    return [];
  }

  return nodes.flatMap((relation) => {
    if (!isRecord(relation) || typeof relation.type !== "string" || relation.type.trim().toLowerCase() !== "blocks") {
      return [];
    }

    const issue = relation.issue;
    if (!isRecord(issue)) {
      return [];
    }

    return [
      {
        id: stringOrNull(issue.id),
        identifier: stringOrNull(issue.identifier),
        state: stringOrNull(getPath(issue, ["state", "name"]))
      }
    ];
  });
}

function assignedToWorker(assignee: Record<string, unknown> | null, assigneeFilter: AssigneeFilter | null): boolean {
  if (assigneeFilter === null) {
    return true;
  }

  const assigneeId = assignee ? stringOrNull(assignee.id) : null;
  return assigneeId !== null && assigneeFilter.matchValues.has(assigneeId);
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string") {
    return null;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : new Date(timestamp);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function getPath(value: unknown, pathSegments: string[]): unknown {
  return pathSegments.reduce<unknown>((current, segment) => {
    if (isRecord(current)) {
      return current[segment];
    }
    return undefined;
  }, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeErrorBody(body: unknown): string {
  let serialized: string | undefined;
  if (typeof body === "string") {
    serialized = body.replace(/\s+/g, " ").trim();
  } else {
    try {
      serialized = JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? String(value) : value));
    } catch (error) {
      serialized = `unserializable_error_body:${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return truncateErrorBody(serialized ?? String(body));
}

function truncateErrorBody(body: string): string {
  return Buffer.byteLength(body) > maxErrorBodyLogBytes
    ? `${Buffer.from(body).subarray(0, maxErrorBodyLogBytes).toString()}...<truncated>`
    : body;
}
