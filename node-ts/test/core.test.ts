import { chmod, mkdtemp, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { AgentRunner } from "../src/agent-runner.js";
import { CodexAppServer } from "../src/codex/app-server.js";
import { executeDynamicTool } from "../src/codex/dynamic-tool.js";
import { parseConfig, resolveRuntimeTurnSandboxPolicy } from "../src/config/schema.js";
import type { Issue } from "../src/domain.js";
import { SymphonyError } from "../src/errors.js";
import { normalizeIssue } from "../src/linear/client.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { canonicalize, pathInsideRoot, workspaceKey } from "../src/path-safety.js";
import { buildPrompt } from "../src/prompt-builder.js";
import { sshArgs } from "../src/ssh.js";
import { MemoryTracker } from "../src/tracker/memory.js";
import { WorkspaceManager } from "../src/workspace.js";
import { loadWorkflow, parseWorkflow, workflowFilePath } from "../src/workflow.js";

describe("workflow loader", () => {
  test("parses prompt-only workflow files", () => {
    const workflow = parseWorkflow("Hello {{ issue.identifier }}\n");

    assert.deepEqual(workflow.config, {});
    assert.equal(workflow.promptTemplate, "Hello {{ issue.identifier }}");
    assert.equal(workflowFilePath("/tmp/symphony"), "/tmp/symphony/WORKFLOW.md");
  });

  test("parses YAML front matter and trims prompt body", () => {
    const workflow = parseWorkflow(`---
tracker:
  kind: linear
---

Prompt body
`);

    assert.deepEqual(workflow.config, { tracker: { kind: "linear" } });
    assert.equal(workflow.prompt, "Prompt body");
  });

  test("handles empty and unclosed front matter consistently", () => {
    const empty = parseWorkflow(`---\r\n---\r\nPrompt with CRLF\r\n`);
    assert.deepEqual(empty.config, {});
    assert.equal(empty.promptTemplate, "Prompt with CRLF");

    const unclosed = parseWorkflow(`---
tracker:
  kind: memory
`);
    assert.deepEqual(unclosed.config, { tracker: { kind: "memory" } });
    assert.equal(unclosed.promptTemplate, "");
  });

  test("rejects non-map front matter", () => {
    assert.throws(() => parseWorkflow(`---
- not
- a
- map
---
Prompt`), SymphonyError);
  });

  test("rejects malformed YAML front matter", () => {
    assert.throws(
      () =>
        parseWorkflow(`---
tracker: [
---
Prompt`),
      { code: "workflow_parse_error" }
    );
  });

  test("returns missing_workflow_file for unreadable files", async () => {
    await assert.rejects(loadWorkflow("/tmp/symphony-node-ts-missing-workflow.md"), {
      code: "missing_workflow_file"
    });
  });
});

describe("config parser", () => {
  test("applies defaults and resolves env-backed values", () => {
    const settings = parseConfig(
      {
        tracker: {
          kind: "linear",
          api_key: "$CUSTOM_LINEAR_TOKEN",
          project_slug: "demo"
        },
        workspace: {
          root: "workspaces"
        }
      },
      {
        env: {
          CUSTOM_LINEAR_TOKEN: "linear-token"
        },
        workflowDir: "/repo/config",
        tmpDir: "/tmp",
        homeDir: "/home/symphony"
      }
    );

    assert.equal(settings.tracker.apiKey, "linear-token");
    assert.deepEqual(settings.tracker.activeStates, ["Todo", "In Progress"]);
    assert.equal(settings.workspace.root, "workspaces");
    assert.equal(settings.agent.maxConcurrentAgents, 10);
    assert.equal(settings.codex.command, "codex app-server");
  });

  test("normalizes per-state concurrency limits and ignores invalid entries", () => {
    const settings = parseConfig({
      agent: {
        max_concurrent_agents_by_state: {
          Todo: 1,
          "In Progress": 2,
          Broken: 0
        }
      }
    });

    assert.deepEqual(settings.agent.maxConcurrentAgentsByState, {
      todo: 1,
      "in progress": 2
    });
  });

  test("preserves explicit Codex policy maps as pass-through protocol payloads", () => {
    const settings = parseConfig({
      codex: {
        approval_policy: {
          reject: {
            sandbox_approval: true,
            mcp_elicitations: true
          }
        },
        turn_sandbox_policy: {
          type: "workspaceWrite",
          writableRoots: ["/tmp/work"]
        }
      }
    });

    assert.deepEqual(settings.codex.approvalPolicy, {
      reject: {
        sandbox_approval: true,
        mcp_elicitations: true
      }
    });
    assert.deepEqual(settings.codex.turnSandboxPolicy, {
      type: "workspaceWrite",
      writableRoots: ["/tmp/work"]
    });
  });

  test("keeps literal workspace roots raw for remote workers", async () => {
    const settings = parseConfig({
      workspace: {
        root: "~/.symphony-workspaces"
      }
    });

    assert.equal(settings.workspace.root, "~/.symphony-workspaces");
    assert.deepEqual(await resolveRuntimeTurnSandboxPolicy(settings, null, { remote: true }), {
      type: "workspaceWrite",
      writableRoots: ["~/.symphony-workspaces"],
      readOnlyAccess: { type: "fullAccess" },
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false
    });
  });
});

describe("prompt builder", () => {
  const issue: Issue = makeIssue({
    id: "issue-1",
    identifier: "SYM-1",
    title: "Port prompt builder",
    description: "Make strict Liquid rendering work.",
    created_at: new Date("2026-05-07T00:00:00.000Z"),
    labels: ["migration"]
  });

  test("renders issue and attempt values", async () => {
    assert.equal(
      await buildPrompt("{{ issue.identifier }} attempt={{ attempt }} created={{ issue.created_at }}", issue, {
        attempt: 2
      }),
      "SYM-1 attempt=2 created=2026-05-07T00:00:00.000Z"
    );
  });

  test("fails on unknown variables", async () => {
    await assert.rejects(buildPrompt("{{ issue.not_here }}", issue));
  });
});

describe("workspace manager", () => {
  test("creates deterministic issue workspace and runs lifecycle hooks", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-workspace-"));
    const settings = parseConfig(
      {
        workspace: { root: tmp },
        hooks: {
          after_create: "printf created > after-create.txt",
          before_run: "printf before > before-run.txt",
          after_run: "printf after > after-run.txt"
        }
      },
      { tmpDir: tmp }
    );
    const manager = new WorkspaceManager({ settings });
    const issue = makeIssue({ identifier: "SYM 1/a" });
    const workspace = await manager.createForIssue(issue);

    assert.equal(workspace, path.join(await canonicalize(tmp), "SYM_1_a"));
    await manager.runBeforeRunHook(workspace, issue);
    await manager.runAfterRunHook(workspace, issue);

    assert.equal(await loadText(path.join(workspace, "after-create.txt")), "created");
    assert.equal(await loadText(path.join(workspace, "before-run.txt")), "before");
    assert.equal(await loadText(path.join(workspace, "after-run.txt")), "after");
  });
});

