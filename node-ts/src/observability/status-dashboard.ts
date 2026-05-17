import type { OrchestratorSnapshot, RetrySnapshotEntry, RunningSnapshotEntry } from "../orchestrator/orchestrator.js";

const ansiPattern = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const controlPattern = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const throughputWindowMs = 5_000;
const throughputGraphWindowMs = 10 * 60 * 1_000;
const throughputGraphColumns = 24;
const sparklineBlocks = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"] as const;
const runningIdWidth = 8;
const runningStageWidth = 14;
const runningPidWidth = 8;
const runningAgeWidth = 12;
const runningTokensWidth = 10;
const runningSessionWidth = 14;
const runningEventDefaultWidth = 44;
const runningEventMinWidth = 12;
const runningRowChromeWidth = 10;
const defaultTerminalColumns =
  runningIdWidth +
  runningStageWidth +
  runningPidWidth +
  runningAgeWidth +
  runningTokensWidth +
  runningSessionWidth +
  runningRowChromeWidth +
  runningEventDefaultWidth;

export type TokenSample = readonly [number, number];

export interface FormatSnapshotOptions {
  tps?: number;
  maxAgents?: number;
  projectSlug?: string | null;
  dashboardUrl?: string | null;
  terminalColumns?: number | null;
}

export interface StatusDashboardOrchestrator {
  snapshot(): Promise<OrchestratorSnapshot>;
}

export interface StatusDashboardOptions extends Omit<FormatSnapshotOptions, "tps"> {
  orchestrator?: StatusDashboardOrchestrator;
  enabled?: boolean;
  refreshMs?: number;
  renderIntervalMs?: number;
  render?: (content: string) => unknown | Promise<unknown>;
  nowMs?: () => number;
}

