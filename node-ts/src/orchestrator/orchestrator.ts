import type { CodexTotals, Issue, RunningEntry } from "../domain.js";
import type { SymphonySettings } from "../config/schema.js";
import { normalizeIssueState, validateDispatchConfig } from "../config/schema.js";
import type { TrackerAdapter } from "../tracker/tracker.js";
import { AgentRunner } from "../agent-runner.js";
import { WorkspaceManager } from "../workspace.js";
import { SerialQueue } from "./serial-queue.js";
import type { RuntimeLogger } from "../log-file.js";

const continuationRetryDelayMs = 1_000;
const failureRetryBaseMs = 10_000;

export interface RetrySnapshotEntry {
  issue_id: string;
  attempt: number;
  due_in_ms: number;
  identifier: string;
  error: string | null;
  worker_host: string | null;
  workspace_path: string | null;
}

export interface RunningSnapshotEntry {
  issue_id: string;
  identifier: string;
  state: string | null;
  worker_host: string | null;
  workspace_path: string | null;
  session_id: string | null;
  codex_app_server_pid: string | null;
  codex_input_tokens: number;
  codex_output_tokens: number;
  codex_total_tokens: number;
  turn_count: number;
  started_at: Date;
  last_codex_timestamp: Date | null;
  last_codex_message: unknown;
  last_codex_event: string | null;
  runtime_seconds: number;
}

export interface OrchestratorSnapshot {
  running: RunningSnapshotEntry[];
  retrying: RetrySnapshotEntry[];
  codex_totals: CodexTotals;
  rate_limits: unknown;
  polling: {
    checking: boolean;
    next_poll_in_ms: number | null;
    poll_interval_ms: number;
  };
}

export interface OrchestratorOptions {
  settings: SymphonySettings;
  tracker: TrackerAdapter;
  promptTemplate: string;
  agentRunnerFactory?: (settings: SymphonySettings, tracker: TrackerAdapter, promptTemplate: string) => AgentRunner;
  workspaceManager?: WorkspaceManager;
  onUpdate?: () => void;
  logger?: RuntimeLogger;
}

interface RetryEntry {
  issueId: string;
  identifier: string;
  attempt: number;
  dueAtMs: number;
  retryToken: symbol;
  timer: NodeJS.Timeout;
  error: string | null;
  workerHost: string | null;
  workspacePath: string | null;
  delayType?: "continuation" | "failure";
}

interface InternalRunningEntry extends RunningEntry {
  abortController: AbortController;
  workerSettled: boolean;
}

interface OrchestratorState {
  stopped: boolean;
  pollIntervalMs: number;
  maxConcurrentAgents: number;
  running: Map<string, InternalRunningEntry>;
  claimed: Set<string>;
  completed: Set<string>;
  retryAttempts: Map<string, RetryEntry>;
  codexTotals: CodexTotals;
  codexRateLimits: unknown;
  pollCheckInProgress: boolean;
  nextPollDueAtMs: number | null;
  tickTimer: NodeJS.Timeout | null;
  tickToken: symbol | null;
}

export class Orchestrator {
  private readonly queue = new SerialQueue();
  private readonly settings: SymphonySettings;
  private readonly tracker: TrackerAdapter;
  private readonly promptTemplate: string;
  private readonly agentRunnerFactory: (settings: SymphonySettings, tracker: TrackerAdapter, promptTemplate: string) => AgentRunner;
  private readonly workspaceManager: WorkspaceManager;
  private readonly onUpdate: () => void;
  private readonly logger: RuntimeLogger | null;
  private readonly state: OrchestratorState;

  constructor(opts: OrchestratorOptions) {
    this.settings = opts.settings;
    this.tracker = opts.tracker;
    this.promptTemplate = opts.promptTemplate;
    this.agentRunnerFactory =
      opts.agentRunnerFactory ??
      ((settings, tracker, promptTemplate) =>
        new AgentRunner({
          settings,
          tracker,
          promptTemplate,
          ...(opts.logger === undefined ? {} : { logger: opts.logger })
        }));
    this.workspaceManager = opts.workspaceManager ?? new WorkspaceManager({ settings: opts.settings });
    this.onUpdate = opts.onUpdate ?? (() => undefined);
    this.logger = opts.logger ?? null;
    this.state = {
      stopped: false,
      pollIntervalMs: opts.settings.polling.intervalMs,
      maxConcurrentAgents: opts.settings.agent.maxConcurrentAgents,
      running: new Map(),
      claimed: new Set(),
      completed: new Set(),
      retryAttempts: new Map(),
      codexTotals: { inputTokens: 0, outputTokens: 0, totalTokens: 0, secondsRunning: 0 },
      codexRateLimits: null,
      pollCheckInProgress: false,
      nextPollDueAtMs: null,
      tickTimer: null,
      tickToken: null
    };
  }

