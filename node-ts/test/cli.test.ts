import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseConfig } from "../src/config/schema.js";
import { MemoryTracker } from "../src/tracker/memory.js";
import type { WorkflowDefinition } from "../src/domain.js";
import type { RuntimeLogger } from "../src/log-file.js";
import type { ObservableOrchestrator } from "../src/observability/presenter.js";
import {
  acknowledgementBanner,
  acknowledgementFlag,
  type CliHttpServer,
  type CliOrchestrator,
  type CliRuntimeDeps,
  type CliStatusDashboard,
  main,
  parseArgs,
  startRuntime,
  usageMessage
} from "../src/cli/main.js";

describe("cli parser", () => {
  const cwd = "/tmp/symphony-cli";

  test("requires the guardrail acknowledgement flag at startup", () => {
    const parsed = parseArgs(["WORKFLOW.md"], cwd);

    assert.equal(parsed.acknowledged, false);
    assert.match(acknowledgementBanner(), /Codex will run without any guardrails/);
    assert.match(acknowledgementBanner(), new RegExp(escapeRegExp(acknowledgementFlag)));
  });

  test("defaults to WORKFLOW.md and accepts a custom workflow path", () => {
    assert.deepEqual(parseArgs([acknowledgementFlag], cwd), {
      workflowPath: path.join(cwd, "WORKFLOW.md"),
      port: null,
      logsRoot: null,
      acknowledged: true
    });

    assert.equal(parseArgs([acknowledgementFlag, "custom/WORKFLOW.md"], cwd).workflowPath, path.join(cwd, "custom/WORKFLOW.md"));
  });

  test("parses --port and --logs-root with last option wins semantics", () => {
    const parsed = parseArgs([acknowledgementFlag, "--port", "4000", "--port", "0", "--logs-root", "tmp/logs"], cwd);

    assert.equal(parsed.port, 0);
    assert.equal(parsed.logsRoot, path.join(cwd, "tmp/logs"));
  });

  test("rejects invalid argument shapes with usage text", () => {
    assert.throws(() => parseArgs([acknowledgementFlag, "--port"], cwd), new RegExp(escapeRegExp(usageMessage())));
    assert.throws(() => parseArgs([acknowledgementFlag, "--port", "-1"], cwd), new RegExp(escapeRegExp(usageMessage())));
    assert.throws(() => parseArgs([acknowledgementFlag, "--logs-root"], cwd), new RegExp(escapeRegExp(usageMessage())));
    assert.throws(() => parseArgs([acknowledgementFlag, "one.md", "two.md"], cwd), new RegExp(escapeRegExp(usageMessage())));
    assert.throws(() => parseArgs([acknowledgementFlag, "--unknown"], cwd), new RegExp(escapeRegExp(usageMessage())));
  });
});