export function sanitizeStatusText(value: unknown): string {
  return stringifyStatusValue(value)
    .replace(ansiPattern, "")
    .replace(controlPattern, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export class StatusDashboard {
  private readonly orchestrator: StatusDashboardOrchestrator | null;
  private readonly render: (content: string) => unknown | Promise<unknown>;
  private readonly nowMs: () => number;
  private readonly formatOptions: Omit<FormatSnapshotOptions, "tps">;
  private enabled: boolean;
  private refreshMs: number;
  private renderIntervalMs: number;
  private tickTimer: ReturnType<typeof setTimeout> | null = null;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenSamples: TokenSample[] = [];
  private lastTpsSecond: number | null = null;
  private lastTpsValue: number | null = null;
  private lastRenderedContent: string | null = null;
  private lastRenderedAtMs: number | null = null;
  private pendingContent: string | null = null;
  private lastSnapshotFingerprint: string | null = null;

  constructor(opts: StatusDashboardOptions = {}) {
    this.orchestrator = opts.orchestrator ?? null;
    this.render = opts.render ?? ((content) => process.stdout.write(`${content}\n`));
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.enabled = opts.enabled ?? true;
    this.refreshMs = opts.refreshMs ?? 1_000;
    this.renderIntervalMs = opts.renderIntervalMs ?? 16;
    this.formatOptions = snapshotFormatOptions(opts);
  }

  start(): void {
    if (!this.enabled || this.tickTimer !== null) {
      return;
    }
    this.scheduleTick(this.refreshMs);
  }

  stop(): void {
    if (this.tickTimer !== null) {
      clearTimeout(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.stop();
    } else {
      this.start();
    }
  }

  updateRuntimeConfig(opts: Pick<StatusDashboardOptions, "refreshMs" | "renderIntervalMs" | "enabled">): void {
    if (opts.refreshMs !== undefined) {
      this.refreshMs = opts.refreshMs;
    }
    if (opts.renderIntervalMs !== undefined) {
      this.renderIntervalMs = opts.renderIntervalMs;
    }
    if (opts.enabled !== undefined) {
      this.setEnabled(opts.enabled);
    }
  }

  notifyUpdate(): void {
    if (!this.enabled) {
      return;
    }
    void this.refresh();
  }

  async renderOfflineStatus(): Promise<void> {
    try {
      await this.render(offlineStatusContent());
    } catch {
      // Offline status is best-effort during shutdown.
    }
  }

  async refresh(snapshot?: OrchestratorSnapshot | null, nowMs = this.nowMs()): Promise<void> {
    if (!this.enabled) {
      return;
    }

    const snapshotData = snapshot === undefined ? await this.snapshotPayload() : snapshot;
    await this.maybeRender(snapshotData, nowMs);
  }

  async flushPending(nowMs = this.nowMs()): Promise<void> {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pendingContent === null) {
      return;
    }
    const content = this.pendingContent;
    await this.renderContent(content, nowMs);
  }

  private scheduleTick(delayMs: number): void {
    this.tickTimer = setTimeout(() => {
      this.tickTimer = null;
      void this.refresh().finally(() => {
        if (this.enabled) {
          this.scheduleTick(this.refreshMs);
        }
      });
    }, delayMs);
  }

  private async snapshotPayload(): Promise<OrchestratorSnapshot | null> {
    if (this.orchestrator === null) {
      return null;
    }

    try {
      return await this.orchestrator.snapshot();
    } catch {
      return null;
    }
  }

  private async maybeRender(snapshot: OrchestratorSnapshot | null, nowMs: number): Promise<void> {
    this.updateTokenSamples(snapshot, nowMs);
    const currentTokens = snapshotTotalTokens(snapshot);
    const { second, tps } = throttledTps(this.lastTpsSecond, this.lastTpsValue, nowMs, this.tokenSamples, currentTokens);
    this.lastTpsSecond = second;
    this.lastTpsValue = tps;

    const snapshotFingerprint = fingerprintSnapshot(snapshot);
    if (snapshotFingerprint !== this.lastSnapshotFingerprint || this.periodicRerenderDue(nowMs)) {
      const content = formatSnapshotContent(snapshot, {
        ...this.formatOptions,
        tps
      });
      this.lastSnapshotFingerprint = snapshotFingerprint;
      await this.maybeEnqueueRender(content, nowMs);
    }
  }

  private updateTokenSamples(snapshot: OrchestratorSnapshot | null, nowMs: number): void {
    if (snapshot === null) {
      this.tokenSamples = pruneSamples(this.tokenSamples, nowMs);
      return;
    }
    this.tokenSamples = pruneGraphSamples([[nowMs, snapshot.codex_totals.totalTokens], ...this.tokenSamples], nowMs);
  }

  private async maybeEnqueueRender(content: string, nowMs: number): Promise<void> {
    if (content === this.lastRenderedContent) {
      return;
    }
    if (this.renderNow(nowMs)) {
      await this.renderContent(content, nowMs);
      return;
    }
    this.scheduleFlushRender(content, nowMs);
  }

  private renderNow(nowMs: number): boolean {
    if (this.lastRenderedAtMs === null && this.flushTimer === null) {
      return true;
    }
    if (this.lastRenderedAtMs !== null) {
      return nowMs - this.lastRenderedAtMs >= this.renderIntervalMs;
    }
    return false;
  }

  private scheduleFlushRender(content: string, nowMs: number): void {
    this.pendingContent = content;
    if (this.flushTimer !== null) {
      return;
    }
    const delayMs = this.flushDelayMs(nowMs);
    this.flushTimer = setTimeout(() => {
      void this.flushPending();
    }, delayMs);
  }

  private flushDelayMs(nowMs: number): number {
    if (this.lastRenderedAtMs === null) {
      return 1;
    }
    return Math.max(1, this.renderIntervalMs - (nowMs - this.lastRenderedAtMs));
  }

  private periodicRerenderDue(nowMs: number): boolean {
    return this.lastRenderedAtMs === null || nowMs - this.lastRenderedAtMs >= 1_000;
  }

  private async renderContent(content: string, nowMs: number): Promise<void> {
    try {
      await this.render(content);
      this.lastRenderedContent = content;
      this.lastRenderedAtMs = nowMs;
    } catch {
      // Dashboard rendering should never take the orchestrator down.
    } finally {
      this.pendingContent = null;
      this.flushTimer = null;
    }
  }
}

export function offlineStatusContent(): string {
  return ["╭─ SYMPHONY STATUS", "│ app_status=offline", closingBorder()].join("\n");
}

function snapshotFormatOptions(opts: StatusDashboardOptions): Omit<FormatSnapshotOptions, "tps"> {
  const formatOptions: Omit<FormatSnapshotOptions, "tps"> = {};
  if (opts.maxAgents !== undefined) {
    formatOptions.maxAgents = opts.maxAgents;
  }
  if (opts.projectSlug !== undefined) {
    formatOptions.projectSlug = opts.projectSlug;
  }
  if (opts.dashboardUrl !== undefined) {
    formatOptions.dashboardUrl = opts.dashboardUrl;
  }
  if (opts.terminalColumns !== undefined) {
    formatOptions.terminalColumns = opts.terminalColumns;
  }
  return formatOptions;
}

function pruneSamples(samples: readonly TokenSample[], nowMs: number): TokenSample[] {
  return samples.filter(([timestamp]) => timestamp >= nowMs - throughputWindowMs);
}

function pruneGraphSamples(samples: readonly TokenSample[], nowMs: number): TokenSample[] {
  return samples.filter(([timestamp]) => timestamp >= nowMs - Math.max(throughputWindowMs, throughputGraphWindowMs));
}

function snapshotTotalTokens(snapshot: OrchestratorSnapshot | null): number {
  return snapshot === null ? 0 : snapshot.codex_totals.totalTokens;
}

function fingerprintSnapshot(snapshot: OrchestratorSnapshot | null): string {
  return snapshot === null ? "offline" : JSON.stringify(snapshot);
}

export function rollingTps(samples: readonly TokenSample[], nowMs: number, currentTokens: number): number {
  const windowSamples = [[nowMs, currentTokens] as const, ...samples].filter(([timestamp]) => timestamp >= nowMs - throughputWindowMs);

  if (windowSamples.length < 2) {
    return 0.0;
  }

  const first = windowSamples[windowSamples.length - 1];
  if (first === undefined) {
    return 0.0;
  }

  const [startMs, startTokens] = first;
  const elapsedMs = nowMs - startMs;
  const deltaTokens = Math.max(0, currentTokens - startTokens);
  return elapsedMs <= 0 ? 0.0 : deltaTokens / (elapsedMs / 1_000);
}

export function throttledTps(
  lastSecond: number | null | undefined,
  lastValue: number | null | undefined,
  nowMs: number,
  tokenSamples: readonly TokenSample[],
  currentTokens: number
): { second: number; tps: number } {
  const second = Math.trunc(nowMs / 1_000);

  if (Number.isInteger(lastSecond) && lastSecond === second && typeof lastValue === "number") {
    return { second, tps: lastValue };
  }

  return { second, tps: rollingTps(tokenSamples, nowMs, currentTokens) };
}

export function formatTps(value: number): string {
  return groupThousands(String(Math.trunc(value)));
}

export function tpsGraph(samples: readonly TokenSample[], nowMs: number, currentTokens: number): string {
  const bucketMs = Math.trunc(throughputGraphWindowMs / throughputGraphColumns);
  const activeBucketStart = Math.trunc(nowMs / bucketMs) * bucketMs;
  const graphWindowStart = activeBucketStart - (throughputGraphColumns - 1) * bucketMs;

  const sortedSamples = [[nowMs, currentTokens] as const, ...samples]
    .filter(([timestamp]) => timestamp >= nowMs - Math.max(throughputWindowMs, throughputGraphWindowMs))
    .toSorted((left, right) => left[0] - right[0]);

  const rates: Array<{ timestamp: number; tps: number }> = [];
  for (let index = 0; index < sortedSamples.length - 1; index += 1) {
    const start = sortedSamples[index];
    const end = sortedSamples[index + 1];
    if (start === undefined || end === undefined) {
      continue;
    }
    const [startMs, startTokens] = start;
    const [endMs, endTokens] = end;
    const elapsedMs = endMs - startMs;
    const deltaTokens = Math.max(0, endTokens - startTokens);
    rates.push({
      timestamp: endMs,
      tps: elapsedMs <= 0 ? 0.0 : deltaTokens / (elapsedMs / 1_000)
    });
  }

  const bucketedTps = Array.from({ length: throughputGraphColumns }, (_, bucketIndex) => {
    const bucketStart = graphWindowStart + bucketIndex * bucketMs;
    const bucketEnd = bucketStart + bucketMs;
    const isLastBucket = bucketIndex === throughputGraphColumns - 1;
    const values = rates
      .filter(({ timestamp }) =>
        isLastBucket ? timestamp >= bucketStart && timestamp <= bucketEnd : timestamp >= bucketStart && timestamp < bucketEnd
      )
      .map(({ tps }) => tps);

    if (values.length === 0) {
      return 0.0;
    }
    return values.reduce((total, value) => total + value, 0) / values.length;
  });

  const maxTps = Math.max(0, ...bucketedTps);
  return bucketedTps
    .map((value) => {
      const index = maxTps <= 0 ? 0 : Math.round((value / maxTps) * (sparklineBlocks.length - 1));
      return sparklineBlocks[index] ?? sparklineBlocks[0];
    })
    .join("");
}

export function dashboardUrl(host: string, configuredPort: number | null, boundPort: number | null = null): string | null {
  const port = boundPort ?? configuredPort;
  if (!Number.isInteger(port) || port === null || port <= 0) {
    return null;
  }
  return `http://${dashboardUrlHost(host)}:${port}/`;
}

export function formatSnapshotContent(snapshot: OrchestratorSnapshot | null | undefined, opts: FormatSnapshotOptions = {}): string {
  const tps = opts.tps ?? 0.0;
  const terminalColumns = opts.terminalColumns ?? defaultTerminalColumns;

  if (snapshot === null || snapshot === undefined) {
    return [
      "╭─ SYMPHONY STATUS",
      "│ Orchestrator snapshot unavailable",
      `│ Throughput: ${formatTps(tps)} tps`,
      ...formatProjectLinkLines(opts.projectSlug ?? null, opts.dashboardUrl ?? null),
      formatProjectRefreshLine(null),
      closingBorder()
    ].join("\n");
  }

  const runningEventWidth = eventWidthForTerminal(terminalColumns);
  const runningRows = formatRunningRows(snapshot.running, runningEventWidth, terminalColumns);
  const runningToBackoffSpacer = snapshot.running.length === 0 ? [] : ["│"];
  const codexTotals = snapshot.codex_totals;
  const maxAgents = opts.maxAgents ?? 10;

  return [
    "╭─ SYMPHONY STATUS",
    `│ Agents: ${snapshot.running.length}/${maxAgents}`,
    `│ Throughput: ${formatTps(tps)} tps`,
    `│ Runtime: ${formatRuntimeSeconds(numberValue(codexTotals.secondsRunning, 0))}`,
    `│ Tokens: in ${formatCount(codexTotals.inputTokens)} | out ${formatCount(codexTotals.outputTokens)} | total ${formatCount(codexTotals.totalTokens)}`,
    `│ Rate Limits: ${formatRateLimits(snapshot.rate_limits)}`,
    ...formatProjectLinkLines(opts.projectSlug ?? null, opts.dashboardUrl ?? null),
    formatProjectRefreshLine(snapshot.polling),
    "├─ Running",
    "│",
    runningTableHeaderRow(runningEventWidth),
    runningTableSeparatorRow(runningEventWidth),
    ...runningRows,
    ...runningToBackoffSpacer,
    "├─ Backoff queue",
    "│",
    ...formatRetryRows(snapshot.retrying),
    closingBorder()
  ].join("\n");
}

export function humanizeCodexMessage(input: unknown): string {
  if (input === null || input === undefined) {
    return "no codex message yet";
  }

  const event = eventName(input);
  const payload = unwrapPayload(input);
  const base = humanizeCodexEvent(event, input, payload) ?? humanizePayload(payload, event);

  if (event === "approval_auto_approved") {
    return truncatePlain(`${base} auto-approved`, 140);
  }
  if (event === "tool_input_auto_answered") {
    return truncatePlain(`${base} auto-answered`, 140);
  }
  if (event === "tool_call_completed") {
    return `dynamic tool call completed (${toolName(payload)})`;
  }
  if (event === "tool_call_failed") {
    return `dynamic tool call failed (${toolName(payload)})`;
  }
  if (event === "unsupported_tool_call") {
    return `unsupported dynamic tool call rejected (${toolName(payload)})`;
  }

  return truncatePlain(base, 140);
}

export function formatRunningSummary(entry: RunningSnapshotEntry, terminalColumns = 115): string {
  const runningEventWidth = eventWidthForTerminal(terminalColumns);
  return formatRunningRow(entry, runningEventWidth, terminalColumns);
}

export function formatRuntimeSeconds(seconds: unknown): string {
  if (Number.isInteger(seconds)) {
    const safeSeconds = Math.max(0, Number(seconds));
    return `${Math.trunc(safeSeconds / 60)}m ${safeSeconds % 60}s`;
  }
  if (typeof seconds === "string") {
    return seconds;
  }
  return "0m 0s";
}

export function formatCount(value: unknown): string {
  if (value === null || value === undefined) {
    return "0";
  }
  if (Number.isInteger(value)) {
    return groupThousands(String(value));
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^-?\d+$/.test(trimmed)) {
      return groupThousands(trimmed);
    }
    return value;
  }
  return String(value);
}

export function formatRateLimits(rateLimits: unknown): string {
  if (rateLimits === null || rateLimits === undefined) {
    return "unavailable";
  }
  if (!isRecord(rateLimits)) {
    return truncatePlain(sanitizeStatusText(rateLimits), 80);
  }

  const limitId = mapValue(rateLimits, ["limit_id", "limitId", "limit_name", "limitName"]) ?? "unknown";
  const primary = formatRateLimitBucket(mapValue(rateLimits, ["primary"]));
  const secondary = formatRateLimitBucket(mapValue(rateLimits, ["secondary"]));
  const credits = formatRateLimitCredits(mapValue(rateLimits, ["credits"]));
  return `${String(limitId)} | primary ${primary} | secondary ${secondary} | ${credits}`;
}

function formatRateLimitsSummary(rateLimits: unknown): string {
  if (!isRecord(rateLimits)) {
    return "n/a";
  }
  const primary = formatRateLimitBucketSummary(mapValue(rateLimits, ["primary"]));
  const secondary = formatRateLimitBucketSummary(mapValue(rateLimits, ["secondary"]));
  if (primary !== null && secondary !== null) {
    return `primary ${primary}; secondary ${secondary}`;
  }
  if (primary !== null) {
    return `primary ${primary}`;
  }
  if (secondary !== null) {
    return `secondary ${secondary}`;
  }
  return "n/a";
}

function formatRateLimitBucketSummary(bucket: unknown): string | null {
  if (!isRecord(bucket)) {
    return null;
  }
  const usedPercent = mapValue(bucket, ["usedPercent"]);
  const windowMins = mapValue(bucket, ["windowDurationMins"]);
  if (typeof usedPercent === "number" && Number.isInteger(windowMins)) {
    return `${usedPercent}% / ${String(windowMins)}m`;
  }
  if (typeof usedPercent === "number") {
    return `${usedPercent}% used`;
  }
  return null;
}

function formatRunningRows(running: RunningSnapshotEntry[], runningEventWidth: number, terminalColumns: number): string[] {
  if (running.length === 0) {
    return ["│  No active agents", "│"];
  }

  return running
    .toSorted((left, right) => left.identifier.localeCompare(right.identifier))
    .map((entry) => formatRunningRow(entry, runningEventWidth, terminalColumns));
}

function formatRunningRow(entry: RunningSnapshotEntry, runningEventWidth: number, terminalColumns: number): string {
  const event = sanitizeStatusText(humanizeCodexMessage(entry.last_codex_message ?? entry.last_codex_event ?? "idle"));
  const line = [
    "│",
    "●",
    fixed(entry.identifier, runningIdWidth),
    fixed(entry.state ?? "unknown", runningStageWidth),
    fixed(entry.codex_app_server_pid ?? "n/a", runningPidWidth),
    fixed(formatRuntimeAndTurns(entry.runtime_seconds, entry.turn_count), runningAgeWidth),
    fixed(formatCount(entry.codex_total_tokens), runningTokensWidth, "right"),
    fixed(compactSessionId(entry.session_id), runningSessionWidth),
    fixed(event, runningEventWidth)
  ].join(" ");
  return fit(line, terminalColumns);
}

function humanizeCodexEvent(event: string | null, input: unknown, payload: unknown): string | null {
  const message = isRecord(input) && input.message !== undefined ? input.message : input;
  switch (event) {
    case "session_started":
      return sessionStartedText(payload);
    case "turn_input_required":
      return "turn blocked: waiting for user input";
    case "turn_ended_with_error":
      return `turn ended with error: ${formatReason(message)}`;
    case "startup_failed":
      return `startup failed: ${formatReason(message)}`;
    case "turn_failed":
      return turnFailedText(isRecord(payload) ? payload : {});
    case "turn_cancelled":
      return "turn cancelled";
    case "malformed":
      return "malformed JSON event from codex";
    default:
      return null;
  }
}

function humanizePayload(payload: unknown, event: string | null): string {
  if (!isRecord(payload)) {
    return sanitizeStatusText(payload ?? event ?? "idle");
  }

  const method = stringValue(payload.method);
  if (method === null) {
    const sessionId = stringValue(mapValue(payload, ["session_id", "sessionId"]));
    if (sessionId !== null) {
      return `session started (${sessionId})`;
    }
    if (isRecord(payload.error)) {
      return `error: ${formatErrorValue(payload.error)}`;
    }
    return sanitizeStatusText(payload);
  }

  if (method.startsWith("codex/event/")) {
    return humanizeCodexWrapperEvent(method.slice("codex/event/".length), payload);
  }

  switch (method) {
    case "turn/started":
      return turnStartedText(payload);
    case "thread/started":
      return threadStartedText(payload);
    case "turn/completed":
      return turnCompletedText(payload);
    case "turn/failed":
      return turnFailedText(payload);
    case "turn/cancelled":
      return "turn cancelled";
    case "turn/diff/updated":
      return turnDiffText(payload);
    case "turn/plan/updated":
      return turnPlanText(payload);
    case "thread/tokenUsage/updated":
      return threadTokenUsageText(payload);
    case "item/started":
      return itemLifecycleText("started", payload);
    case "item/completed":
      return itemLifecycleText("completed", payload);
    case "item/agentMessage/delta":
      return streamingEventText("agent message streaming", payload);
    case "item/plan/delta":
      return streamingEventText("plan streaming", payload);
    case "item/reasoning/summaryTextDelta":
      return streamingEventText("reasoning summary streaming", payload);
    case "item/reasoning/summaryPartAdded":
      return streamingEventText("reasoning summary section added", payload);
    case "item/reasoning/textDelta":
      return streamingEventText("reasoning text streaming", payload);
    case "item/commandExecution/outputDelta":
      return streamingEventText("command output streaming", payload);
    case "item/fileChange/outputDelta":
      return streamingEventText("file change output streaming", payload);
    case "item/commandExecution/requestApproval":
      return commandApprovalText(payload);
    case "item/fileChange/requestApproval":
      return fileChangeApprovalText(payload);
    case "item/tool/call":
      return `dynamic tool call requested (${toolName(payload)})`;
    case "item/tool/requestUserInput":
      return userInputText(payload);
    case "tool/requestUserInput":
      return userInputText(payload);
    case "account/updated":
      return `account updated (auth ${sanitizeStatusText(getPath(payload, ["params", "authMode"]) ?? "unknown")})`;
    case "account/rateLimits/updated":
      return `rate limits updated: ${formatRateLimitsSummary(getPath(payload, ["params", "rateLimits"]))}`;
    case "account/chatgptAuthTokens/refresh":
      return "account auth token refresh requested";
    default:
      return fallbackMethodText(method, payload);
  }
}

function sessionStartedText(payload: unknown): string {
  const sessionId = isRecord(payload) ? stringValue(mapValue(payload, ["session_id", "sessionId"])) : null;
  return sessionId === null ? "session started" : `session started (${sessionId})`;
}

function threadStartedText(payload: Record<string, unknown>): string {
  const threadId = getPath(payload, ["params", "thread", "id"]);
  return typeof threadId === "string" && threadId !== "" ? `thread started (${threadId})` : "thread started";
}

function turnStartedText(payload: Record<string, unknown>): string {
  const turnId = getPath(payload, ["params", "turn", "id"]);
  return typeof turnId === "string" && turnId !== "" ? `turn started (${turnId})` : "turn started";
}

function turnCompletedText(payload: Record<string, unknown>): string {
  const status = getPath(payload, ["params", "turn", "status"]);
  const usage =
    (isRecord(payload.usage) ? payload.usage : null) ??
    getPath(payload, ["params", "usage"]) ??
    getPath(payload, ["params", "tokenUsage"]) ??
    getPath(payload, ["params", "tokenUsage", "total"]);
  const usageCounts = usageCountsText(usage);
  const usageText = usageCounts === null ? "" : ` (${usageCounts})`;
  const statusText = typeof status === "string" && status !== "" ? ` (${status})` : " (completed)";
  return `turn completed${statusText}${usageText}`;
}

function turnFailedText(payload: Record<string, unknown>): string {
  const errorMessage = getPath(payload, ["params", "error", "message"]);
  return typeof errorMessage === "string" && errorMessage !== "" ? `turn failed: ${errorMessage}` : "turn failed";
}

function turnDiffText(payload: Record<string, unknown>): string {
  const diff = getPath(payload, ["params", "diff"]);
  if (typeof diff === "string" && diff !== "") {
    return `turn diff updated (${diff.split("\n").filter((line) => line !== "").length} lines)`;
  }
  return "turn diff updated";
}

function turnPlanText(payload: Record<string, unknown>): string {
  const planEntries = getPath(payload, ["params", "plan"]) ?? getPath(payload, ["params", "steps"]) ?? getPath(payload, ["params", "items"]);
  return Array.isArray(planEntries) ? `plan updated (${planEntries.length} steps)` : "plan updated";
}

function threadTokenUsageText(payload: Record<string, unknown>): string {
  const usage =
    getPath(payload, ["params", "tokenUsage", "total"]) ?? getPath(payload, ["params", "usage"]) ?? (isRecord(payload.usage) ? payload.usage : null);
  const usageCounts = usageCountsText(usage);
  return usageCounts === null ? "thread token usage updated" : `thread token usage updated (${usageCounts})`;
}

function usageCountsText(usage: unknown): string | null {
  if (!isRecord(usage)) {
    return null;
  }
  const input = parseInteger(mapValue(usage, ["input_tokens", "inputTokens", "prompt_tokens", "promptTokens"]));
  const output = parseInteger(mapValue(usage, ["output_tokens", "outputTokens", "completion_tokens", "completionTokens"]));
  const total = parseInteger(mapValue(usage, ["total_tokens", "totalTokens", "total"]));
  const parts = [
    input === null ? null : `in ${formatCount(input)}`,
    output === null ? null : `out ${formatCount(output)}`,
    total === null ? null : `total ${formatCount(total)}`
  ].filter(Boolean);
  return parts.length === 0 ? null : parts.join(", ");
}

function tokenCountText(payload: Record<string, unknown>): string {
  const usage = extractFirstPath(payload, [
    ["params", "msg", "payload", "info", "total_token_usage"],
    ["params", "msg", "info", "total_token_usage"],
    ["params", "tokenUsage", "total"],
    ["params", "msg", "payload"],
    ["params", "msg"]
  ]);
  const usageCounts = usageCountsText(usage);
  return usageCounts === null ? "token count update" : `token count update (${usageCounts})`;
}

function commandEndedText(payload: Record<string, unknown>): string {
  const exitCode = getPath(payload, ["params", "msg", "exit_code"]) ?? getPath(payload, ["params", "msg", "exitCode"]);
  return Number.isInteger(exitCode) ? `command completed (exit ${String(exitCode)})` : "command completed";
}

function commandStartedText(payload: Record<string, unknown>): string {
  return normalizeCommand(
    getPath(payload, ["params", "msg", "command"]) ??
      getPath(payload, ["params", "msg", "parsed_cmd"]) ??
      getPath(payload, ["params", "msg", "parsedCmd"])
  ) ?? "command started";
}

function commandApprovalText(payload: Record<string, unknown>): string {
  const command = normalizeCommand(
    getPath(payload, ["params", "parsedCmd"]) ??
      getPath(payload, ["params", "command"]) ??
      getPath(payload, ["params", "cmd"]) ??
      getPath(payload, ["params", "argv"]) ??
      getPath(payload, ["params", "args"])
  );
  return command === null ? "command approval requested" : `command approval requested (${command})`;
}

function fileChangeApprovalText(payload: Record<string, unknown>): string {
  const changeCount = getPath(payload, ["params", "fileChangeCount"]) ?? getPath(payload, ["params", "changeCount"]);
  return Number.isInteger(changeCount) && Number(changeCount) > 0
    ? `file change approval requested (${String(changeCount)} files)`
    : "file change approval requested";
}

function userInputText(payload: Record<string, unknown>): string {
  const question = getPath(payload, ["params", "question"]) ?? getPath(payload, ["params", "prompt"]);
  return typeof question === "string" && question.trim() !== ""
    ? `tool requires user input: ${inlineText(question)}`
    : "tool requires user input";
}

function itemLifecycleText(state: "started" | "completed", payload: Record<string, unknown>): string {
  const item = getPath(payload, ["params", "item"]);
  const itemRecord = isRecord(item) ? item : {};
  const itemTypeText = humanizeItemType(mapValue(itemRecord, ["type"]));
  const details = [shortId(mapValue(itemRecord, ["id"])), humanizeStatus(mapValue(itemRecord, ["status"]))].filter((value) => value !== null);
  const suffix = details.length === 0 ? "" : ` (${details.join(", ")})`;
  return `item ${state}: ${itemTypeText}${suffix}`;
}

function streamingEventText(label: string, payload: Record<string, unknown>): string {
  const preview = extractDeltaPreview(payload);
  return preview === null ? label : `${label}: ${preview}`;
}

function humanizeCodexWrapperEvent(suffix: string, payload: Record<string, unknown>): string {
  switch (suffix) {
    case "mcp_startup_update": {
      const server = getPath(payload, ["params", "msg", "server"]) ?? "mcp";
      const state = getPath(payload, ["params", "msg", "status", "state"]) ?? "updated";
      return `mcp startup: ${sanitizeStatusText(server)} ${sanitizeStatusText(state)}`;
    }
    case "mcp_startup_complete":
      return "mcp startup complete";
    case "task_started":
      return "task started";
    case "user_message":
      return "user message received";
    case "item_started":
      return wrapperItemLifecycleText("started", payload);
    case "item_completed":
      return wrapperItemLifecycleText("completed", payload);
    case "agent_message_delta":
      return streamingEventText("agent message streaming", payload);
    case "agent_message_content_delta":
      return streamingEventText("agent message content streaming", payload);
    case "agent_reasoning_delta":
      return streamingEventText("reasoning streaming", payload);
    case "reasoning_content_delta":
      return streamingEventText("reasoning content streaming", payload);
    case "agent_reasoning_section_break":
      return "reasoning section break";
    case "agent_reasoning":
      return reasoningUpdateText(payload);
    case "turn_diff":
      return "turn diff updated";
    case "exec_command_begin":
      return commandStartedText(payload);
    case "exec_command_end":
      return commandEndedText(payload);
    case "exec_command_output_delta":
      return "command output streaming";
    case "mcp_tool_call_begin":
      return "mcp tool call started";
    case "mcp_tool_call_end":
      return "mcp tool call completed";
    case "token_count":
      return tokenCountText(payload);
    default:
      return fallbackWrapperText(suffix, payload);
  }
}

function wrapperItemLifecycleText(state: "started" | "completed", payload: Record<string, unknown>): string {
  const payloadType = getPath(payload, ["params", "msg", "payload", "type"]);
  if (payloadType === "token_count") {
    return tokenCountText(payload);
  }
  return typeof payloadType === "string" ? `item ${state} (${humanizeItemType(payloadType)})` : `item ${state}`;
}

function reasoningUpdateText(payload: Record<string, unknown>): string {
  const focus = extractReasoningFocus(payload);
  return focus === null ? "reasoning update" : `reasoning update: ${focus}`;
}

function fallbackWrapperText(suffix: string, payload: Record<string, unknown>): string {
  const msgType = getPath(payload, ["params", "msg", "type"]);
  return typeof msgType === "string" ? `${suffix} (${msgType})` : suffix;
}

function fallbackMethodText(method: string, payload: Record<string, unknown>): string {
  const msgType = getPath(payload, ["params", "msg", "type"]);
  return typeof msgType === "string" ? `${method} (${msgType})` : method;
}

function extractDeltaPreview(payload: Record<string, unknown>): string | null {
  const delta = extractFirstPath(payload, [
    ["params", "delta"],
    ["params", "msg", "delta"],
    ["params", "textDelta"],
    ["params", "msg", "textDelta"],
    ["params", "outputDelta"],
    ["params", "msg", "outputDelta"],
    ["params", "text"],
    ["params", "msg", "text"],
    ["params", "summaryText"],
    ["params", "msg", "summaryText"],
    ["params", "msg", "content"],
    ["params", "msg", "payload", "delta"],
    ["params", "msg", "payload", "textDelta"],
    ["params", "msg", "payload", "outputDelta"],
    ["params", "msg", "payload", "text"],
    ["params", "msg", "payload", "summaryText"],
    ["params", "msg", "payload", "content"]
  ]);
  return typeof delta === "string" && delta.trim() !== "" ? inlineText(delta) : null;
}

function extractReasoningFocus(payload: Record<string, unknown>): string | null {
  const focus = extractFirstPath(payload, [
    ["params", "reason"],
    ["params", "summaryText"],
    ["params", "summary"],
    ["params", "text"],
    ["params", "msg", "reason"],
    ["params", "msg", "summaryText"],
    ["params", "msg", "summary"],
    ["params", "msg", "text"],
    ["params", "msg", "payload", "reason"],
    ["params", "msg", "payload", "summaryText"],
    ["params", "msg", "payload", "summary"],
    ["params", "msg", "payload", "text"]
  ]);
  return typeof focus === "string" && focus.trim() !== "" ? inlineText(focus) : null;
}

function extractFirstPath(payload: Record<string, unknown>, paths: string[][]): unknown {
  for (const path of paths) {
    const value = getPath(payload, path);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function normalizeCommand(command: unknown): string | null {
  if (typeof command === "string") {
    return command.trim() === "" ? null : inlineText(command);
  }
  if (Array.isArray(command) && command.every((part) => typeof part === "string")) {
    return inlineText(command.join(" "));
  }
  if (isRecord(command)) {
    const binaryCommand = mapValue(command, ["parsedCmd", "command", "cmd"]);
    const args = mapValue(command, ["args", "argv"]);
    if (typeof binaryCommand === "string" && Array.isArray(args)) {
      return normalizeCommand([binaryCommand, ...args]);
    }
    return normalizeCommand(binaryCommand ?? args);
  }
  return null;
}

function humanizeItemType(type: unknown): string {
  if (typeof type !== "string") {
    return "item";
  }
  return type
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .replaceAll("/", " ")
    .toLowerCase()
    .trim();
}

function humanizeStatus(status: unknown): string | null {
  if (typeof status !== "string") {
    return null;
  }
  const text = status.replaceAll("_", " ").replaceAll("-", " ").toLowerCase().trim();
  return text === "" ? null : text;
}

function shortId(id: unknown): string | null {
  if (typeof id !== "string" || id === "") {
    return null;
  }
  return id.length > 12 ? id.slice(0, 12) : id;
}

function inlineText(text: string): string {
  return truncatePlain(sanitizeStatusText(text), 80);
}

function parseInteger(value: unknown): number | null {
  if (Number.isInteger(value)) {
    return Number(value);
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return Number.parseInt(value.trim(), 10);
  }
  return null;
}

function formatErrorValue(error: Record<string, unknown>): string {
  const message = stringValue(error.message);
  return message ?? sanitizeStatusText(error);
}

function formatReason(message: unknown): string {
  if (isRecord(message)) {
    const reason = mapValue(message, ["reason"]);
    if (isRecord(reason)) {
      return formatErrorValue(reason);
    }
    if (reason !== undefined && reason !== null) {
      return sanitizeStatusText(reason);
    }
  }
  return sanitizeStatusText(message);
}

function unwrapPayload(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const message = input.message;
  if (isRecord(message)) {
    if (isRecord(message.payload)) {
      return message.payload;
    }
    if (isRecord(message.message)) {
      return message.message;
    }
  }
  if (isRecord(input.payload)) {
    return input.payload;
  }
  return message ?? input;
}

function eventName(input: unknown): string | null {
  if (!isRecord(input)) {
    return null;
  }
  return stringValue(input.event) ?? (isRecord(input.message) ? stringValue(input.message.event) : null);
}

function toolName(payload: unknown): string {
  const params = isRecord(payload) && isRecord(payload.params) ? payload.params : {};
  return sanitizeStatusText(params.name ?? params.tool ?? "unknown_tool");
}

function formatRetryRows(retrying: RetrySnapshotEntry[]): string[] {
  if (retrying.length === 0) {
    return ["│  No queued retries"];
  }

  return retrying
    .toSorted((left, right) => left.due_in_ms - right.due_in_ms)
    .map((entry) => formatRetrySummary(entry));
}

function formatRetrySummary(entry: RetrySnapshotEntry): string {
  const issueId = entry.issue_id || "unknown";
  const identifier = entry.identifier || issueId;
  const attempt = entry.attempt ?? 0;
  const dueInMs = entry.due_in_ms ?? 0;
  return `│  ↻ ${identifier} attempt=${attempt} in ${nextInWords(dueInMs)}${formatRetryError(entry.error)}`;
}

function nextInWords(dueInMs: number): string {
  if (!Number.isInteger(dueInMs)) {
    return "n/a";
  }
  const safeMs = Math.max(0, dueInMs);
  const secs = Math.trunc(safeMs / 1_000);
  const millis = safeMs % 1_000;
  return `${secs}.${String(millis).padStart(3, "0")}s`;
}

function formatRetryError(error: string | null): string {
  if (typeof error !== "string") {
    return "";
  }
  const sanitized = error
    .replaceAll("\\r\\n", " ")
    .replaceAll("\\r", " ")
    .replaceAll("\\n", " ")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return sanitized === "" ? "" : ` error=${truncatePlain(sanitized, 96)}`;
}

function runningTableHeaderRow(runningEventWidth: number): string {
  return `│   ${[
    fixed("ID", runningIdWidth),
    fixed("STAGE", runningStageWidth),
    fixed("PID", runningPidWidth),
    fixed("AGE / TURN", runningAgeWidth),
    fixed("TOKENS", runningTokensWidth),
    fixed("SESSION", runningSessionWidth),
    fixed("EVENT", runningEventWidth)
  ].join(" ")}`;
}

function runningTableSeparatorRow(runningEventWidth: number): string {
  const separatorWidth =
    runningIdWidth + runningStageWidth + runningPidWidth + runningAgeWidth + runningTokensWidth + runningSessionWidth + runningEventWidth + 6;
  return `│   ${"─".repeat(separatorWidth)}`;
}

function eventWidthForTerminal(terminalColumns: number | null | undefined): number {
  const columns = typeof terminalColumns === "number" && terminalColumns > 0 ? terminalColumns : defaultTerminalColumns;
  return Math.max(runningEventMinWidth, columns - fixedRunningWidth() - runningRowChromeWidth);
}

function fixedRunningWidth(): number {
  return runningIdWidth + runningStageWidth + runningPidWidth + runningAgeWidth + runningTokensWidth + runningSessionWidth;
}

function formatProjectLinkLines(projectSlug: string | null, dashboardLink: string | null): string[] {
  const projectPart = typeof projectSlug === "string" && projectSlug.trim() !== "" ? linearProjectUrl(projectSlug) : "n/a";
  const lines = [`│ Project: ${projectPart}`];
  if (typeof dashboardLink === "string" && dashboardLink !== "") {
    lines.push(`│ Dashboard: ${dashboardLink}`);
  }
  return lines;
}

function formatProjectRefreshLine(polling: OrchestratorSnapshot["polling"] | null): string {
  if (polling !== null && (polling.checking === true || booleanRecordValue(polling, "checking?") === true)) {
    return "│ Next refresh: checking now…";
  }
  if (polling !== null && Number.isInteger(polling.next_poll_in_ms)) {
    const dueInMs = Math.max(0, polling.next_poll_in_ms ?? 0);
    return `│ Next refresh: ${Math.trunc((dueInMs + 999) / 1_000)}s`;
  }
  return "│ Next refresh: n/a";
}

function linearProjectUrl(projectSlug: string): string {
  return `https://linear.app/project/${projectSlug}/issues`;
}

function closingBorder(): string {
  return "╰─";
}

function dashboardUrlHost(host: string): string {
  const trimmedHost = host.trim();
  if (["0.0.0.0", "::", "[::]", ""].includes(trimmedHost)) {
    return "127.0.0.1";
  }
  if (trimmedHost.startsWith("[") && trimmedHost.endsWith("]")) {
    return trimmedHost;
  }
  if (trimmedHost.includes(":")) {
    return `[${trimmedHost}]`;
  }
  return trimmedHost;
}

function formatRuntimeAndTurns(seconds: number, turnCount: number): string {
  const runtime = formatRuntimeSeconds(seconds);
  return Number.isInteger(turnCount) && turnCount > 0 ? `${runtime} / ${turnCount}` : runtime;
}

function compactSessionId(sessionId: string | null): string {
  if (typeof sessionId !== "string" || sessionId === "") {
    return "n/a";
  }
  return sessionId.length > 10 ? `${sessionId.slice(0, 4)}...${sessionId.slice(-6)}` : sessionId;
}

function fixed(value: unknown, width: number, align: "left" | "right" = "left"): string {
  const text = sanitizeStatusText(value);
  const truncated = truncatePlain(text, width);
  return align === "right" ? truncated.padStart(width, " ") : truncated.padEnd(width, " ");
}

function fit(value: string, width: number): string {
  if (value.length === width) {
    return value;
  }
  if (value.length > width) {
    return value.slice(0, Math.max(0, width - 1)) + "…";
  }
  return value.padEnd(width, " ");
}

function truncatePlain(value: string, width: number): string {
  if (value.length <= width) {
    return value;
  }
  if (width <= 3) {
    return value.slice(0, width);
  }
  return `${value.slice(0, width - 3)}...`;
}

function groupThousands(value: string): string {
  const sign = value.startsWith("-") ? "-" : "";
  const unsigned = sign === "" ? value : value.slice(1);
  return `${sign}${unsigned.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`;
}

function formatRateLimitBucket(bucket: unknown): string {
  if (bucket === null || bucket === undefined) {
    return "n/a";
  }
  if (!isRecord(bucket)) {
    return String(bucket);
  }

  const remaining = mapValue(bucket, ["remaining"]);
  const limit = mapValue(bucket, ["limit"]);
  const resetValue = mapValue(bucket, [
    "reset_in_seconds",
    "resetInSeconds",
    "reset_at",
    "resetAt",
    "resets_at",
    "resetsAt"
  ]);

  let base: string;
  if (Number.isInteger(remaining) && Number.isInteger(limit)) {
    base = `${formatCount(remaining)}/${formatCount(limit)}`;
  } else if (Number.isInteger(remaining)) {
    base = `remaining ${formatCount(remaining)}`;
  } else if (Number.isInteger(limit)) {
    base = `limit ${formatCount(limit)}`;
  } else if (Object.keys(bucket).length === 0) {
    base = "n/a";
  } else {
    base = truncatePlain(sanitizeStatusText(bucket), 40);
  }

  return resetValue === null || resetValue === undefined ? base : `${base} reset ${formatResetValue(resetValue)}`;
}

function formatRateLimitCredits(credits: unknown): string {
  if (credits === null || credits === undefined) {
    return "credits n/a";
  }
  if (!isRecord(credits)) {
    return `credits ${String(credits)}`;
  }

  const unlimited = mapValue(credits, ["unlimited"]) === true;
  const hasCredits = mapValue(credits, ["has_credits", "hasCredits"]) === true;
  const balance = mapValue(credits, ["balance"]);

  if (unlimited) {
    return "credits unlimited";
  }
  if (hasCredits && typeof balance === "number") {
    return `credits ${formatNumber(balance)}`;
  }
  if (hasCredits) {
    return "credits available";
  }
  return "credits none";
}

function formatResetValue(value: unknown): string {
  if (Number.isInteger(value)) {
    return `${formatCount(value)}s`;
  }
  return String(value);
}

function formatNumber(value: number): string {
  if (Number.isInteger(value)) {
    return formatCount(value);
  }
  return value.toFixed(2);
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function booleanRecordValue(value: unknown, key: string): boolean | undefined {
  return isRecord(value) && typeof value[key] === "boolean" ? value[key] : undefined;
}

function mapValue(map: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    const value = map[key];
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function stringifyStatusValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  return JSON.stringify(value);
}

function getPath(value: unknown, segments: string[]): unknown {
  return segments.reduce<unknown>((current, segment) => (isRecord(current) ? current[segment] : undefined), value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