describe("ssh helpers", () => {
  test("splits host:port targets and keeps IPv6-like targets intact", () => {
    assert.deepEqual(sshArgs("localhost:2222", "echo ok", {}), [
      "-T",
      "-p",
      "2222",
      "localhost",
      "bash -lc 'echo ok'"
    ]);
    assert.deepEqual(sshArgs("::1:2222", "echo ok", {}), ["-T", "::1:2222", "bash -lc 'echo ok'"]);
  });
});

describe("linear client normalization", () => {
  test("normalizes labels, blockers, assignee routing, priority, and timestamps", () => {
    const issue = normalizeIssue(
      {
        id: "i1",
        identifier: "SYM-1",
        title: "Normalize",
        description: null,
        priority: 2,
        state: { name: "Todo" },
        branchName: "branch",
        url: "https://linear.app/example",
        assignee: { id: "me" },
        labels: { nodes: [{ name: "Bug" }] },
        inverseRelations: {
          nodes: [
            {
              type: "blocks",
              issue: { id: "blocker", identifier: "SYM-0", state: { name: "Done" } }
            }
          ]
        },
        createdAt: "2026-05-07T00:00:00Z",
        updatedAt: "bad-date"
      },
      { matchValues: new Set(["me"]) }
    );

    assert.equal(issue?.assigned_to_worker, true);
    assert.deepEqual(issue?.labels, ["bug"]);
    assert.deepEqual(issue?.blocked_by, [{ id: "blocker", identifier: "SYM-0", state: "Done" }]);
    assert.equal(issue?.created_at?.toISOString(), "2026-05-07T00:00:00.000Z");
    assert.equal(issue?.updated_at, null);
  });
});

