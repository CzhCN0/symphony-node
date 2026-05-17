import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { canonicalize } from "../path-safety.js";

export interface TrackerSettings {
  kind: string | null;
  endpoint: string;
  apiKey: string | null;
  projectSlug: string | null;
  assignee: string | null;
  activeStates: string[];
  terminalStates: string[];
}

export interface PollingSettings {
  intervalMs: number;
}

export interface WorkspaceSettings {
  root: string;
}

export interface WorkerSettings {
  sshHosts: string[];
  maxConcurrentAgentsPerHost: number | null;
}

export interface AgentSettings {
  maxConcurrentAgents: number;
  maxTurns: number;
  maxRetryBackoffMs: number;
  maxConcurrentAgentsByState: Record<string, number>;
}

export interface CodexSettings {
  command: string;
  approvalPolicy: string | Record<string, unknown>;
  threadSandbox: string;
  turnSandboxPolicy: Record<string, unknown> | null;
  turnTimeoutMs: number;
  readTimeoutMs: number;
  stallTimeoutMs: number;
}

export interface HooksSettings {
  afterCreate: string | null;
  beforeRun: string | null;
  afterRun: string | null;
  beforeRemove: string | null;
  timeoutMs: number;
}

export interface ObservabilitySettings {
  dashboardEnabled: boolean;
  refreshMs: number;
  renderIntervalMs: number;
}

export interface ServerSettings {
  port: number | null;
  host: string;
}

export interface SymphonySettings {
  tracker: TrackerSettings;
  polling: PollingSettings;
  workspace: WorkspaceSettings;
  worker: WorkerSettings;
  agent: AgentSettings;
  codex: CodexSettings;
  hooks: HooksSettings;
  observability: ObservabilitySettings;
  server: ServerSettings;
}

export interface ParseConfigOptions {
  env?: NodeJS.ProcessEnv;
  workflowDir?: string;
  tmpDir?: string;
  homeDir?: string;
}

const unknownRecord = z.record(z.string(), z.unknown());

const rootSchema = z
  .object({
    tracker: unknownRecord.optional(),
    polling: unknownRecord.optional(),
    workspace: unknownRecord.optional(),
    worker: unknownRecord.optional(),
    agent: unknownRecord.optional(),
    codex: unknownRecord.optional(),
    hooks: unknownRecord.optional(),
    observability: unknownRecord.optional(),
    server: unknownRecord.optional()
  })
  .passthrough();

export function parseConfig(rawConfig: Record<string, unknown>, opts: ParseConfigOptions = {}): SymphonySettings {
  const normalized = dropNilValues(normalizeConfigKeys(rawConfig));
  const parsed = rootSchema.parse(normalized);
  const env = opts.env ?? process.env;
  const tmpDir = opts.tmpDir ?? os.tmpdir();
  const homeDir = opts.homeDir ?? os.homedir();
  const workflowDir = opts.workflowDir ?? process.cwd();
  const defaultWorkspaceRoot = path.join(tmpDir, "symphony_workspaces");

  return {
    tracker: parseTracker(parsed.tracker ?? {}, env),
    polling: parsePolling(parsed.polling ?? {}),
    workspace: parseWorkspace(parsed.workspace ?? {}, {
      env,
      homeDir,
      workflowDir,
      defaultWorkspaceRoot
    }),
    worker: parseWorker(parsed.worker ?? {}),
    agent: parseAgent(parsed.agent ?? {}),
    codex: parseCodex(parsed.codex ?? {}),
    hooks: parseHooks(parsed.hooks ?? {}),
    observability: parseObservability(parsed.observability ?? {}),
    server: parseServer(parsed.server ?? {})
  };
}

export function validateDispatchConfig(settings: SymphonySettings): void {
  if (settings.tracker.kind === null) {
    throw new Error("missing_tracker_kind");
  }

  if (!["linear", "memory"].includes(settings.tracker.kind)) {
    throw new Error(`unsupported_tracker_kind:${settings.tracker.kind}`);
  }

  if (settings.tracker.kind === "linear" && settings.tracker.apiKey === null) {
    throw new Error("missing_linear_api_token");
  }

  if (settings.tracker.kind === "linear" && settings.tracker.projectSlug === null) {
    throw new Error("missing_linear_project_slug");
  }

  if (settings.codex.command.trim() === "") {
    throw new Error("missing_codex_command");
  }
}