describe("cli runtime", () => {
  const cwd = "/tmp/symphony-runtime";

  test("starts the configured tracker, orchestrator, and optional dashboard", async () => {
    const harness = runtimeHarness();
    const runtime = await startRuntime([acknowledgementFlag, "--logs-root", "tmp/logs", "--port", "0", "config/WORKFLOW.md"], harness.deps(cwd));

    assert.equal(harness.accessedPath, path.join(cwd, "config/WORKFLOW.md"));
    assert.equal(harness.loadedPath, path.join(cwd, "config/WORKFLOW.md"));
    assert.equal(harness.configuredLogFile, path.join(cwd, "tmp/logs", "log", "symphony.log"));
    assert.equal(harness.orchestratorPrompt, "Handle {{issue.identifier}}");
    assert.equal(harness.trackerKind, "memory");
    assert.equal(harness.trackerLoggerReceived, true);
    assert.equal(harness.orchestratorLoggerReceived, true);
    assert.equal(harness.httpHost, "0.0.0.0");
    assert.equal(harness.httpPort, 0);
    assert.equal(harness.orchestratorStartCount, 1);
    assert.equal(harness.serverStartCount, 1);
    assert.equal(harness.statusDashboardStartCount, 1);
    assert.equal(harness.statusDashboardUrl, "http://127.0.0.1:41235/");
    assert.match(harness.stderr, /http:\/\/0\.0\.0\.0:41235\//);
    assert.equal(runtime.server, harness.server);
    assert.equal(runtime.statusDashboard, harness.statusDashboard);
  });

  test("installs signal handlers that stop the runtime once", async () => {
    const harness = runtimeHarness();
    const signals = new Map<"SIGINT" | "SIGTERM", () => void>();
    let exitCode: number | undefined;
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    await main([acknowledgementFlag, "--port", "4000", "WORKFLOW.md"], {
      ...harness.deps(cwd),
      signalSink: {
        once: (signal, listener) => {
          signals.set(signal, listener);
        }
      },
      exit: (code) => {
        exitCode = code;
        resolveExit();
      }
    });

    assert.equal(signals.has("SIGINT"), true);
    assert.equal(signals.has("SIGTERM"), true);

    signals.get("SIGTERM")?.();
    await exited;
    signals.get("SIGINT")?.();

    assert.equal(harness.orchestratorStopCount, 1);
    assert.equal(harness.configuredLogFile, path.join(cwd, "log", "symphony.log"));
    assert.equal(harness.statusDashboardStopCount, 1);
    assert.equal(harness.offlineRenderCount, 1);
    assert.equal(harness.serverStopCount, 1);
    assert.equal(exitCode, 0);
  });

  test("default runtime wiring starts local HTTP, status dashboard, and log file", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-cli-defaults-"));
    const workflowPath = path.join(tmp, "WORKFLOW.md");
    await writeFile(
      workflowPath,
      `---
tracker:
  kind: memory
workspace:
  root: ${JSON.stringify(path.join(tmp, "workspaces"))}
polling:
  interval_ms: 60000
server:
  host: 127.0.0.1
  port: 0
observability:
  dashboard_enabled: true
  refresh_ms: 60000
  render_interval_ms: 16
---
Handle {{ issue.identifier }}
`,
      "utf8"
    );

    const stdoutWrite = process.stdout.write;
    let stdout = "";
    (process.stdout.write as unknown as (chunk: string) => boolean) = (chunk: string) => {
      stdout += chunk;
      return true;
    };

    const stderr = { text: "", write(chunk: string): void { this.text += chunk; } };
    const runtime = await startRuntime([acknowledgementFlag, workflowPath], { cwd: tmp, stderr });

    try {
      assert.equal(runtime.parsed.workflowPath, workflowPath);
      assert.equal(runtime.server !== null, true);
      assert.equal(runtime.statusDashboard !== null, true);
      assert.match(stderr.text, /Symphony dashboard listening on http:\/\/127\.0\.0\.1:\d+\//);

      await runtime.statusDashboard?.renderOfflineStatus?.();
      assert.match(stdout, /\x1B\[H\x1B\[2J/);
      assert.match(stdout, /app_status=offline/);
    } finally {
      runtime.statusDashboard?.stop();
      runtime.orchestrator.stop();
      await runtime.server?.stop();
      process.stdout.write = stdoutWrite;
    }
  });
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function runtimeHarness(): {
  accessedPath: string | null;
  loadedPath: string | null;
  trackerKind: string | null;
  orchestratorPrompt: string | null;
  trackerLoggerReceived: boolean;
  orchestratorLoggerReceived: boolean;
  orchestratorStartCount: number;
  orchestratorStopCount: number;
  httpHost: string | null;
  httpPort: number | null;
  serverStartCount: number;
  serverStopCount: number;
  statusDashboardStartCount: number;
  statusDashboardStopCount: number;
  statusDashboardUrl: string | null;
  offlineRenderCount: number;
  configuredLogFile: string | null;
  stderr: string;
  server: CliHttpServer;
  statusDashboard: CliStatusDashboard;
  logger: RuntimeLogger;
  deps: (cwd: string) => CliRuntimeDeps;
} {
  const workflow: WorkflowDefinition = {
    config: {
      tracker: { kind: "memory" },
      polling: { intervalMs: 60_000 },
      workspace: { root: "tmp/workspaces" },
      server: { host: "0.0.0.0", port: null }
    },
    prompt: "Handle {{issue.identifier}}",
    promptTemplate: "Handle {{issue.identifier}}"
  };
  const orchestrator = fakeCliOrchestrator();
  const harness = {
    accessedPath: null as string | null,
    loadedPath: null as string | null,
    trackerKind: null as string | null,
    orchestratorPrompt: null as string | null,
    trackerLoggerReceived: false,
    orchestratorLoggerReceived: false,
    orchestratorStartCount: 0,
    orchestratorStopCount: 0,
    httpHost: null as string | null,
    httpPort: null as number | null,
    serverStartCount: 0,
    serverStopCount: 0,
    statusDashboardStartCount: 0,
    statusDashboardStopCount: 0,
    statusDashboardUrl: null as string | null,
    offlineRenderCount: 0,
    configuredLogFile: null as string | null,
    stderr: "",
    server: {
      start: async () => {
        harness.serverStartCount += 1;
        return 41_235;
      },
      stop: async () => {
        harness.serverStopCount += 1;
      }
    },
    statusDashboard: {
      start: () => {
        harness.statusDashboardStartCount += 1;
      },
      stop: () => {
        harness.statusDashboardStopCount += 1;
      },
      notifyUpdate: () => undefined,
      renderOfflineStatus: () => {
        harness.offlineRenderCount += 1;
      }
    },
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warning: () => undefined,
      error: () => undefined
    },
    deps: (cwd: string): CliRuntimeDeps => ({
      cwd,
      stderr: {
        write: (chunk) => {
          harness.stderr += chunk;
        }
      },
      accessFile: async (filePath) => {
        harness.accessedPath = filePath;
      },
      loadWorkflowFile: async (filePath) => {
        harness.loadedPath = filePath;
        return workflow;
      },
      parseWorkflowConfig: parseConfig,
      createTracker: (settings, opts = {}) => {
        harness.trackerKind = settings.tracker.kind;
        harness.trackerLoggerReceived = opts.logger === harness.logger;
        return new MemoryTracker();
      },
      createOrchestrator: ({ promptTemplate, logger }) => {
        harness.orchestratorPrompt = promptTemplate;
        harness.orchestratorLoggerReceived = logger === harness.logger;
        return {
          ...orchestrator,
          start: () => {
            harness.orchestratorStartCount += 1;
          },
          stop: () => {
            harness.orchestratorStopCount += 1;
          }
        };
      },
      createHttpServer: ({ host, port }) => {
        harness.httpHost = host;
        harness.httpPort = port;
        return harness.server;
      },
      createStatusDashboard: ({ dashboardUrl }) => {
        harness.statusDashboardUrl = dashboardUrl;
        return harness.statusDashboard;
      },
      configureLogFile: async (filePath) => {
        harness.configuredLogFile = filePath;
        return harness.logger;
      }
    })
  };
  return harness;
}

function fakeCliOrchestrator(): Omit<CliOrchestrator, "start" | "stop"> {
  const observable: ObservableOrchestrator = {
    snapshot: async () => ({
      running: [],
      retrying: [],
      codex_totals: {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        secondsRunning: 0
      },
      rate_limits: null,
      polling: {
        checking: false,
        next_poll_in_ms: null,
        poll_interval_ms: 60_000
      }
    }),
    requestRefresh: async () => ({
      queued: true,
      coalesced: false,
      requested_at: new Date("2026-05-07T00:00:00.000Z"),
      operations: ["poll", "reconcile"]
    })
  };
  return observable;
}
