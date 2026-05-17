import type { Issue } from "./domain.js";
import type { SymphonySettings } from "./config/schema.js";
import { normalizeIssueState } from "./config/schema.js";
import type { TrackerAdapter } from "./tracker/tracker.js";
import { WorkspaceManager } from "./workspace.js";
import { CodexAppServer, type CodexSession } from "./codex/app-server.js";
import { buildPrompt } from "./prompt-builder.js";
import type { RuntimeLogger } from "./log-file.js";

export interface AgentRunnerOptions {
  settings: SymphonySettings;
  tracker: TrackerAdapter;
  promptTemplate: string;
  workspaceManager?: WorkspaceManager;
  appServer?: CodexAppServer;
  logger?: RuntimeLogger;
}

export interface AgentRunOptions {
  attempt?: number | null;
  workerHost?: string | null;
  onCodexMessage?: (message: Record<string, unknown>) => void;
  maxTurns?: number;
  signal?: AbortSignal;
}

export class AgentRunner {
  private readonly settings: SymphonySettings;
  private readonly tracker: TrackerAdapter;
  private readonly promptTemplate: string;
  private readonly workspaceManager: WorkspaceManager;
  private readonly appServer: CodexAppServer;
  private readonly logger: RuntimeLogger | null;

  constructor(opts: AgentRunnerOptions) {
    this.settings = opts.settings;
    this.tracker = opts.tracker;
    this.promptTemplate = opts.promptTemplate;
    this.workspaceManager = opts.workspaceManager ?? new WorkspaceManager({ settings: opts.settings });
    this.logger = opts.logger ?? null;
    this.appServer = opts.appServer ?? new CodexAppServer(opts.settings, opts.logger === undefined ? {} : { logger: opts.logger });
  }

  async run(issue: Issue, opts: AgentRunOptions = {}): Promise<void> {
    throwIfAborted(opts.signal);
    const workerHost = selectedWorkerHost(opts.workerHost ?? null, this.settings.worker.sshHosts);
    this.log("info", "Starting agent run", issue, { worker_host: workerHost ?? "local", attempt: opts.attempt ?? "initial" });
    let workspace: string | null = null;
    try {
      workspace = await this.workspaceManager.createForIssue(issue, workerHost);
      opts.onCodexMessage?.({
        event: "worker_runtime_info",
        worker_host: workerHost,
        workspace_path: workspace,
        timestamp: new Date()
      });

      throwIfAborted(opts.signal);
      await this.workspaceManager.runBeforeRunHook(workspace, issue, workerHost);
      throwIfAborted(opts.signal);
      await this.runCodexTurns(workspace, issue, opts, workerHost);
      this.log("info", "Completed agent run", issue, { workspace, worker_host: workerHost ?? "local" });
    } catch (error) {
      this.log("error", "Agent run failed", issue, { reason: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      if (workspace !== null) {
        await this.workspaceManager.runAfterRunHook(workspace, issue, workerHost);
      }
    }
  }

  private async runCodexTurns(
    workspace: string,
    issue: Issue,
    opts: AgentRunOptions,
    workerHost: string | null
  ): Promise<void> {
    const session = await this.appServer.startSession(
      workspace,
      opts.signal === undefined ? { workerHost } : { workerHost, signal: opts.signal }
    );
    try {
      await this.doRunCodexTurns(session, workspace, issue, opts, 1, opts.maxTurns ?? this.settings.agent.maxTurns);
    } finally {
      this.appServer.stopSession(session);
    }
  }

  private async doRunCodexTurns(
    session: CodexSession,
    workspace: string,
    issue: Issue,
    opts: AgentRunOptions,
    turnNumber: number,
    maxTurns: number
  ): Promise<void> {
    throwIfAborted(opts.signal);
    const prompt =
      turnNumber === 1
        ? await buildPrompt(this.promptTemplate, issue, { attempt: opts.attempt ?? null })
        : continuationPrompt(turnNumber, maxTurns);

    throwIfAborted(opts.signal);
    const turnSession = await this.appServer.runTurn(
      session,
      prompt,
      issue,
      runTurnOptions(opts)
    );
    this.log("info", "Completed Codex turn", issue, {
      session_id: typeof turnSession.session_id === "string" ? turnSession.session_id : "n/a",
      workspace,
      turn: `${turnNumber}/${maxTurns}`
    });

    throwIfAborted(opts.signal);
    const continuation = await this.continueWithIssue(issue);
    throwIfAborted(opts.signal);
    if (continuation.kind === "continue" && turnNumber < maxTurns) {
      await this.doRunCodexTurns(session, workspace, continuation.issue, opts, turnNumber + 1, maxTurns);
      return;
    }

    if (continuation.kind === "error") {
      throw continuation.error;
    }
  }

  private async continueWithIssue(issue: Issue): Promise<
    | { kind: "continue"; issue: Issue }
    | { kind: "done"; issue: Issue }
    | { kind: "error"; error: Error }
  > {
    if (issue.id === null) {
      return { kind: "done", issue };
    }

    try {
      const issues = await this.tracker.fetchIssueStatesByIds([issue.id]);
      const refreshed = issues[0];
      if (refreshed === undefined) {
        return { kind: "done", issue };
      }
      if (this.activeIssueState(refreshed.state)) {
        return { kind: "continue", issue: refreshed };
      }
      return { kind: "done", issue: refreshed };
    } catch (cause) {
      return { kind: "error", error: new Error(`issue_state_refresh_failed:${String(cause)}`) };
    }
  }

  private activeIssueState(stateName: string | null): boolean {
    const normalized = typeof stateName === "string" ? normalizeIssueState(stateName.trim()) : "";
    return this.settings.tracker.activeStates.some((activeState) => normalizeIssueState(activeState.trim()) === normalized);
  }

  private log(level: keyof RuntimeLogger, message: string, issue: Issue, fields: Record<string, unknown> = {}): void {
    try {
      void Promise.resolve(
        this.logger?.[level](message, {
          issue_id: issue.id ?? "n/a",
          issue_identifier: issue.identifier ?? "issue",
          ...fields
        })
      ).catch(() => undefined);
    } catch {
      // Logging must not change agent execution.
    }
  }
}

function selectedWorkerHost(preferredHost: string | null, configuredHosts: string[]): string | null {
  const hosts = Array.from(new Set(configuredHosts.map((host) => host.trim()).filter(Boolean)));
  if (preferredHost !== null && preferredHost.trim() !== "") {
    return preferredHost;
  }
  return hosts[0] ?? null;
}

function continuationPrompt(turnNumber: number, maxTurns: number): string {
  return `
Continuation guidance:

- The previous Codex turn completed normally, but the Linear issue is still in an active state.
- This is continuation turn #${turnNumber} of ${maxTurns} for the current agent run.
- Resume from the current workspace and workpad state instead of restarting from scratch.
- The original task instructions and prior turn context are already present in this thread, so do not restate them before acting.
- Focus on the remaining ticket work and do not end the turn while the issue stays active unless you are truly blocked.
`.trim();
}

function runTurnOptions(opts: AgentRunOptions): { onMessage?: (message: Record<string, unknown>) => void; signal?: AbortSignal } {
  return {
    ...(opts.onCodexMessage === undefined ? {} : { onMessage: opts.onCodexMessage }),
    ...(opts.signal === undefined ? {} : { signal: opts.signal })
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(`aborted:${String(signal.reason ?? "operation_cancelled")}`);
}
