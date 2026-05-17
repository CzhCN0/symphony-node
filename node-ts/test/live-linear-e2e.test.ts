import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseConfig, type SymphonySettings } from "../src/config/schema.js";
import type { Issue } from "../src/domain.js";
import { LinearAdapter } from "../src/linear/adapter.js";
import { LinearClient } from "../src/linear/client.js";
import { WorkspaceManager } from "../src/workspace.js";

const runLinearE2e = process.env.SYMPHONY_RUN_LINEAR_E2E === "1";
const skipReason =
  "set SYMPHONY_RUN_LINEAR_E2E=1, LINEAR_API_KEY, SYMPHONY_LINEAR_E2E_TEAM_KEY, and SYMPHONY_LINEAR_E2E_PROJECT_SLUG to run live Linear issue E2E checks";

const contextQuery = `
query SymphonyNodeTsLinearE2eContext {
  teams(first: 50) {
    nodes {
      id
      key
      name
      states(first: 50) { nodes { id name type } }
      projects(first: 50) { nodes { id name slugId } }
    }
  }
}
`;

const createIssueMutation = `
mutation SymphonyNodeTsLinearE2eCreateIssue(
  $teamId: String!
  $projectId: String!
  $stateId: String!
  $title: String!
  $description: String!
) {
  issueCreate(input: {teamId: $teamId, projectId: $projectId, stateId: $stateId, title: $title, description: $description}) {
    success
    issue { id identifier title state { name } project { slugId } }
  }
}
`;

describe("live Linear issue E2E profile", () => {
  test(
    "can create a live issue, create a workspace side effect, comment, and reach handoff state",
    { skip: runLinearE2e ? false : skipReason, timeout: 120_000 },
    async () => {
      assert.ok(process.env.LINEAR_API_KEY, "LINEAR_API_KEY must be set when SYMPHONY_RUN_LINEAR_E2E=1");
      const teamKey = requiredEnv("SYMPHONY_LINEAR_E2E_TEAM_KEY");
      const projectSlug = requiredEnv("SYMPHONY_LINEAR_E2E_PROJECT_SLUG");
      const handoffState = process.env.SYMPHONY_LINEAR_E2E_HANDOFF_STATE ?? "Human Review";
      const cleanupState = process.env.SYMPHONY_LINEAR_E2E_CLEANUP_STATE ?? "Canceled";
      const startedState = process.env.SYMPHONY_LINEAR_E2E_START_STATE ?? "Todo";

      const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-linear-e2e-"));
      await mkdir(path.join(tmp, "workspaces"));
      const settings = settingsFor(tmp, projectSlug, [startedState, handoffState]);
      const client = new LinearClient({ settings });
      const adapter = new LinearAdapter(settings);
      const context = await linearContext(client, teamKey, projectSlug, startedState, handoffState, cleanupState);
      const title = `[Symphony Node TS E2E] ${new Date().toISOString()}`;
      const created = await createIssue(client, {
        teamId: context.teamId,
        projectId: context.projectId,
        stateId: context.startedStateId,
        title,
        description: [
          "Temporary issue created by the Symphony Node.js + TypeScript live E2E smoke test.",
          "The test verifies Linear issue creation, workspace side effects, comments, and state handoff."
        ].join("\n")
      });

      try {
        const workspace = await new WorkspaceManager({ settings }).createForIssue(created);
        const markerPath = path.join(workspace, "linear-e2e-marker.txt");
        await writeFile(markerPath, `issue=${created.identifier}\n`);
        assert.match(await readFile(markerPath, "utf8"), new RegExp(`issue=${created.identifier}`));

        const candidates = await adapter.fetchCandidateIssues();
        assert.equal(candidates.some((issue) => issue.id === created.id), true);

        await adapter.createComment(created.id, `Symphony Node TS live E2E reached workspace ${workspace}`);
        await adapter.updateIssueState(created.id, handoffState);

        const refreshed = await adapter.fetchIssueStatesByIds([created.id]);
        assert.equal(refreshed[0]?.state, handoffState);
      } finally {
        if (context.cleanupStateId !== null) {
          await adapter.updateIssueState(created.id, cleanupState).catch(() => undefined);
        }
      }
    }
  );
});