  start(): void {
    this.state.stopped = false;
    void this.queue.run(async () => {
      await this.runTerminalWorkspaceCleanup();
      this.scheduleTick(0);
    });
  }

  stop(): void {
    this.state.stopped = true;
    if (this.state.tickTimer !== null) {
      clearTimeout(this.state.tickTimer);
      this.state.tickTimer = null;
      this.state.tickToken = null;
    }
    for (const retry of this.state.retryAttempts.values()) {
      clearTimeout(retry.timer);
    }
    this.state.retryAttempts.clear();
    for (const running of this.state.running.values()) {
      running.abortController.abort(new Error("orchestrator_stopped"));
      this.recordSessionCompletionTotals(running);
    }
    this.state.running.clear();
    this.state.claimed.clear();
  }

  requestRefresh(): Promise<{
    queued: true;
    coalesced: boolean;
    requested_at: Date;
    operations: string[];
  }> {
    return this.queue.run(() => {
      const alreadyDue =
        this.state.nextPollDueAtMs !== null && this.state.nextPollDueAtMs <= Date.now();
      const coalesced = this.state.pollCheckInProgress || alreadyDue;
      if (!coalesced) {
        this.scheduleTick(0);
      }
      return {
        queued: true,
        coalesced,
        requested_at: new Date(),
        operations: ["poll", "reconcile"]
      };
    });
  }

  runPollCycle(): Promise<void> {
    return this.queue.run(() => this.doPollCycle());
  }

  snapshot(): Promise<OrchestratorSnapshot> {
    return this.queue.run(() => this.snapshotNow());
  }

  private async doPollCycle(): Promise<void> {
    this.refreshRuntimeConfig();
    this.state.pollCheckInProgress = true;
    this.state.nextPollDueAtMs = null;
    this.notifyUpdate();

    try {
      await this.maybeDispatch();
    } finally {
      this.state.pollCheckInProgress = false;
      this.scheduleTick(this.state.pollIntervalMs);
      this.notifyUpdate();
    }
  }

  private async maybeDispatch(): Promise<void> {
    await this.reconcileRunningIssues();

    try {
      validateDispatchConfig(this.settings);
    } catch {
      return;
    }

    if (this.availableSlots() <= 0) {
      return;
    }

    let issues: Issue[];
    try {
      issues = await this.tracker.fetchCandidateIssues();
    } catch {
      return;
    }

    for (const issue of sortIssuesForDispatch(issues)) {
      if (this.shouldDispatchIssue(issue)) {
        await this.dispatchIssue(issue, null, null);
      }
    }
  }

  private async reconcileRunningIssues(): Promise<void> {
    this.reconcileStalledRunningIssues();
    const runningIds = Array.from(this.state.running.keys());
    if (runningIds.length === 0) {
      return;
    }

    let issues: Issue[];
    try {
      issues = await this.tracker.fetchIssueStatesByIds(runningIds);
    } catch {
      return;
    }

    const visibleIssueIds = new Set(issues.flatMap((issue) => (issue.id ? [issue.id] : [])));

    for (const issue of issues) {
      if (issue.id === null) {
        continue;
      }
      if (this.terminalIssueState(issue.state)) {
        await this.terminateRunningIssue(issue.id, true);
      } else if (issue.assigned_to_worker === false) {
        await this.terminateRunningIssue(issue.id, false);
      } else if (this.activeIssueState(issue.state)) {
        const running = this.state.running.get(issue.id);
        if (running) {
          running.issue = issue;
        }
      } else {
        await this.terminateRunningIssue(issue.id, false);
      }
    }

    for (const issueId of runningIds) {
      if (!visibleIssueIds.has(issueId)) {
        await this.terminateRunningIssue(issueId, false);
      }
    }
  }

