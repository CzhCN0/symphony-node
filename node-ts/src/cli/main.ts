import path from "node:path";
import { access } from "node:fs/promises";
import type { WorkflowDefinition } from "../domain.js";
import { loadWorkflow } from "../workflow.js";
import { parseConfig as parseRuntimeConfig, type SymphonySettings } from "../config/schema.js";
import { MemoryTracker } from "../tracker/memory.js";
import { LinearAdapter } from "../linear/adapter.js";
import type { TrackerAdapter } from "../tracker/tracker.js";
import { Orchestrator } from "../orchestrator/orchestrator.js";
import { ObservabilityHttpServer } from "../observability/http-server.js";
import type { ObservableOrchestrator } from "../observability/presenter.js";
import { StatusDashboard, dashboardUrl } from "../observability/status-dashboard.js";
import { configureLogFile, defaultLogFile, type RuntimeLogger } from "../log-file.js";

export const acknowledgementFlag = "--i-understand-that-this-will-be-running-without-the-usual-guardrails";

export interface CliOrchestrator extends ObservableOrchestrator {
  start(): void;
  stop(): void;
}

export interface CliStatusDashboard {
  start(): void;
  stop(): void;
  notifyUpdate?(): void;
  renderOfflineStatus?(): Promise<void> | void;
}

export interface CliHttpServer {
  start(): Promise<number>;
  stop(): Promise<void>;
}

export interface StartedRuntime {
  parsed: ParsedArgs;
  settings: SymphonySettings;
  orchestrator: CliOrchestrator;
  server: CliHttpServer | null;
  statusDashboard: CliStatusDashboard | null;
}

export interface CliRuntimeDeps {
  cwd?: string;
  stderr?: { write(chunk: string): unknown };
  signalSink?: { once(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown };
  exit?: (code?: number) => void;
  accessFile?: (filePath: string) => Promise<void>;
  loadWorkflowFile?: (filePath: string) => Promise<WorkflowDefinition>;
  parseWorkflowConfig?: typeof parseRuntimeConfig;
  createTracker?: (settings: SymphonySettings, opts?: { logger?: RuntimeLogger }) => TrackerAdapter;
  createOrchestrator?: (opts: {
    settings: SymphonySettings;
    tracker: TrackerAdapter;
    promptTemplate: string;
    onUpdate?: () => void;
    logger?: RuntimeLogger;
  }) => CliOrchestrator;
  createHttpServer?: (opts: {
    orchestrator: ObservableOrchestrator;
    host: string;
    port: number;
  }) => CliHttpServer;
  createStatusDashboard?: (opts: {
    orchestrator: ObservableOrchestrator;
    settings: SymphonySettings;
    dashboardUrl: string | null;
  }) => CliStatusDashboard;
  configureLogFile?: (filePath: string) => Promise<RuntimeLogger | void>;
}

export async function main(argv = process.argv.slice(2), deps: CliRuntimeDeps = {}): Promise<void> {
  const runtime = await startRuntime(argv, deps);
  installShutdownHandlers(runtime, deps);
}

export async function startRuntime(argv = process.argv.slice(2), deps: CliRuntimeDeps = {}): Promise<StartedRuntime> {
  const parsed = parseArgs(argv, deps.cwd ?? process.cwd());

  if (!parsed.acknowledged) {
    throw new Error(acknowledgementBanner());
  }

  const accessFile = deps.accessFile ?? access;
  const loadWorkflowFile = deps.loadWorkflowFile ?? loadWorkflow;
  const parseWorkflowConfig = deps.parseWorkflowConfig ?? parseRuntimeConfig;
  const createTracker = deps.createTracker ?? trackerForSettings;
  const createOrchestrator = deps.createOrchestrator ?? defaultOrchestrator;
  const createHttpServer = deps.createHttpServer ?? defaultHttpServer;
  const createStatusDashboard = deps.createStatusDashboard ?? defaultStatusDashboard;
  const setupLogFile = deps.configureLogFile ?? defaultConfigureLogFile;
  const stderr = deps.stderr ?? process.stderr;

  const logsRoot = parsed.logsRoot ?? (deps.cwd ?? process.cwd());
  const configuredLogger = await setupLogFile(defaultLogFile(logsRoot));
  const logger = configuredLogger ?? null;

  await accessFile(parsed.workflowPath);
  const workflow = await loadWorkflowFile(parsed.workflowPath);
  const settings = parseWorkflowConfig(workflow.config, {
    workflowDir: path.dirname(parsed.workflowPath)
  });
  const tracker = createTracker(settings, logger === null ? undefined : { logger });
  let statusDashboard: CliStatusDashboard | null = null;
  const orchestrator = createOrchestrator({
    settings,
    tracker,
    promptTemplate: workflow.promptTemplate,
    onUpdate: () => statusDashboard?.notifyUpdate?.(),
    ...(logger === null ? {} : { logger })
  });

  let server: CliHttpServer | null = null;
  let dashboardLink: string | null = null;
  const serverPort = parsed.port ?? settings.server.port;
  if (serverPort !== null) {
    server = createHttpServer({
      orchestrator,
      host: settings.server.host,
      port: serverPort
    });
    const boundPort = await server.start();
    dashboardLink = dashboardUrl(settings.server.host, serverPort, boundPort);
    stderr.write(`Symphony dashboard listening on http://${settings.server.host}:${boundPort}/\n`);
  }

  if (settings.observability.dashboardEnabled) {
    statusDashboard = createStatusDashboard({
      orchestrator,
      settings,
      dashboardUrl: dashboardLink
    });
    statusDashboard.start();
  }

  orchestrator.start();

  return {
    parsed,
    settings,
    orchestrator,
    server,
    statusDashboard
  };
}

function installShutdownHandlers(runtime: StartedRuntime, deps: CliRuntimeDeps): void {
  const signalSink = deps.signalSink ?? process;
  const exit = deps.exit ?? ((code = 0) => process.exit(code));
  let shutdownStarted = false;

  const shutdown = async () => {
    if (shutdownStarted) {
      return;
    }

    shutdownStarted = true;
    runtime.orchestrator.stop();
    runtime.statusDashboard?.stop();
    await runtime.statusDashboard?.renderOfflineStatus?.();
    await runtime.server?.stop();
    exit(0);
  };

  signalSink.once("SIGINT", () => void shutdown());
  signalSink.once("SIGTERM", () => void shutdown());
}

interface ParsedArgs {
  workflowPath: string;
  port: number | null;
  logsRoot: string | null;
  acknowledged: boolean;
}

export function parseArgs(argv: string[], cwd = process.cwd()): ParsedArgs {
  let workflowPath = path.resolve(cwd, "WORKFLOW.md");
  let port: number | null = null;
  let logsRoot: string | null = null;
  let acknowledged = false;
  let positionalSeen = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === acknowledgementFlag) {
      acknowledged = true;
    } else if (arg === "--port") {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new Error(usageMessage());
      }
      port = Number.parseInt(value, 10);
      if (!Number.isInteger(port) || port < 0) {
        throw new Error(usageMessage());
      }
      index += 1;
    } else if (arg === "--logs-root") {
      const value = argv[index + 1];
      if (value === undefined || value.trim() === "" || value.startsWith("--")) {
        throw new Error(usageMessage());
      }
      logsRoot = path.resolve(cwd, value.trim());
      index += 1;
    } else if (arg?.startsWith("--")) {
      throw new Error(usageMessage());
    } else if (arg) {
      if (positionalSeen) {
        throw new Error(usageMessage());
      }
      workflowPath = path.resolve(cwd, arg);
      positionalSeen = true;
    }
  }

  return { workflowPath, port, logsRoot, acknowledged };
}