describe("orchestrator", () => {
  test("dispatches eligible issues through a serialized actor and snapshots running state", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-orchestrator-"));
    const settings = parseConfig(
      {
        tracker: { kind: "memory", active_states: ["Todo"], terminal_states: ["Done"] },
        workspace: { root: tmp },
        polling: { interval_ms: 60_000 }
      },
      { tmpDir: tmp }
    );
    const issue = makeIssue({ id: "i1", identifier: "SYM-1", state: "Todo" });
    const tracker = new MemoryTracker({ issues: [issue] });
    const orchestrator = new Orchestrator({
      settings,
      tracker,
      promptTemplate: "Do {{ issue.identifier }}",
      agentRunnerFactory: () =>
        ({
          run: async (_issue: Issue, opts: { onCodexMessage?: (message: Record<string, unknown>) => void }) => {
            opts.onCodexMessage?.({
              event: "worker_runtime_info",
              workspace_path: path.join(tmp, "SYM-1"),
              worker_host: null,
              timestamp: new Date()
            });
            opts.onCodexMessage?.({
              event: "session_started",
              session_id: "thread-turn",
              timestamp: new Date(),
              payload: {
                params: {
                  tokenUsage: {
                    total: {
                      input_tokens: 10,
                      output_tokens: 5,
                      total_tokens: 15
                    }
                  }
                }
              }
            });
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
        }) as AgentRunner
    });

    await orchestrator.runPollCycle();
    const runningSnapshot = await orchestrator.snapshot();
    assert.equal(runningSnapshot.running.length, 1);
    assert.equal(runningSnapshot.running[0]?.session_id, "thread-turn");
    assert.equal(runningSnapshot.running[0]?.workspace_path, path.join(tmp, "SYM-1"));
    assert.equal(runningSnapshot.codex_totals.totalTokens, 15);

    await new Promise((resolve) => setTimeout(resolve, 80));
    const retrySnapshot = await orchestrator.snapshot();
    assert.equal(retrySnapshot.running.length, 0);
    assert.equal(retrySnapshot.retrying.length, 1);
    orchestrator.stop();
  });
});

async function loadText(file: string): Promise<string> {
  return (await import("node:fs/promises")).readFile(file, "utf8");
}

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