  private reconcileStalledRunningIssues(): void {
    const timeoutMs = this.settings.codex.stallTimeoutMs;
    if (timeoutMs <= 0) {
      return;
    }

    const now = Date.now();
    for (const [issueId, running] of this.state.running.entries()) {
      const lastActivity = running.lastCodexTimestamp ?? running.startedAt;
      const elapsedMs = now - lastActivity.getTime();
      if (elapsedMs > timeoutMs) {
        running.abortController.abort(new Error(`stalled for ${elapsedMs}ms without codex activity`));
        this.state.running.delete(issueId);
        this.recordSessionCompletionTotals(running);
        this.scheduleIssueRetry(issueId, nextRetryAttemptFromRunning(running), {
          identifier: running.identifier,
          error: `stalled for ${elapsedMs}ms without codex activity`,
          workerHost: running.workerHost,
          workspacePath: running.workspacePath
        });
      }
    }
  }

  private shouldDispatchIssue(issue: Issue): boolean {
    return (
      candidateIssue(issue, this.activeStateSet(), this.terminalStateSet()) &&
      !todoIssueBlockedByNonTerminal(issue, this.terminalStateSet()) &&
      issue.id !== null &&
      !this.state.claimed.has(issue.id) &&
      !this.state.running.has(issue.id) &&
      this.availableSlots() > 0 &&
      this.stateSlotsAvailable(issue) &&
      this.workerSlotsAvailable(null)
    );
  }

  private async dispatchIssue(issue: Issue, attempt: number | null, preferredWorkerHost: string | null): Promise<void> {
    if (issue.id === null) {
      return;
    }

    const refreshed = await this.revalidateIssueForDispatch(issue).catch(() => null);
    if (refreshed === null) {
      return;
    }

    const workerHost = this.selectWorkerHost(preferredWorkerHost);
    if (workerHost === "no_worker_capacity") {
      this.log("debug", "No SSH worker slots available", {
        issue_id: issue.id,
        issue_identifier: issue.identifier,
        preferred_worker_host: preferredWorkerHost
      });
      return;
    }

    const runner = this.agentRunnerFactory(this.settings, this.tracker, this.promptTemplate);
    const runningEntry: InternalRunningEntry = {
      issueId: refreshed.id ?? issue.id,
      identifier: refreshed.identifier ?? issue.identifier ?? issue.id,
      issue: refreshed,
      startedAt: new Date(),
      workerHost,
      workspacePath: null,
      sessionId: null,
      codexAppServerPid: null,
      lastCodexEvent: null,
      lastCodexTimestamp: null,
      lastCodexMessage: null,
      codexInputTokens: 0,
      codexOutputTokens: 0,
      codexTotalTokens: 0,
      codexLastReportedInputTokens: 0,
      codexLastReportedOutputTokens: 0,
      codexLastReportedTotalTokens: 0,
      turnCount: 0,
      retryAttempt: normalizeRetryAttempt(attempt),
      abortController: new AbortController(),
      workerSettled: false
    };

    this.state.running.set(runningEntry.issueId, runningEntry);
    this.state.claimed.add(runningEntry.issueId);
    this.state.retryAttempts.delete(runningEntry.issueId);
    this.log("info", "Dispatching issue to agent", {
      issue_id: runningEntry.issueId,
      issue_identifier: runningEntry.identifier,
      attempt: attempt ?? "initial",
      worker_host: workerHost ?? "local"
    });
    this.notifyUpdate();

    void runner
      .run(refreshed, {
        attempt,
        workerHost,
        signal: runningEntry.abortController.signal,
        onCodexMessage: (message) => {
          void this.queue.run(() => this.handleCodexWorkerUpdate(runningEntry.issueId, message));
        }
      })
      .then(
        () => {
          void this.queue.run(() => this.handleWorkerExit(runningEntry.issueId, "normal"));
        },
        (error) => {
          void this.queue.run(() => this.handleWorkerExit(runningEntry.issueId, error));
        }
      );
  }