export async function resolveRuntimeTurnSandboxPolicy(
  settings: SymphonySettings,
  workspace?: string | null,
  opts: { remote?: boolean } = {}
): Promise<Record<string, unknown>> {
  if (settings.codex.turnSandboxPolicy !== null) {
    return settings.codex.turnSandboxPolicy;
  }

  const root = workspace && workspace !== "" ? workspace : settings.workspace.root;
  const writableRoot = opts.remote === true ? root : await canonicalize(root);
  return defaultTurnSandboxPolicy(writableRoot);
}

export function normalizeIssueState(stateName: string): string {
  return stateName.toLowerCase();
}

export function normalizeStateLimits(limits: unknown): Record<string, number> {
  if (!isRecord(limits)) {
    return {};
  }

  const normalized: Record<string, number> = {};

  for (const [stateName, limit] of Object.entries(limits)) {
    if (typeof limit === "number" && Number.isInteger(limit) && limit > 0 && stateName.trim() !== "") {
      normalized[normalizeIssueState(stateName)] = limit;
    }
  }

  return normalized;
}

function parseTracker(input: Record<string, unknown>, env: NodeJS.ProcessEnv): TrackerSettings {
  return {
    kind: optionalString(input.kind),
    endpoint: optionalString(input.endpoint) ?? "https://api.linear.app/graphql",
    apiKey: resolveSecretSetting(optionalString(input.apiKey), env.LINEAR_API_KEY, env),
    projectSlug: optionalString(input.projectSlug),
    assignee: resolveSecretSetting(optionalString(input.assignee), env.LINEAR_ASSIGNEE, env),
    activeStates: stringArray(input.activeStates, ["Todo", "In Progress"]),
    terminalStates: stringArray(input.terminalStates, ["Closed", "Cancelled", "Canceled", "Duplicate", "Done"])
  };
}

function parsePolling(input: Record<string, unknown>): PollingSettings {
  return {
    intervalMs: positiveInteger(input.intervalMs, 30_000, "polling.interval_ms")
  };
}

function parseWorkspace(
  input: Record<string, unknown>,
  opts: {
    env: NodeJS.ProcessEnv;
    homeDir: string;
    workflowDir: string;
    defaultWorkspaceRoot: string;
  }
): WorkspaceSettings {
  return {
    root: resolvePathValue(optionalString(input.root), opts)
  };
}

function parseWorker(input: Record<string, unknown>): WorkerSettings {
  return {
    sshHosts: stringArray(input.sshHosts, []),
    maxConcurrentAgentsPerHost: nullablePositiveInteger(input.maxConcurrentAgentsPerHost)
  };
}

function parseAgent(input: Record<string, unknown>): AgentSettings {
  return {
    maxConcurrentAgents: positiveInteger(input.maxConcurrentAgents, 10, "agent.max_concurrent_agents"),
    maxTurns: positiveInteger(input.maxTurns, 20, "agent.max_turns"),
    maxRetryBackoffMs: positiveInteger(input.maxRetryBackoffMs, 300_000, "agent.max_retry_backoff_ms"),
    maxConcurrentAgentsByState: normalizeStateLimits(input.maxConcurrentAgentsByState)
  };
}

function parseCodex(input: Record<string, unknown>): CodexSettings {
  return {
    command: optionalString(input.command) ?? "codex app-server",
    approvalPolicy:
      stringOrRecord(input.approvalPolicy) ?? {
        reject: {
          sandbox_approval: true,
          rules: true,
          mcp_elicitations: true
        }
      },
    threadSandbox: optionalString(input.threadSandbox) ?? "workspace-write",
    turnSandboxPolicy: isRecord(input.turnSandboxPolicy) ? input.turnSandboxPolicy : null,
    turnTimeoutMs: positiveInteger(input.turnTimeoutMs, 3_600_000, "codex.turn_timeout_ms"),
    readTimeoutMs: positiveInteger(input.readTimeoutMs, 5_000, "codex.read_timeout_ms"),
    stallTimeoutMs: nonNegativeInteger(input.stallTimeoutMs, 300_000, "codex.stall_timeout_ms")
  };
}

function parseHooks(input: Record<string, unknown>): HooksSettings {
  return {
    afterCreate: optionalString(input.afterCreate),
    beforeRun: optionalString(input.beforeRun),
    afterRun: optionalString(input.afterRun),
    beforeRemove: optionalString(input.beforeRemove),
    timeoutMs: positiveInteger(input.timeoutMs, 60_000, "hooks.timeout_ms")
  };
}

function parseObservability(input: Record<string, unknown>): ObservabilitySettings {
  return {
    dashboardEnabled: optionalBoolean(input.dashboardEnabled) ?? true,
    refreshMs: positiveInteger(input.refreshMs, 1_000, "observability.refresh_ms"),
    renderIntervalMs: positiveInteger(input.renderIntervalMs, 16, "observability.render_interval_ms")
  };
}