function settingsFor(tmp: string, projectSlug: string, activeStates: string[]): SymphonySettings {
  return parseConfig(
    {
      tracker: {
        kind: "linear",
        api_key: "$LINEAR_API_KEY",
        project_slug: projectSlug,
        active_states: activeStates,
        terminal_states: ["Closed", "Cancelled", "Canceled", "Duplicate", "Done"]
      },
      workspace: { root: path.join(tmp, "workspaces") },
      hooks: { after_create: "printf created > workspace-created.txt" }
    },
    { tmpDir: tmp }
  );
}

async function linearContext(
  client: LinearClient,
  teamKey: string,
  projectSlug: string,
  startedState: string,
  handoffState: string,
  cleanupState: string
): Promise<{
  teamId: string;
  projectId: string;
  startedStateId: string;
  handoffStateId: string;
  cleanupStateId: string | null;
}> {
  const response = await client.graphql(contextQuery);
  const teams = getPath(response, ["data", "teams", "nodes"]);
  assert.ok(Array.isArray(teams), "Linear teams payload must contain nodes");
  const team = teams.find((candidate) => getPath(candidate, ["key"]) === teamKey);
  assert.ok(team, `Linear team ${teamKey} was not visible to the provided API key`);

  const project = asArray(getPath(team, ["projects", "nodes"])).find((candidate) => getPath(candidate, ["slugId"]) === projectSlug);
  assert.ok(project, `Linear project ${projectSlug} was not visible under team ${teamKey}`);

  const states = asArray(getPath(team, ["states", "nodes"]));
  const started = stateByName(states, startedState);
  const handoff = stateByName(states, handoffState);
  const cleanup = stateByName(states, cleanupState);

  assert.ok(started, `Linear state ${startedState} was not visible under team ${teamKey}`);
  assert.ok(handoff, `Linear state ${handoffState} was not visible under team ${teamKey}`);

  return {
    teamId: requiredString(getPath(team, ["id"]), "team.id"),
    projectId: requiredString(getPath(project, ["id"]), "project.id"),
    startedStateId: requiredString(getPath(started, ["id"]), "started_state.id"),
    handoffStateId: requiredString(getPath(handoff, ["id"]), "handoff_state.id"),
    cleanupStateId: cleanup === null ? null : requiredString(getPath(cleanup, ["id"]), "cleanup_state.id")
  };
}

async function createIssue(
  client: LinearClient,
  variables: {
    teamId: string;
    projectId: string;
    stateId: string;
    title: string;
    description: string;
  }
): Promise<Issue & { id: string; identifier: string }> {
  const response = await client.graphql(createIssueMutation, variables);
  assert.equal(getPath(response, ["data", "issueCreate", "success"]), true);
  const issue = getPath(response, ["data", "issueCreate", "issue"]);
  const id = requiredString(getPath(issue, ["id"]), "issue.id");
  const identifier = requiredString(getPath(issue, ["identifier"]), "issue.identifier");
  return {
    id,
    identifier,
    title: stringOrNull(getPath(issue, ["title"])),
    description: null,
    priority: null,
    state: stringOrNull(getPath(issue, ["state", "name"])),
    branch_name: null,
    url: null,
    assignee_id: null,
    labels: [],
    blocked_by: [],
    assigned_to_worker: true,
    created_at: null,
    updated_at: null
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  assert.ok(value && value.trim() !== "", `${name} must be set when SYMPHONY_RUN_LINEAR_E2E=1`);
  return value.trim();
}

function stateByName(states: unknown[], name: string): unknown | null {
  return states.find((state) => String(getPath(state, ["name"])).toLowerCase() === name.trim().toLowerCase()) ?? null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a string`);
  }
  if (value === "") {
    throw new Error(`${label} must be non-empty`);
  }
  return value;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function getPath(value: unknown, pathSegments: string[]): unknown {
  return pathSegments.reduce<unknown>((current, segment) => {
    if (typeof current === "object" && current !== null && !Array.isArray(current)) {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, value);
}