  private async revalidateIssueForDispatch(issue: Issue): Promise<Issue | null> {
    if (issue.id === null) {
      return issue;
    }
    const issues = await this.tracker.fetchIssueStatesByIds([issue.id]);
    const refreshed = issues[0];
    if (refreshed === undefined) {
      return null;
    }
    return retryCandidateIssue(refreshed, this.activeStateSet(), this.terminalStateSet()) ? refreshed : null;
  }

  private async handleWorkerExit(issueId: string, reason: "normal" | unknown): Promise<void> {
    const running = this.state.running.get(issueId);
    if (!running || running.workerSettled) {
      return;
    }

    running.workerSettled = true;
    this.state.running.delete(issueId);
    this.recordSessionCompletionTotals(running);

    if (this.state.stopped) {
      this.state.claimed.delete(issueId);
      this.notifyUpdate();
      return;
    }

    if (reason === "normal") {
      this.log("info", "Agent task completed; scheduling active-state continuation check", {
        issue_id: issueId,
        issue_identifier: running.identifier,
        session_id: running.sessionId ?? "n/a"
      });
      this.state.completed.add(issueId);
      this.scheduleIssueRetry(issueId, 1, {
        identifier: running.identifier,
        delayType: "continuation",
        workerHost: running.workerHost,
        workspacePath: running.workspacePath
      });
    } else {
      this.log("warning", "Agent task exited; scheduling retry", {
        issue_id: issueId,
        issue_identifier: running.identifier,
        session_id: running.sessionId ?? "n/a",
        reason: reason instanceof Error ? reason.message : String(reason)
      });
      this.scheduleIssueRetry(issueId, nextRetryAttemptFromRunning(running), {
        identifier: running.identifier,
        error: `agent exited: ${reason instanceof Error ? reason.message : String(reason)}`,
        workerHost: running.workerHost,
        workspacePath: running.workspacePath
      });
    }

    this.notifyUpdate();
  }

  private handleCodexWorkerUpdate(issueId: string, update: Record<string, unknown>): void {
    const running = this.state.running.get(issueId);
    if (!running) {
      return;
    }

    running.lastCodexTimestamp = update.timestamp instanceof Date ? update.timestamp : new Date();
    running.lastCodexEvent = typeof update.event === "string" ? update.event : running.lastCodexEvent;
    running.lastCodexMessage = { event: update.event, message: update.payload ?? update.raw, timestamp: update.timestamp };
    if (typeof update.session_id === "string") {
      if (running.sessionId !== update.session_id) {
        running.turnCount += 1;
      }
      running.sessionId = update.session_id;
    }
    if (typeof update.codex_app_server_pid === "string") {
      running.codexAppServerPid = update.codex_app_server_pid;
    }
    if (typeof update.worker_host === "string" || update.worker_host === null) {
      running.workerHost = update.worker_host;
    }
    if (typeof update.workspace_path === "string") {
      running.workspacePath = update.workspace_path;
    }
    this.applyTokenUsage(running, update);
    this.applyRateLimits(update);
    this.notifyUpdate();
  }

  private applyTokenUsage(running: InternalRunningEntry, update: Record<string, unknown>): void {
    const usage = extractTokenUsage(update);
    if (usage === null) {
      return;
    }

    const input = tokenValue(usage, ["input_tokens", "prompt_tokens", "inputTokens", "promptTokens"]);
    const output = tokenValue(usage, ["output_tokens", "completion_tokens", "outputTokens", "completionTokens"]);
    const total = tokenValue(usage, ["total_tokens", "total", "totalTokens"]);
    const inputDelta = input !== null && input >= running.codexLastReportedInputTokens ? input - running.codexLastReportedInputTokens : 0;
    const outputDelta = output !== null && output >= running.codexLastReportedOutputTokens ? output - running.codexLastReportedOutputTokens : 0;
    const totalDelta = total !== null && total >= running.codexLastReportedTotalTokens ? total - running.codexLastReportedTotalTokens : 0;

    running.codexInputTokens += inputDelta;
    running.codexOutputTokens += outputDelta;
    running.codexTotalTokens += totalDelta;
    running.codexLastReportedInputTokens = input ?? running.codexLastReportedInputTokens;
    running.codexLastReportedOutputTokens = output ?? running.codexLastReportedOutputTokens;
    running.codexLastReportedTotalTokens = total ?? running.codexLastReportedTotalTokens;
    this.state.codexTotals.inputTokens += inputDelta;
    this.state.codexTotals.outputTokens += outputDelta;
    this.state.codexTotals.totalTokens += totalDelta;
  }

