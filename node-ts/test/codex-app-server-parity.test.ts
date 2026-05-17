import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { CodexAppServer, JsonLineReader } from "../src/codex/app-server.js";
import { parseConfig, type SymphonySettings } from "../src/config/schema.js";
import type { Issue } from "../src/domain.js";
import { shellEscape } from "../src/ssh.js";

describe("codex app-server protocol parity", () => {
  test("rejects local root/outside cwd and invalid remote cwd before launching Codex", async () => {
    const tmp = await tempRoot("codex-cwd");
    const workspace = path.join(tmp, "SYM-1");
    const outside = await tempRoot("codex-cwd-outside");
    await mkdir(workspace);

    const settings = settingsFor(tmp, "node -e 'setInterval(() => {}, 1000)'");
    const appServer = new CodexAppServer(settings);

    await assert.rejects(appServer.run(tmp, "Do work", makeIssue()), /invalid_workspace_cwd:workspace_root/);
    await assert.rejects(appServer.run(outside, "Do work", makeIssue()), /invalid_workspace_cwd:outside_workspace_root/);
    await assert.rejects(appServer.run("\n", "Do work", makeIssue(), { workerHost: "worker-01" }), /invalid_workspace_cwd:worker-01/);
  });

  test("maps initialize response errors and invalid thread or turn payloads", async () => {
    const init = await fakeWorkspace("codex-init-error");
    const initScript = await writeFakeAppServer(
      init.tmp,
      "init-error",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, error: { code: -32000, message: "boom" } }));
  }
});
`
    );
    await assert.rejects(new CodexAppServer(settingsFor(init.tmp, `node ${shellEscape(initScript)}`)).run(init.workspace, "Do work", makeIssue()), /response_error/);

    const thread = await fakeWorkspace("codex-invalid-thread");
    const threadScript = await writeFakeAppServer(
      thread.tmp,
      "invalid-thread",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  }
});
`
    );
    await assert.rejects(
      new CodexAppServer(settingsFor(thread.tmp, `node ${shellEscape(threadScript)}`)).run(thread.workspace, "Do work", makeIssue()),
      /invalid_thread_payload/
    );

    const turn = await fakeWorkspace("codex-invalid-turn");
    const turnScript = await writeFakeAppServer(
      turn.tmp,
      "invalid-turn",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-invalid-turn" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  }
});
`
    );
    await assert.rejects(
      new CodexAppServer(settingsFor(turn.tmp, `node ${shellEscape(turnScript)}`)).run(turn.workspace, "Do work", makeIssue()),
      /invalid_turn_payload/
    );
  });

  test("ignores initialization noise and unrelated responses until the matching response arrives", async () => {
    const { tmp, workspace } = await fakeWorkspace("codex-response-noise");
    const script = await writeFakeAppServer(
      tmp,
      "response-noise",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log("non-json startup noise");
    console.log(JSON.stringify({ id: 999, result: { ignored: true } }));
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: 998, result: { ignored: true } }));
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-noise" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: 997, result: { ignored: true } }));
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-noise" } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );

    const result = await new CodexAppServer(settingsFor(tmp, `node ${shellEscape(script)}`)).run(workspace, "Do work", makeIssue());

    assert.equal(result.session_id, "thread-noise-turn-noise");
  });

  test("drains observed lines emitted immediately after turn completion", async () => {
    const { tmp, workspace } = await fakeWorkspace("codex-drain");
    const script = await writeFakeAppServer(
      tmp,
      "drain",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-drain" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-drain" } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
    console.log(JSON.stringify({ method: "session/configured", params: { ok: true } }));
    console.log(JSON.stringify({ notice: "post-completion" }));
    console.log("{malformed");
    console.log("plain drain output");
  }
});
`
    );
    const messages: Record<string, unknown>[] = [];

    await new CodexAppServer(settingsFor(tmp, `node ${shellEscape(script)}`)).run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(messages.some((message) => message.event === "notification" && (message.payload as any)?.method === "session/configured"), true);
    assert.equal(messages.some((message) => message.event === "other_message" && (message.payload as any)?.notice === "post-completion"), true);
    assert.equal(messages.some((message) => message.event === "malformed" && message.payload === "{malformed"), true);
    assert.equal(messages.some((message) => message.event === "side_output" && message.payload === "plain drain output"), true);
  });

  test("uses legacy approval decisions for legacy approval request methods", async () => {
    const { tmp, workspace } = await fakeWorkspace("codex-legacy-approval");
    const traceFile = path.join(tmp, "legacy-approval.trace");
    const script = await writeFakeAppServer(
      tmp,
      "legacy-approval",
      `
import { appendFileSync } from "node:fs";
const traceFile = ${JSON.stringify(traceFile)};
rl.on("line", line => {
  appendFileSync(traceFile, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-legacy-approval" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-legacy-approval" } } }));
    console.log(JSON.stringify({ id: 515, method: "execCommandApproval", params: { command: "git status" } }));
  } else if (msg.id === 515 && msg.result?.decision === "approved_for_session") {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = settingsFor(tmp, `node ${shellEscape(script)}`, { approval_policy: "never" });

    await new CodexAppServer(settings).run(workspace, "Approve legacy request", makeIssue());

    const replies = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);
    assert.equal(replies.find((line) => line.id === 515)?.result?.decision, "approved_for_session");
  });

  test("reports input-required methods and malformed requestUserInput questions", async () => {
    const inputRequired = await fakeWorkspace("codex-input-required-method");
    const inputRequiredScript = await writeFakeAppServer(
      inputRequired.tmp,
      "input-required-method",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-input-required" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-input-required" } } }));
    console.log(JSON.stringify({ method: "turn/needs_input", params: { prompt: "Need operator" } }));
  }
});
`
    );
    const methodMessages: Record<string, unknown>[] = [];
    await assert.rejects(
      new CodexAppServer(settingsFor(inputRequired.tmp, `node ${shellEscape(inputRequiredScript)}`)).run(
        inputRequired.workspace,
        "Do work",
        makeIssue(),
        { onMessage: (message) => methodMessages.push(message) }
      ),
      /turn_input_required/
    );
    assert.equal(methodMessages.some((message) => message.event === "turn_input_required"), true);

    const malformed = await fakeWorkspace("codex-malformed-user-input");
    const malformedScript = await writeFakeAppServer(
      malformed.tmp,
      "malformed-user-input",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-malformed-input" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-malformed-input" } } }));
    console.log(JSON.stringify({ id: 616, method: "item/tool/requestUserInput", params: { questions: [{ label: "missing id" }] } }));
  }
});
`
    );
    await assert.rejects(
      new CodexAppServer(settingsFor(malformed.tmp, `node ${shellEscape(malformedScript)}`)).run(
        malformed.workspace,
        "Do work",
        makeIssue()
      ),
      /turn_input_required/
    );
  });

  test("emits tool_call_failed for named dynamic tools that return failure", async () => {
    const { tmp, workspace } = await fakeWorkspace("codex-tool-failed");
    const script = await writeFakeAppServer(
      tmp,
      "tool-failed",
      `
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-tool-failed" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-tool-failed" } } }));
    console.log(JSON.stringify({ id: "tool-failed", method: "item/tool/call", params: { tool: "linear_graphql", arguments: { query: "query Bad { viewer { id } }" } } }));
  } else if (msg.id === "tool-failed") {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const messages: Record<string, unknown>[] = [];

    await new CodexAppServer(settingsFor(tmp, `node ${shellEscape(script)}`)).run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message),
      toolExecutor: async () => ({ success: false, output: "tool exploded", contentItems: [{ type: "inputText", text: "tool exploded" }] })
    });

    assert.equal(messages.some((message) => message.event === "tool_call_failed"), true);
  });

  test("JsonLineReader trims CRLF, reports process exit, and honors abort reasons", async () => {
    const process = new FakeLineProcess();
    const reader = new JsonLineReader(process as any);

    process.stdout.emit("data", "first\r\nsecond\n");
    assert.deepEqual(await reader.nextLine(1000), { text: "first" });
    assert.deepEqual(await reader.nextLine(1000), { text: "second" });

    const abortController = new AbortController();
    const pending = reader.nextLine(1000, abortController.signal);
    abortController.abort(new Error("reader-aborted"));
    await assert.rejects(pending, /reader-aborted/);

    const closedProcess = new FakeLineProcess();
    const closedReader = new JsonLineReader(closedProcess as any);
    closedProcess.emit("close", null);
    assert.deepEqual(await closedReader.nextLine(1000), { text: "", exitStatus: 1 });
  });
});