export function usageMessage(): string {
  return "Usage: symphony [--logs-root <path>] [--port <port>] [path-to-WORKFLOW.md]";
}

export function acknowledgementBanner(): string {
  return [
    "This Symphony implementation is a low key engineering preview.",
    "Codex will run without any guardrails.",
    "Symphony Node.js is not a supported product and is presented as-is.",
    `To proceed, start with \`${acknowledgementFlag}\` CLI argument`
  ].join("\n");
}

function trackerForSettings(settings: SymphonySettings, opts: { logger?: RuntimeLogger } = {}): TrackerAdapter {
  return settings.tracker.kind === "memory" ? new MemoryTracker() : new LinearAdapter(settings, opts);
}

function defaultOrchestrator(opts: {
  settings: SymphonySettings;
  tracker: TrackerAdapter;
  promptTemplate: string;
  onUpdate?: () => void;
  logger?: RuntimeLogger;
}): CliOrchestrator {
  return new Orchestrator(opts);
}

function defaultHttpServer(opts: {
  orchestrator: ObservableOrchestrator;
  host: string;
  port: number;
}): CliHttpServer {
  return new ObservabilityHttpServer(opts);
}

function defaultStatusDashboard(opts: {
  orchestrator: ObservableOrchestrator;
  settings: SymphonySettings;
  dashboardUrl: string | null;
}): CliStatusDashboard {
  return new StatusDashboard({
    orchestrator: opts.orchestrator,
    refreshMs: opts.settings.observability.refreshMs,
    renderIntervalMs: opts.settings.observability.renderIntervalMs,
    maxAgents: opts.settings.agent.maxConcurrentAgents,
    projectSlug: opts.settings.tracker.projectSlug,
    dashboardUrl: opts.dashboardUrl,
    render: defaultTerminalRender
  });
}

function defaultTerminalRender(content: string): void {
  process.stdout.write(`\x1B[H\x1B[2J${content}\n`);
}

async function defaultConfigureLogFile(filePath: string): Promise<RuntimeLogger> {
  return configureLogFile({ filePath });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