function parseServer(input: Record<string, unknown>): ServerSettings {
  return {
    port: nullableNonNegativeInteger(input.port),
    host: optionalString(input.host) ?? "127.0.0.1"
  };
}

function defaultTurnSandboxPolicy(workspaceRoot: string): Record<string, unknown> {
  return {
    type: "workspaceWrite",
    writableRoots: [workspaceRoot],
    readOnlyAccess: { type: "fullAccess" },
    networkAccess: false,
    excludeTmpdirEnvVar: false,
    excludeSlashTmp: false
  };
}

function resolveSecretSetting(
  value: string | null,
  fallback: string | undefined,
  env: NodeJS.ProcessEnv
): string | null {
  const resolved = value === null ? fallback : resolveEnvReference(value, fallback, env);
  return normalizeSecretValue(resolved);
}

function resolveEnvReference(
  value: string,
  fallback: string | undefined,
  env: NodeJS.ProcessEnv
): string | undefined | null {
  const envName = envReferenceName(value);

  if (envName === null) {
    return value;
  }

  const envValue = env[envName];
  return envValue === undefined ? fallback : envValue;
}

function resolvePathValue(
  value: string | null,
  opts: {
    env: NodeJS.ProcessEnv;
    homeDir: string;
    workflowDir: string;
    defaultWorkspaceRoot: string;
  }
): string {
  let selected = value;

  if (selected !== null) {
    const envName = envReferenceName(selected);
    if (envName !== null) {
      selected = opts.env[envName] ?? null;
    }
  }

  if (selected === null || selected.trim() === "") {
    selected = opts.defaultWorkspaceRoot;
  }

  return selected === opts.defaultWorkspaceRoot ? path.normalize(selected) : selected;
}

function envReferenceName(value: string): string | null {
  if (!value.startsWith("$")) {
    return null;
  }

  const envName = value.slice(1);
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName) ? envName : null;
}

function normalizeSecretValue(value: string | undefined | null): string | null {
  if (typeof value !== "string") {
    return null;
  }

  return value === "" ? null : value;
}

function normalizeConfigKeys(value: Record<string, unknown>): Record<string, unknown> {
  return normalizeKeysAtPath(value, []);
}

function normalizeKeysAtPath(value: Record<string, unknown>, pathSegments: string[]): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};

  for (const [rawKey, rawValue] of Object.entries(value)) {
    const normalizedKey = toCamelCase(rawKey);
    const nextPath = [...pathSegments, normalizedKey];
    normalized[normalizedKey] = normalizeNestedKeys(rawValue, nextPath);
  }

  return normalized;
}

function normalizeNestedKeys(value: unknown, pathSegments: string[]): unknown {
  if (isCodexPassThroughPath(pathSegments)) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => normalizeNestedKeys(item, pathSegments));
  }

  if (isRecord(value)) {
    return normalizeKeysAtPath(value, pathSegments);
  }

  return value;
}

function isCodexPassThroughPath(pathSegments: string[]): boolean {
  const joined = pathSegments.join(".");
  return joined === "codex.approvalPolicy" || joined === "codex.turnSandboxPolicy";
}

function dropNilValues(value: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};

  for (const [key, nested] of Object.entries(value)) {
    const normalized = dropNilNested(nested);
    if (normalized !== undefined && normalized !== null) {
      output[key] = normalized;
    }
  }

  return output;
}

function dropNilNested(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(dropNilNested);
  }

  if (isRecord(value)) {
    return dropNilValues(value);
  }

  return value;
}

function toCamelCase(key: string): string {
  return key.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function stringOrRecord(value: unknown): string | Record<string, unknown> | null {
  if (typeof value === "string") {
    return value;
  }

  if (isRecord(value)) {
    return value;
  }

  return null;
}

function stringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) {
    return fallback;
  }

  return value.filter((item): item is string => typeof item === "string");
}

function positiveInteger(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null) {
    return fallback;
  }

  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }

  throw new Error(`${label} must be a positive integer`);
}

function nonNegativeInteger(value: unknown, fallback: number, label: string): number {
  if (value === undefined || value === null) {
    return fallback;
  }

  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }

  throw new Error(`${label} must be a non-negative integer`);
}

function nullablePositiveInteger(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return value;
  }

  throw new Error("value must be a positive integer");
}

function nullableNonNegativeInteger(value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }

  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value;
  }

  throw new Error("value must be a non-negative integer");
}