async function withFakeSsh(tmp: string, body: string, run: (traceFile: string) => Promise<void>): Promise<void> {
  const traceFile = path.join(tmp, "ssh.trace");
  const fakeSsh = path.join(tmp, "ssh");
  const previousPath = process.env.PATH;
  const previousTrace = process.env.SYMP_TEST_SSH_TRACE;

  await writeFile(
    fakeSsh,
    `#!/bin/sh
trace_file="\${SYMP_TEST_SSH_TRACE:-/tmp/symphony-fake-ssh.trace}"
printf 'ARGV:%s\\n' "$*" >> "$trace_file"
${body}
`
  );
  await chmod(fakeSsh, 0o755);

  try {
    process.env.SYMP_TEST_SSH_TRACE = traceFile;
    process.env.PATH = `${tmp}:${previousPath ?? ""}`;
    await run(traceFile);
  } finally {
    restoreEnv("PATH", previousPath);
    restoreEnv("SYMP_TEST_SSH_TRACE", previousTrace);
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

describe("path safety", () => {
  test("canonicalizes symlink segments while allowing missing tail segments", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-path-"));
    const realRoot = path.join(tmp, "real-root");
    const linkedRoot = path.join(tmp, "linked-root");
    await mkdir(realRoot);
    await symlink(realRoot, linkedRoot);

    assert.equal(
      await canonicalize(path.join(linkedRoot, "SYM-1")),
      path.join(await canonicalize(realRoot), "SYM-1")
    );
  });

  test("detects paths outside the configured root", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-root-"));
    const root = path.join(tmp, "root");
    const outside = path.join(tmp, "outside");
    await mkdir(root);
    await mkdir(outside);

    assert.equal(await pathInsideRoot(path.join(root, "SYM-1"), root), true);
    assert.equal(await pathInsideRoot(outside, root), false);
    assert.equal(workspaceKey("SYM 1/a"), "SYM_1_a");
  });

  test("expands home paths and falls back to an issue workspace key", async () => {
    assert.equal(await canonicalize("~"), await canonicalize(os.homedir()));
    assert.equal(
      await canonicalize("~/symphony-node-ts-missing-tail"),
      path.join(await canonicalize(os.homedir()), "symphony-node-ts-missing-tail")
    );
    assert.equal(await pathInsideRoot(await canonicalize(os.homedir()), "~"), false);
    assert.equal(workspaceKey(null), "issue");
    assert.equal(workspaceKey(undefined), "issue");
    assert.equal(workspaceKey("SYM-1.ok_2"), "SYM-1.ok_2");
  });

  test("works for real files too", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-file-"));
    const file = path.join(tmp, "file.txt");
    await writeFile(file, "ok");

    assert.equal(await canonicalize(file), path.join(await canonicalize(tmp), "file.txt"));
  });
});

describe("dynamic tools", () => {
  test("executes linear_graphql and returns structured tool output", async () => {
    const result = await executeDynamicTool(
      "linear_graphql",
      { query: "query Test { viewer { id } }", variables: { first: 1 } },
      {
        linearGraphql: async (query, variables) => ({
          data: {
            query,
            variables
          }
        })
      }
    );

    assert.equal(result.success, true);
    assert.match(result.output, /query Test/);
    assert.equal(result.contentItems[0]?.type, "inputText");
  });

  test("rejects unsupported tools without stalling", async () => {
    const result = await executeDynamicTool("unknown", {});

    assert.equal(result.success, false);
    assert.match(result.output, /Unsupported dynamic tool/);
  });
});