  private applyRateLimits(update: Record<string, unknown>): void {
    const rateLimits = extractRateLimits(update);
    if (rateLimits !== null) {
      this.state.codexRateLimits = rateLimits;
    }
  }

  private scheduleIssueRetry(
    issueId: string,
    attempt: number | null,
    metadata: {
      identifier: string;
      error?: string | null;
      delayType?: "continuation" | "failure";
      workerHost?: string | null;
      workspacePath?: string | null;
    }
  ): void {
    if (this.state.stopped) {
      return;
    }

    const previous = this.state.retryAttempts.get(issueId);
    if (previous) {
      clearTimeout(previous.timer);
    }

    const nextAttempt = attempt ?? (previous?.attempt ?? 0) + 1;
    const retryToken = Symbol(issueId);
    const delayMs = metadata.delayType === "continuation" && nextAttempt === 1 ? continuationRetryDelayMs : this.failureRetryDelay(nextAttempt);
    const dueAtMs = Date.now() + delayMs;
    const timer = setTimeout(() => {
      void this.queue.run(() => this.handleRetryIssue(issueId, retryToken));
    }, delayMs);

    const entry: RetryEntry = {
      issueId,
      identifier: metadata.identifier || previous?.identifier || issueId,
      attempt: nextAttempt,
      dueAtMs,
      retryToken,
      timer,
      error: metadata.error ?? previous?.error ?? null,
      workerHost: metadata.workerHost ?? previous?.workerHost ?? null,
      workspacePath: metadata.workspacePath ?? previous?.workspacePath ?? null
    };

    if (metadata.delayType !== undefined) {
      entry.delayType = metadata.delayType;
    }

    this.state.retryAttempts.set(issueId, entry);
    this.log("warning", "Retrying issue", {
      issue_id: issueId,
      issue_identifier: entry.identifier,
      attempt: entry.attempt,
      due_in_ms: delayMs,
      error: entry.error
    });
  }

  private async handleRetryIssue(issueId: string, retryToken: symbol): Promise<void> {
    const retry = this.state.retryAttempts.get(issueId);
    if (!retry || retry.retryToken !== retryToken) {
      return;
    }
    this.state.retryAttempts.delete(issueId);

    let candidates: Issue[];
    try {
      candidates = await this.tracker.fetchCandidateIssues();
    } catch (error) {
      this.scheduleIssueRetry(issueId, retry.attempt + 1, {
        identifier: retry.identifier,
        error: `retry poll failed: ${String(error)}`,
        workerHost: retry.workerHost,
        workspacePath: retry.workspacePath
      });
      return;
    }

    const issue = candidates.find((candidate) => candidate.id === issueId);
    if (issue === undefined) {
      this.state.claimed.delete(issueId);
      return;
    }

    if (this.terminalIssueState(issue.state)) {
      this.log("info", "Issue state is terminal; removing associated workspace", {
        issue_id: issueId,
        issue_identifier: issue.identifier,
        state: issue.state
      });
      await this.workspaceManager.removeIssueWorkspaces(issue.identifier, retry.workerHost);
      this.state.claimed.delete(issueId);
      return;
    }

    if (retryCandidateIssue(issue, this.activeStateSet(), this.terminalStateSet()) && this.dispatchSlotsAvailable(issue) && this.workerSlotsAvailable(retry.workerHost)) {
      await this.dispatchIssue(issue, retry.attempt, retry.workerHost);
    } else {
      this.scheduleIssueRetry(issueId, retry.attempt + 1, {
        identifier: issue.identifier ?? retry.identifier,
        error: "no available orchestrator slots",
        workerHost: retry.workerHost,
        workspacePath: retry.workspacePath
      });
    }
  }