class FakePipe extends EventEmitter {
  setEncoding(_encoding: BufferEncoding): void {
    // The reader only needs stream-compatible events in this test.
  }
}

class FakeLineProcess extends EventEmitter {
  readonly stdout = new FakePipe();
  readonly stderr = new FakePipe();
}

async function fakeWorkspace(label: string): Promise<{ tmp: string; workspace: string }> {
  const tmp = await tempRoot(label);
  const workspace = path.join(tmp, "SYM-1");
  await mkdir(workspace);
  return { tmp, workspace };
}

async function tempRoot(label: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `symphony-node-ts-${label}-`));
}

async function writeFakeAppServer(tmp: string, label: string, body: string): Promise<string> {
  const script = path.join(tmp, `fake-${label}.mjs`);
  await writeFile(
    script,
    `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
${body}
`
  );
  return script;
}

function settingsFor(tmp: string, command: string, codexOverrides: Record<string, unknown> = {}): SymphonySettings {
  return parseConfig({
    tracker: { kind: "memory" },
    workspace: { root: tmp },
    codex: {
      command,
      read_timeout_ms: 1000,
      turn_timeout_ms: 1000,
      ...codexOverrides
    }
  });
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    identifier: "SYM-1",
    title: "Parity task",
    description: "Exercise Codex protocol parity.",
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