describe("codex app-server client", () => {
  test("runs a turn against a fake JSON-RPC app server", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-1" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-1" } } }));
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];
    const result = await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(result.session_id, "thread-1-turn-1");
    assert.equal(messages.some((message) => message.event === "turn_completed"), true);
  });

  test("promotes app-server usage payloads onto emitted events", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-usage-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-usage.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-usage" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-usage" } } }));
    console.log(JSON.stringify({ method: "turn/completed", usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.deepEqual(messages.find((message) => message.event === "turn_completed")?.usage, {
      input_tokens: 3,
      output_tokens: 4,
      total_tokens: 7
    });
  });

  test("handles dynamic tool calls from the app-server stream", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-tool-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-tool.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
let toolRequested = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-tool" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-tool" } } }));
    toolRequested = true;
    console.log(JSON.stringify({ id: "tool-1", method: "item/tool/call", params: { name: "linear_graphql", arguments: { query: "query X { viewer { id } }" } } }));
  } else if (toolRequested && msg.id === "tool-1") {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const session = await appServer.startSession(workspace);
    const messages: Record<string, unknown>[] = [];
    try {
      const result = await appServer.runTurn(session, "Do work", makeIssue(), {
        onMessage: (message) => messages.push(message),
        toolExecutor: async () => ({
          success: true,
          output: "ok",
          contentItems: [{ type: "inputText", text: "ok" }]
        })
      });
      assert.equal(result.session_id, "thread-tool-turn-tool");
      assert.equal(messages.some((message) => message.event === "tool_call_completed"), true);
    } finally {
      appServer.stopSession(session);
    }
  });

  test("normalizes partial dynamic tool results before replying to app-server calls", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-tool-normalize-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const traceFile = path.join(tmp, "tool-normalize.trace");
    const script = path.join(tmp, "fake-app-server-tool-normalize.mjs");
    await writeFile(
      script,
      `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const traceFile = ${JSON.stringify(traceFile)};
let toolRequested = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  appendFileSync(traceFile, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-tool-normalize" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-tool-normalize" } } }));
    toolRequested = true;
    console.log(JSON.stringify({ id: "tool-normalize", method: "item/tool/call", params: { name: "linear_graphql", arguments: { query: "query Viewer { viewer { id } }" } } }));
  } else if (toolRequested && msg.id === "tool-normalize") {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const session = await appServer.startSession(workspace);
    try {
      await appServer.runTurn(session, "Do work", makeIssue(), {
        toolExecutor: async () =>
          ({
            success: true,
            contentItems: [{ type: "inputText", text: '{"data":{"viewer":{"id":"usr_123"}}}' }]
          }) as any
      });
    } finally {
      appServer.stopSession(session);
    }

    const protocolLines = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);
    const reply = protocolLines.find((line) => line.id === "tool-normalize");

    assert.equal(reply?.result?.success, true);
    assert.equal(reply?.result?.output, '{"data":{"viewer":{"id":"usr_123"}}}');
    assert.deepEqual(reply?.result?.contentItems, [{ type: "inputText", text: '{"data":{"viewer":{"id":"usr_123"}}}' }]);
  });

  test("emits unsupported_tool_call when a dynamic tool call omits the tool name", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-missing-tool-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-missing-tool.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
let toolRequested = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-missing-tool" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-missing-tool" } } }));
    toolRequested = true;
    console.log(JSON.stringify({ id: "tool-missing", method: "item/tool/call", params: { arguments: {} } }));
  } else if (toolRequested && msg.id === "tool-missing") {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const session = await appServer.startSession(workspace);
    const messages: Record<string, unknown>[] = [];
    try {
      await appServer.runTurn(session, "Do work", makeIssue(), {
        onMessage: (message) => messages.push(message),
        toolExecutor: async () => ({
          success: false,
          output: "missing tool name",
          contentItems: [{ type: "inputText", text: "missing tool name" }]
        })
      });
      assert.equal(messages.some((message) => message.event === "unsupported_tool_call"), true);
    } finally {
      appServer.stopSession(session);
    }
  });

  test("wires default dynamic tool execution to the configured Linear client", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-default-tool-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-default-tool.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
let toolRequested = false;
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-default-tool" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-default-tool" } } }));
    toolRequested = true;
    console.log(JSON.stringify({ id: "tool-default", method: "item/tool/call", params: { name: "linear_graphql", arguments: { query: "query Viewer { viewer { id } }", variables: { includeTeams: false } } } }));
  } else if (toolRequested && msg.id === "tool-default") {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "linear", api_key: "linear-token", project_slug: "project" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const appServer = new CodexAppServer(settings, {
      linearClient: {
        graphql: async (query, variables) => {
          calls.push({ query, variables: variables ?? {} });
          return { data: { viewer: { id: "usr-default" } } };
        }
      }
    });

    await appServer.run(workspace, "Do work", makeIssue());

    assert.deepEqual(calls, [
      {
        query: "query Viewer { viewer { id } }",
        variables: { includeTeams: false }
      }
    ]);
  });

  test("buffers partial JSON lines until the newline terminator", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-partial-line-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-partial-line.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write('{"id":');
    process.stdout.write(String(msg.id));
    process.stdout.write(',"result":{}}\\n');
  } else if (msg.method === "thread/start") {
    process.stdout.write('{"id":2,"result":{"thread":{"id":"thread-partial"}}}\\n');
  } else if (msg.method === "turn/start") {
    process.stdout.write('{"id":3,"result":{"turn":{"id":"turn-partial"}}}\\n');
    process.stdout.write('{"method":"turn/com');
    process.stdout.write('pleted","params":{}}\\n');
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const result = await appServer.run(workspace, "Do work", makeIssue());

    assert.equal(result.session_id, "thread-partial-turn-partial");
  });

  test("emits malformed events for JSON-like protocol lines that fail to decode", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-malformed-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-malformed.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-malformed" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-malformed" } } }));
    console.log('{"method":"turn/completed"');
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(messages.some((message) => message.event === "malformed" && message.payload === '{"method":"turn/completed"'), true);
    assert.equal(messages.some((message) => message.event === "turn_completed"), true);
  });

  test("treats array-like diagnostic output as side output rather than malformed protocol", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-array-output-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-array-output.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-array-output" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-array-output" } } }));
    console.log("[diagnostic output");
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(messages.some((message) => message.event === "side_output" && message.payload === "[diagnostic output"), true);
    assert.equal(messages.some((message) => message.event === "malformed" && message.payload === "[diagnostic output"), false);
  });

  test("emits other_message events for JSON app-server frames without a method", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-other-message-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-other-message.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-other-message" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-other-message" } } }));
    console.log(JSON.stringify({ notice: "hello from codex" }));
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(messages.some((message) => message.event === "other_message" && (message.payload as any)?.notice === "hello from codex"), true);
    assert.equal(messages.some((message) => message.event === "notification" && (message.payload as any)?.notice === "hello from codex"), false);
  });

  test("aborts a running app-server turn", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-abort-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-abort.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-abort" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-abort" } } }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 10_000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const controller = new AbortController();
    const run = appServer.run(workspace, "Do work", makeIssue(), { signal: controller.signal });

    setTimeout(() => controller.abort(new Error("operator_cancelled")), 20);

    await assert.rejects(run, /operator_cancelled/);
  });

  test("auto-approves approval requests when approval policy is never", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-approval-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-approval.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-approval" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-approval" } } }));
    console.log(JSON.stringify({ id: 77, method: "item/commandExecution/requestApproval", params: { parsedCmd: "git status" } }));
  } else if (msg.id === 77 && msg.result && msg.result.decision) {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, approval_policy: "never", turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(messages.some((message) => message.event === "approval_auto_approved"), true);
  });

  test("fails fast when approval is required but cannot be provided", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-approval-required-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-approval-required.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-approval-required" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-approval-required" } } }));
    console.log(JSON.stringify({ id: 78, method: "item/commandExecution/requestApproval", params: { parsedCmd: "git status" } }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await assert.rejects(
      appServer.run(workspace, "Do work", makeIssue(), {
        onMessage: (message) => messages.push(message)
      }),
      /approval_required/
    );
    assert.equal(messages.some((message) => message.event === "approval_required"), true);
  });

  test("auto-answers app-server requestUserInput prompts", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-input-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-input.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-input" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-input" } } }));
    console.log(JSON.stringify({ id: 79, method: "item/tool/requestUserInput", params: { questions: [{ id: "q1" }] } }));
  } else if (msg.id === 79 && msg.result && msg.result.answers && msg.result.answers.q1) {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(messages.some((message) => message.event === "tool_input_auto_answered"), true);
  });

  test("auto-approves MCP tool approval prompts when approval policy is never", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-tool-approval-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const traceFile = path.join(tmp, "tool-approval.trace");
    const script = path.join(tmp, "fake-app-server-tool-approval.mjs");
    await writeFile(
      script,
      `
import { appendFileSync } from "node:fs";
import readline from "node:readline";
const traceFile = ${JSON.stringify(traceFile)};
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  appendFileSync(traceFile, line + "\\n");
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-tool-approval" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-tool-approval" } } }));
    console.log(JSON.stringify({
      id: 110,
      method: "item/tool/requestUserInput",
      params: {
        itemId: "call-717",
        questions: [{
          header: "Approve app tool call?",
          id: "mcp_tool_call_approval_call-717",
          isOther: false,
          isSecret: false,
          options: [
            { description: "Run the tool and continue.", label: "Approve Once" },
            { description: "Run the tool and remember this choice for this session.", label: "Approve this Session" },
            { description: "Decline this tool call and continue.", label: "Deny" }
          ],
          question: "Allow this action?"
        }],
        threadId: "thread-tool-approval",
        turnId: "turn-tool-approval"
      }
    }));
  } else if (msg.id === 110 && msg.result?.answers?.["mcp_tool_call_approval_call-717"]) {
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, approval_policy: "never", turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Approve MCP tool", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    const protocolLines = (await readFile(traceFile, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, any>);
    const reply = protocolLines.find((line) => line.id === 110);

    assert.deepEqual(reply?.result?.answers?.["mcp_tool_call_approval_call-717"]?.answers, ["Approve this Session"]);
    assert.equal(messages.some((message) => message.event === "approval_auto_approved"), true);
  });

  test("emits side_output events for non-JSON app-server lines", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-side-output-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-side-output.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-side-output" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-side-output" } } }));
    process.stderr.write("stderr progress line\\n");
    process.stdout.write("stdout progress line\\n");
    console.log(JSON.stringify({ method: "turn/completed", params: {} }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await appServer.run(workspace, "Do work", makeIssue(), {
      onMessage: (message) => messages.push(message)
    });

    assert.equal(messages.some((message) => message.event === "side_output" && message.payload === "stderr progress line"), true);
    assert.equal(messages.some((message) => message.event === "side_output" && message.payload === "stdout progress line"), true);
  });

  test("maps turn cancelled notifications to stable errors", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-cancelled-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-cancelled.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-cancelled" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-cancelled" } } }));
    console.log(JSON.stringify({ method: "turn/cancelled", params: { reason: "operator" } }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await assert.rejects(
      appServer.run(workspace, "Do work", makeIssue(), {
        onMessage: (message) => messages.push(message)
      }),
      /turn_cancelled/
    );
    assert.equal(messages.some((message) => message.event === "turn_cancelled"), true);
  });

  test("reports app-server process exit while waiting for turn events", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-port-exit-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-port-exit.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-port-exit" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-port-exit" } } }));
    setTimeout(() => process.exit(42), 5);
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);

    await assert.rejects(appServer.run(workspace, "Do work", makeIssue()), /port_exit:42/);
  });

  test("distinguishes read timeouts from turn completion timeouts", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-timeouts-"));
    const readWorkspace = path.join(tmp, "READ");
    const turnWorkspace = path.join(tmp, "TURN");
    await mkdir(readWorkspace);
    await mkdir(turnWorkspace);

    const readTimeoutScript = path.join(tmp, "fake-app-server-read-timeout.mjs");
    await writeFile(
      readTimeoutScript,
      `
setInterval(() => {}, 1000);
`
    );
    const readTimeoutSettings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${readTimeoutScript}`, turn_timeout_ms: 1000, read_timeout_ms: 30 }
    });

    await assert.rejects(
      new CodexAppServer(readTimeoutSettings).run(readWorkspace, "Do work", makeIssue()),
      /read_timeout/
    );

    const turnTimeoutScript = path.join(tmp, "fake-app-server-turn-timeout.mjs");
    await writeFile(
      turnTimeoutScript,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-turn-timeout" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-turn-timeout" } } }));
  }
});
`
    );
    const turnTimeoutSettings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${turnTimeoutScript}`, turn_timeout_ms: 30, read_timeout_ms: 1000 }
    });

    await assert.rejects(
      new CodexAppServer(turnTimeoutSettings).run(turnWorkspace, "Do work", makeIssue()),
      /turn_timeout/
    );
  });

  test("launches app-server over ssh for remote workers", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-remote-ssh-"));
    const remoteWorkspace = "/remote/workspaces/MT-REMOTE";

    await withFakeSsh(
      tmp,
      `