  private async terminateRunningIssue(issueId: string, cleanupWorkspace: boolean): Promise<void> {
    const running = this.state.running.get(issueId);
    if (!running) {
      this.state.claimed.delete(issueId);
      return;
    }

    this.recordSessionCompletionTotals(running);
    this.log("info", cleanupWorkspace ? "Issue moved to terminal state; stopping active agent" : "Issue moved to non-active state; stopping active agent", {
      issue_id: issueId,
      issue_identifier: running.identifier,
      session_id: running.sessionId ?? "n/a"
    });
    running.abortController.abort(new Error(cleanupWorkspace ? "issue_terminal" : "issue_no_longer_active"));
    this.state.running.delete(issueId);
    this.state.claimed.delete(issueId);
    const retry = this.state.retryAttempts.get(issueId);
    if (retry) {
      clearTimeout(retry.timer);
      this.state.retryAttempts.delete(issueId);
    }
    if (cleanupWorkspace) {
      await this.workspaceManager.removeIssueWorkspaces(running.identifier, running.workerHost);
    }
  }

  private async runTerminalWorkspaceCleanup(): Promise<void> {
    try {
      const issues = await this.tracker.fetchIssuesByStates(this.settings.tracker.terminalStates);
      await Promise.all(issues.map((issue) => this.workspaceManager.removeIssueWorkspaces(issue.identifier)));
    } catch {
      // Startup cleanup failure should not prevent service start.
    }
  }

  private scheduleTick(delayMs: number): void {
    if (this.state.stopped) {
      return;
    }

    if (this.state.tickTimer !== null) {
      clearTimeout(this.state.tickTimer);
    }
    const token = Symbol("tick");
    this.state.tickToken = token;
    this.state.nextPollDueAtMs = Date.now() + delayMs;
    this.state.tickTimer = setTimeout(() => {
      void this.queue.run(async () => {
        if (this.state.tickToken === token) {
          this.state.tickTimer = null;
          this.state.tickToken = null;
          await this.doPollCycle();
        }
      });
    }, delayMs);
  }

  private snapshotNow(): OrchestratorSnapshot {
    const now = new Date();
    const nowMs = Date.now();
    return {
      running: Array.from(this.state.running.values()).map((entry) => ({
        issue_id: entry.issueId,
        identifier: entry.identifier,
        state: entry.issue.state,
        worker_host: entry.workerHost,
        workspace_path: entry.workspacePath,
        session_id: entry.sessionId,
        codex_app_server_pid: entry.codexAppServerPid,
        codex_input_tokens: entry.codexInputTokens,
        codex_output_tokens: entry.codexOutputTokens,
        codex_total_tokens: entry.codexTotalTokens,
        turn_count: entry.turnCount,
        started_at: entry.startedAt,
        last_codex_timestamp: entry.lastCodexTimestamp,
        last_codex_message: entry.lastCodexMessage,
        last_codex_event: entry.lastCodexEvent,
        runtime_seconds: Math.max(0, Math.floor((now.getTime() - entry.startedAt.getTime()) / 1000))
      })),
      retrying: Array.from(this.state.retryAttempts.values()).map((retry) => ({
        issue_id: retry.issueId,
        attempt: retry.attempt,
        due_in_ms: Math.max(0, retry.dueAtMs - nowMs),
        identifier: retry.identifier,
        error: retry.error,
        worker_host: retry.workerHost,
        workspace_path: retry.workspacePath
      })),
      codex_totals: this.state.codexTotals,
      rate_limits: this.state.codexRateLimits,
      polling: {
        checking: this.state.pollCheckInProgress,
        next_poll_in_ms: this.state.nextPollDueAtMs === null ? null : Math.max(0, this.state.nextPollDueAtMs - nowMs),
        poll_interval_ms: this.state.pollIntervalMs
      }
    };
  }

  private refreshRuntimeConfig(): void {
    this.state.pollIntervalMs = this.settings.polling.intervalMs;
    this.state.maxConcurrentAgents = this.settings.agent.maxConcurrentAgents;
  }

  private recordSessionCompletionTotals(running: InternalRunningEntry): void {
    this.state.codexTotals.secondsRunning += Math.max(0, Math.floor((Date.now() - running.startedAt.getTime()) / 1000));
  }

  private availableSlots(): number {
    return Math.max(0, this.state.maxConcurrentAgents - this.state.running.size);
  }

  private stateSlotsAvailable(issue: Issue): boolean {
    const state = typeof issue.state === "string" ? normalizeIssueState(issue.state) : "";
    const limit = this.settings.agent.maxConcurrentAgentsByState[state] ?? this.settings.agent.maxConcurrentAgents;
    const used = Array.from(this.state.running.values()).filter(
      (running) => typeof running.issue.state === "string" && normalizeIssueState(running.issue.state) === state
    ).length;
    return limit > used;
  }

