import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { CodexAppServer } from "../src/codex/app-server.js";
import { parseConfig } from "../src/config/schema.js";
import type { Issue } from "../src/domain.js";

const runCodexSmoke = process.env.SYMPHONY_RUN_CODEX_SMOKE === "1";
const codexCommand = process.env.SYMPHONY_CODEX_COMMAND ?? "codex app-server";
const skipReason = "set SYMPHONY_RUN_CODEX_SMOKE=1 and optional SYMPHONY_CODEX_COMMAND to run live Codex app-server smoke checks";

describe("live Codex app-server smoke profile", () => {
  test("can run one local Codex app-server turn", { skip: runCodexSmoke ? false : skipReason }, async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-live-codex-"));
    const workspace = path.join(tmp, "SMOKE-1");
    await mkdir(workspace);
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: {
        command: codexCommand,
        approval_policy: "never",
        turn_timeout_ms: 180_000,
        read_timeout_ms: 30_000
      }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    const result = await appServer.run(
      workspace,
      "This is a Symphony smoke test. Do not edit files. Complete the turn with a short acknowledgement.",
      smokeIssue(),
      { onMessage: (message) => messages.push(message) }
    );

    assert.equal(typeof result.session_id, "string");
    assert.equal(messages.some((message) => message.event === "session_started"), true);
    assert.equal(messages.some((message) => message.event === "turn_completed"), true);
  });
});

function smokeIssue(): Issue {
  return {
    id: "live-codex-smoke",
    identifier: "SMOKE-1",
    title: "Run local Codex app-server smoke",
    description: "Validate the Node TypeScript Codex app-server client against a real local Codex binary.",
    priority: null,
    state: "Todo",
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
