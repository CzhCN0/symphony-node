import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Issue } from "../src/domain.js";
import { SymphonyError, errorCode } from "../src/errors.js";
import { MemoryTracker } from "../src/tracker/memory.js";
import { normalizeTrackerState } from "../src/tracker/tracker.js";

describe("tracker and error helpers", () => {
  test("normalizes tracker states the same way adapters compare them", () => {
    assert.equal(normalizeTrackerState("  In Progress "), "in progress");
    assert.equal(normalizeTrackerState(null), "");
    assert.equal(normalizeTrackerState(undefined), "");
  });

  test("memory tracker returns copies and filters by normalized state and ids", async () => {
    const todo = makeIssue({ id: "todo-id", identifier: "SYM-1", state: " Todo " });
    const done = makeIssue({ id: "done-id", identifier: "SYM-2", state: "DONE" });
    const withoutId = makeIssue({ id: null, identifier: "SYM-3", state: "Todo" });
    const tracker = new MemoryTracker({ issues: [todo, done, withoutId] });

    const candidates = await tracker.fetchCandidateIssues();
    candidates.pop();

    assert.equal((await tracker.fetchCandidateIssues()).length, 3);
    assert.deepEqual(
      (await tracker.fetchIssuesByStates(["todo"])).map((issue) => issue.identifier),
      ["SYM-1", "SYM-3"]
    );
    assert.deepEqual(
      (await tracker.fetchIssueStatesByIds(["done-id", "missing", "todo-id"])).map((issue) => issue.identifier),
      ["SYM-1", "SYM-2"]
    );
  });

  test("memory tracker forwards comments and state updates to test hooks", async () => {
    const comments: string[] = [];
    const states: string[] = [];
    const tracker = new MemoryTracker({
      onComment: (issueId, body) => comments.push(`${issueId}:${body}`),
      onStateUpdate: (issueId, stateName) => states.push(`${issueId}:${stateName}`)
    });

    await tracker.createComment("issue-1", "hello");
    await tracker.updateIssueState("issue-1", "Done");

    assert.deepEqual(comments, ["issue-1:hello"]);
    assert.deepEqual(states, ["issue-1:Done"]);
  });

  test("error helper exposes stable codes for Symphony and native errors", () => {
    const symphonyError = new SymphonyError("workspace_escape", "workspace escaped", { path: "/tmp/out" });
    const typeError = new TypeError("bad type");

    assert.equal(symphonyError.name, "SymphonyError");
    assert.equal(symphonyError.code, "workspace_escape");
    assert.deepEqual(symphonyError.details, { path: "/tmp/out" });
    assert.equal(errorCode(symphonyError), "workspace_escape");
    assert.equal(errorCode(typeError), "TypeError");
    assert.equal(errorCode("plain_reason"), "plain_reason");
    assert.equal(errorCode(null), "null");
  });
});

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