  private dispatchSlotsAvailable(issue: Issue): boolean {
    return this.availableSlots() > 0 && this.stateSlotsAvailable(issue);
  }

  private workerSlotsAvailable(preferredWorkerHost: string | null): boolean {
    return this.selectWorkerHost(preferredWorkerHost) !== "no_worker_capacity";
  }

  private selectWorkerHost(preferredWorkerHost: string | null): string | null | "no_worker_capacity" {
    const hosts = this.settings.worker.sshHosts;
    if (hosts.length === 0) {
      return null;
    }
    const availableHosts = hosts.filter((host) => this.workerHostSlotsAvailable(host));
    if (availableHosts.length === 0) {
      return "no_worker_capacity";
    }
    if (preferredWorkerHost !== null && preferredWorkerHost !== "" && availableHosts.includes(preferredWorkerHost)) {
      return preferredWorkerHost;
    }
    return availableHosts.sort((left, right) => this.runningWorkerHostCount(left) - this.runningWorkerHostCount(right))[0] ?? "no_worker_capacity";
  }

  private workerHostSlotsAvailable(workerHost: string): boolean {
    const limit = this.settings.worker.maxConcurrentAgentsPerHost;
    return limit === null || this.runningWorkerHostCount(workerHost) < limit;
  }

  private runningWorkerHostCount(workerHost: string): number {
    return Array.from(this.state.running.values()).filter((running) => running.workerHost === workerHost).length;
  }

  private failureRetryDelay(attempt: number): number {
    const power = Math.min(attempt - 1, 10);
    return Math.min(failureRetryBaseMs * 2 ** power, this.settings.agent.maxRetryBackoffMs);
  }

  private activeIssueState(stateName: string | null): boolean {
    return this.activeStateSet().has(normalizedState(stateName));
  }

  private terminalIssueState(stateName: string | null): boolean {
    return this.terminalStateSet().has(normalizedState(stateName));
  }

  private activeStateSet(): Set<string> {
    return new Set(this.settings.tracker.activeStates.map(normalizedState).filter(Boolean));
  }

  private terminalStateSet(): Set<string> {
    return new Set(this.settings.tracker.terminalStates.map(normalizedState).filter(Boolean));
  }

  private notifyUpdate(): void {
    this.onUpdate();
  }

  private log(level: keyof RuntimeLogger, message: string, fields: Record<string, unknown> = {}): void {
    try {
      void Promise.resolve(this.logger?.[level](message, fields)).catch(() => undefined);
    } catch {
      // Logging must not alter orchestration behavior.
    }
  }
}

export function sortIssuesForDispatch(issues: Issue[]): Issue[] {
  return [...issues].sort((left, right) => {
    const leftKey = issueSortKey(left);
    const rightKey = issueSortKey(right);
    return leftKey.priority - rightKey.priority || leftKey.createdAt - rightKey.createdAt || leftKey.identifier.localeCompare(rightKey.identifier);
  });
}

function issueSortKey(issue: Issue): { priority: number; createdAt: number; identifier: string } {
  return {
    priority: typeof issue.priority === "number" && issue.priority >= 1 && issue.priority <= 4 ? issue.priority : 5,
    createdAt: issue.created_at instanceof Date ? issue.created_at.getTime() : Number.MAX_SAFE_INTEGER,
    identifier: issue.identifier ?? issue.id ?? ""
  };
}

function candidateIssue(issue: Issue, activeStates: Set<string>, terminalStates: Set<string>): boolean {
  return (
    typeof issue.id === "string" &&
    typeof issue.identifier === "string" &&
    typeof issue.title === "string" &&
    typeof issue.state === "string" &&
    issue.assigned_to_worker !== false &&
    activeStates.has(normalizedState(issue.state)) &&
    !terminalStates.has(normalizedState(issue.state))
  );
}

function retryCandidateIssue(issue: Issue, activeStates: Set<string>, terminalStates: Set<string>): boolean {
  return candidateIssue(issue, activeStates, terminalStates) && !todoIssueBlockedByNonTerminal(issue, terminalStates);
}