while IFS= read -r line; do
  printf 'JSON:%s\\n' "$line" >> "$trace_file"
  case "$line" in
    *'"method":"initialize"'*)
      printf '%s\\n' '{"id":1,"result":{}}'
      ;;
    *'"method":"thread/start"'*)
      printf '%s\\n' '{"id":2,"result":{"thread":{"id":"thread-remote"}}}'
      ;;
    *'"method":"turn/start"'*)
      printf '%s\\n' '{"id":3,"result":{"turn":{"id":"turn-remote"}}}'
      printf '%s\\n' '{"method":"turn/completed","params":{}}'
      exit 0
      ;;
  esac
done
`,
      async (traceFile) => {
        const settings = parseConfig({
          tracker: { kind: "memory" },
          workspace: { root: "/remote/workspaces" },
          codex: {
            command: "fake-remote-codex app-server",
            turn_timeout_ms: 1000,
            read_timeout_ms: 1000
          }
        });
        const appServer = new CodexAppServer(settings);

        const result = await appServer.run(remoteWorkspace, "Run remote worker", makeIssue({ identifier: "MT-REMOTE" }), {
          workerHost: "worker-01:2200"
        });

        assert.equal(result.session_id, "thread-remote-turn-remote");
        const trace = await readFile(traceFile, "utf8");
        assert.match(trace, /ARGV:-T -p 2200 worker-01 bash -lc/);
        assert.match(trace, /cd /);
        assert.match(trace, /\/remote\/workspaces\/MT-REMOTE/);
        assert.match(trace, /exec fake-remote-codex app-server/);

        const payloads = trace
          .split("\n")
          .filter((line) => line.startsWith("JSON:"))
          .map((line) => JSON.parse(line.slice("JSON:".length)) as Record<string, any>);
        assert.equal(
          payloads.some((payload) => payload.method === "thread/start" && payload.params.cwd === remoteWorkspace),
          true
        );
        assert.equal(
          payloads.some(
            (payload) =>
              payload.method === "turn/start" &&
              payload.params.cwd === remoteWorkspace &&
              payload.params.sandboxPolicy.type === "workspaceWrite" &&
              payload.params.sandboxPolicy.writableRoots[0] === remoteWorkspace
          ),
          true
        );
      }
    );
  });

  test("maps turn failed notifications to stable errors", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-codex-failed-"));
    const workspace = path.join(tmp, "SYM-1");
    await mkdir(workspace);
    const script = path.join(tmp, "fake-app-server-failed.mjs");
    await writeFile(
      script,
      `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    console.log(JSON.stringify({ id: msg.id, result: {} }));
  } else if (msg.method === "thread/start") {
    console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thread-failed" } } }));
  } else if (msg.method === "turn/start") {
    console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-failed" } } }));
    console.log(JSON.stringify({ method: "turn/failed", params: { reason: "boom" } }));
  }
});
`
    );
    const settings = parseConfig({
      tracker: { kind: "memory" },
      workspace: { root: tmp },
      codex: { command: `node ${script}`, turn_timeout_ms: 1000, read_timeout_ms: 1000 }
    });
    const appServer = new CodexAppServer(settings);
    const messages: Record<string, unknown>[] = [];

    await assert.rejects(
      appServer.run(workspace, "Do work", makeIssue(), {
        onMessage: (message) => messages.push(message)
      }),
      /turn_failed/
    );
    assert.equal(messages.some((message) => message.event === "turn_failed"), true);
  });
});
