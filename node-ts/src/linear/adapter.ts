import type { SymphonySettings } from "../config/schema.js";
import type { TrackerAdapter } from "../tracker/tracker.js";
import { LinearClient, type LinearClientOptions } from "./client.js";

const createCommentMutation = `
mutation SymphonyCreateComment($issueId: String!, $body: String!) {
  commentCreate(input: {issueId: $issueId, body: $body}) { success }
}
`;

const stateLookupQuery = `
query SymphonyResolveStateId($issueId: String!, $stateName: String!) {
  issue(id: $issueId) {
    team {
      states(filter: {name: {eq: $stateName}}, first: 1) {
        nodes { id }
      }
    }
  }
}
`;

const updateStateMutation = `
mutation SymphonyUpdateIssueState($issueId: String!, $stateId: String!) {
  issueUpdate(id: $issueId, input: {stateId: $stateId}) { success }
}
`;

export class LinearAdapter extends LinearClient implements TrackerAdapter {
  constructor(settings: SymphonySettings, opts: Pick<LinearClientOptions, "request" | "logger"> = {}) {
    super({ settings, ...opts });
  }

  async createComment(issueId: string, body: string): Promise<void> {
    const response = await this.graphql(createCommentMutation, { issueId, body });
    if (getPath(response, ["data", "commentCreate", "success"]) !== true) {
      throw new Error("comment_create_failed");
    }
  }

  async updateIssueState(issueId: string, stateName: string): Promise<void> {
    const stateId = await this.resolveStateId(issueId, stateName);
    const response = await this.graphql(updateStateMutation, { issueId, stateId });
    if (getPath(response, ["data", "issueUpdate", "success"]) !== true) {
      throw new Error("issue_update_failed");
    }
  }

  private async resolveStateId(issueId: string, stateName: string): Promise<string> {
    const response = await this.graphql(stateLookupQuery, { issueId, stateName });
    const stateId = getPath(response, ["data", "issue", "team", "states", "nodes", "0", "id"]);
    if (typeof stateId !== "string") {
      throw new Error("state_not_found");
    }
    return stateId;
  }
}

function getPath(value: unknown, pathSegments: string[]): unknown {
  return pathSegments.reduce<unknown>((current, segment) => {
    if (Array.isArray(current)) {
      const index = Number.parseInt(segment, 10);
      return Number.isInteger(index) ? current[index] : undefined;
    }
    if (typeof current === "object" && current !== null && !Array.isArray(current)) {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, value);
}