function todoIssueBlockedByNonTerminal(issue: Issue, terminalStates: Set<string>): boolean {
  return (
    normalizedState(issue.state) === "todo" &&
    issue.blocked_by.some((blocker) => !terminalStates.has(normalizedState(blocker.state)))
  );
}

function normalizedState(stateName: string | null | undefined): string {
  return typeof stateName === "string" ? stateName.trim().toLowerCase() : "";
}

function normalizeRetryAttempt(attempt: number | null): number {
  return typeof attempt === "number" && attempt > 0 ? attempt : 0;
}

function nextRetryAttemptFromRunning(running: RunningEntry): number | null {
  return running.retryAttempt > 0 ? running.retryAttempt + 1 : null;
}

function extractTokenUsage(update: Record<string, unknown>): Record<string, unknown> | null {
  const candidates = [
    update.usage,
    absoluteTokenUsageFromPayload(update.payload),
    absoluteTokenUsageFromPayload(update),
    turnCompletedUsageFromPayload(update.payload),
    turnCompletedUsageFromPayload(update)
  ];
  return candidates.find((candidate): candidate is Record<string, unknown> => isRecord(candidate)) ?? null;
}

function tokenValue(usage: Record<string, unknown>, fields: string[]): number | null {
  for (const field of fields) {
    const value = usage[field];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      return value;
    }
    if (typeof value === "string") {
      const parsed = Number.parseInt(value.trim(), 10);
      if (Number.isInteger(parsed) && parsed >= 0) {
        return parsed;
      }
    }
  }
  return null;
}

function absoluteTokenUsageFromPayload(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) {
    return null;
  }

  const candidates = [
    getPath(payload, ["params", "msg", "payload", "info", "total_token_usage"]),
    getPath(payload, ["params", "msg", "info", "total_token_usage"]),
    getPath(payload, ["params", "tokenUsage", "total"]),
    getPath(payload, ["tokenUsage", "total"])
  ];
  return candidates.find((candidate): candidate is Record<string, unknown> => isRecord(candidate) && integerTokenMap(candidate)) ?? null;
}

function turnCompletedUsageFromPayload(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) {
    return null;
  }

  const method = payload.method;
  if (method !== "turn/completed" && method !== "turn_completed") {
    return null;
  }

  const candidates = [payload.usage, getPath(payload, ["params", "usage"])];
  return candidates.find((candidate): candidate is Record<string, unknown> => isRecord(candidate) && integerTokenMap(candidate)) ?? null;
}

function extractRateLimits(update: Record<string, unknown>): Record<string, unknown> | null {
  const candidates = [update.rate_limits, update.payload, update];
  for (const candidate of candidates) {
    const found = rateLimitsFromPayload(candidate);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function rateLimitsFromPayload(payload: unknown): Record<string, unknown> | null {
  if (Array.isArray(payload)) {
    for (const value of payload) {
      const found = rateLimitsFromPayload(value);
      if (found !== null) {
        return found;
      }
    }
    return null;
  }

  if (!isRecord(payload)) {
    return null;
  }

  const direct = payload.rate_limits;
  if (rateLimitsMap(direct)) {
    return direct;
  }
  if (rateLimitsMap(payload)) {
    return payload;
  }

  for (const value of Object.values(payload)) {
    const found = rateLimitsFromPayload(value);
    if (found !== null) {
      return found;
    }
  }
  return null;
}

function rateLimitsMap(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) {
    return false;
  }
  const limitId = value.limit_id ?? value.limit_name;
  const hasBucket = ["primary", "secondary", "credits"].some((field) => Object.hasOwn(value, field));
  return limitId !== undefined && hasBucket;
}

function integerTokenMap(usage: Record<string, unknown>): boolean {
  return [
    "input_tokens",
    "prompt_tokens",
    "input",
    "promptTokens",
    "inputTokens",
    "output_tokens",
    "completion_tokens",
    "output",
    "completion",
    "outputTokens",
    "completionTokens",
    "total_tokens",
    "total",
    "totalTokens"
  ].some((field) => tokenValue(usage, [field]) !== null);
}

function getPath(value: unknown, segments: string[]): unknown {
  return segments.reduce<unknown>((current, segment) => (isRecord(current) ? current[segment] : undefined), value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
