import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import type { Issue } from "../domain.js";
import type { SymphonySettings } from "../config/schema.js";
import { resolveRuntimeTurnSandboxPolicy } from "../config/schema.js";
import { canonicalize } from "../path-safety.js";
import { shellEscape, startSshPort } from "../ssh.js";
import { LinearClient } from "../linear/client.js";
import { executeDynamicTool, type DynamicToolResult } from "./dynamic-tool.js";
import { toolSpecs } from "./dynamic-tool.js";
import type { RuntimeLogger } from "../log-file.js";

const initializeId = 1;
const threadStartId = 2;
const turnStartId = 3;
const nonInteractiveToolInputAnswer = "This is a non-interactive session. Operator input is unavailable.";

export interface CodexSession {
  process: ChildProcessWithoutNullStreams;
  lineReader: JsonLineReader;
  settings: SymphonySettings;
  metadata: Record<string, unknown>;
  approvalPolicy: string | Record<string, unknown>;
  autoApproveRequests: boolean;
  threadSandbox: string;
  turnSandboxPolicy: Record<string, unknown>;
  threadId: string;
  workspace: string;
  workerHost: string | null;
}

export interface RunTurnOptions {
  onMessage?: (message: Record<string, unknown>) => void;
  toolExecutor?: (tool: string | null | undefined, args: unknown) => Promise<DynamicToolResult>;
  signal?: AbortSignal;
}

export interface CodexAppServerOptions {
  linearClient?: Pick<LinearClient, "graphql">;
  logger?: RuntimeLogger;
}

export class CodexAppServer {
  private readonly settings: SymphonySettings;
  private readonly linearClient: Pick<LinearClient, "graphql">;
  private readonly logger: RuntimeLogger | null;

  constructor(settings: SymphonySettings, opts: CodexAppServerOptions = {}) {
    this.settings = settings;
    this.linearClient = opts.linearClient ?? new LinearClient({ settings, ...(opts.logger === undefined ? {} : { logger: opts.logger }) });
    this.logger = opts.logger ?? null;
  }

  async run(workspace: string, prompt: string, issue: Issue, opts: RunTurnOptions & { workerHost?: string | null } = {}): Promise<Record<string, unknown>> {
    const session = await this.startSession(workspace, opts);
    try {
      return await this.runTurn(session, prompt, issue, opts);
    } finally {
      this.stopSession(session);
    }
  }

  async startSession(workspace: string, opts: { workerHost?: string | null; signal?: AbortSignal } = {}): Promise<CodexSession> {
    throwIfAborted(opts.signal);
    const workerHost = opts.workerHost ?? null;
    const validatedWorkspace = await this.validateWorkspaceCwd(workspace, workerHost);
    throwIfAborted(opts.signal);
    const process = this.startProcess(validatedWorkspace, workerHost);
    const lineReader = new JsonLineReader(process);
    const metadata = process.pid ? { codex_app_server_pid: String(process.pid) } : {};
    const turnSandboxPolicy = await resolveRuntimeTurnSandboxPolicy(this.settings, validatedWorkspace, {
      remote: workerHost !== null
    });
    const approvalPolicy = this.settings.codex.approvalPolicy;
    const sessionPolicies = {
      approvalPolicy,
      autoApproveRequests: approvalPolicy === "never",
      threadSandbox: this.settings.codex.threadSandbox,
      turnSandboxPolicy
    };

    try {
      await this.sendInitialize(process, lineReader, opts.signal);
      const threadId = await this.startThread(process, lineReader, validatedWorkspace, sessionPolicies, opts.signal);
      return {
        process,
        lineReader,
        settings: this.settings,
        metadata,
        approvalPolicy: sessionPolicies.approvalPolicy,
        autoApproveRequests: sessionPolicies.autoApproveRequests,
        threadSandbox: sessionPolicies.threadSandbox,
        turnSandboxPolicy: sessionPolicies.turnSandboxPolicy,
        threadId,
        workspace: validatedWorkspace,
        workerHost
      };
    } catch (error) {
      this.stopProcess(process);
      throw error;
    }
  }

  async runTurn(session: CodexSession, prompt: string, issue: Issue, opts: RunTurnOptions = {}): Promise<Record<string, unknown>> {
    throwIfAborted(opts.signal);
    const onMessage = opts.onMessage ?? (() => undefined);
    const toolExecutor =
      opts.toolExecutor ??
      ((tool, args) =>
        executeDynamicTool(tool, args, {
          linearGraphql: (query, variables) => this.linearClient.graphql(query, variables)
        }));
    const turnId = await this.startTurn(session, prompt, issue, opts.signal);
    const sessionId = `${session.threadId}-${turnId}`;

    emitMessage(onMessage, session.metadata, {
      event: "session_started",
      session_id: sessionId,
      thread_id: session.threadId,
      turn_id: turnId
    });
    this.log("info", "Codex session started", issue, { session_id: sessionId });

    try {
      const result = await this.awaitTurnCompletion(session, onMessage, toolExecutor, opts.signal);
      this.log("info", "Codex session completed", issue, { session_id: sessionId });
      return {
        result,
        session_id: sessionId,
        thread_id: session.threadId,
        turn_id: turnId
      };
    } catch (error) {
      this.log("warning", "Codex session ended with error", issue, {
        session_id: sessionId,
        reason: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  }

  stopSession(session: CodexSession): void {
    this.stopProcess(session.process);
  }

  private async validateWorkspaceCwd(workspace: string, workerHost: string | null): Promise<string> {
    if (workerHost !== null) {
      if (workspace.trim() === "" || workspace.includes("\n") || workspace.includes("\r") || workspace.includes("\0")) {
        throw new Error(`invalid_workspace_cwd:${workerHost}`);
      }
      return workspace;
    }

    const canonicalWorkspace = await canonicalize(workspace);
    const canonicalRoot = await canonicalize(this.settings.workspace.root);
    const rootPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;
    const workspaceWithSep = canonicalWorkspace.endsWith(path.sep) ? canonicalWorkspace : `${canonicalWorkspace}${path.sep}`;

    if (canonicalWorkspace === canonicalRoot) {
      throw new Error(`invalid_workspace_cwd:workspace_root:${canonicalWorkspace}`);
    }

    if (!workspaceWithSep.startsWith(rootPrefix)) {
      throw new Error(`invalid_workspace_cwd:outside_workspace_root:${canonicalWorkspace}:${canonicalRoot}`);
    }

    return canonicalWorkspace;
  }

  private startProcess(workspace: string, workerHost: string | null): ChildProcessWithoutNullStreams {
    if (workerHost !== null) {
      return startSshPort(workerHost, `cd ${shellEscape(workspace)} && exec ${this.settings.codex.command}`);
    }

    return spawn("bash", ["-lc", this.settings.codex.command], {
      cwd: workspace,
      stdio: ["pipe", "pipe", "pipe"]
    });
  }

  private async sendInitialize(process: ChildProcessWithoutNullStreams, reader: JsonLineReader, signal: AbortSignal | undefined): Promise<void> {
    throwIfAborted(signal);
    sendMessage(process, {
      method: "initialize",
      id: initializeId,
      params: {
        capabilities: { experimentalApi: true },
        clientInfo: {
          name: "symphony-orchestrator",
          title: "Symphony Orchestrator",
          version: "0.1.0"
        }
      }
    });
    await awaitResponse(reader, initializeId, this.settings.codex.readTimeoutMs, signal);
    throwIfAborted(signal);
    sendMessage(process, { method: "initialized", params: {} });
  }

  private async startThread(
    process: ChildProcessWithoutNullStreams,
    reader: JsonLineReader,
    workspace: string,
    policies: {
      approvalPolicy: string | Record<string, unknown>;
      threadSandbox: string;
    },
    signal: AbortSignal | undefined
  ): Promise<string> {
    throwIfAborted(signal);
    sendMessage(process, {
      method: "thread/start",
      id: threadStartId,
      params: {
        approvalPolicy: policies.approvalPolicy,
        sandbox: policies.threadSandbox,
        cwd: workspace,
        dynamicTools: toolSpecs()
      }
    });

    const response = await awaitResponse(reader, threadStartId, this.settings.codex.readTimeoutMs, signal);
    const threadId = getPath(response, ["thread", "id"]);
    if (typeof threadId !== "string") {
      throw new Error(`invalid_thread_payload:${JSON.stringify(response)}`);
    }
    return threadId;
  }

  private async startTurn(session: CodexSession, prompt: string, issue: Issue, signal: AbortSignal | undefined): Promise<string> {
    throwIfAborted(signal);
    sendMessage(session.process, {
      method: "turn/start",
      id: turnStartId,
      params: {
        threadId: session.threadId,
        input: [{ type: "text", text: prompt }],
        cwd: session.workspace,
        title: `${issue.identifier}: ${issue.title}`,
        approvalPolicy: session.approvalPolicy,
        sandboxPolicy: session.turnSandboxPolicy
      }
    });

    const response = await awaitResponse(session.lineReader, turnStartId, this.settings.codex.readTimeoutMs, signal);
    const turnId = getPath(response, ["turn", "id"]);
    if (typeof turnId !== "string") {
      throw new Error(`invalid_turn_payload:${JSON.stringify(response)}`);
    }
    return turnId;
  }

  private async awaitTurnCompletion(
    session: CodexSession,
    onMessage: (message: Record<string, unknown>) => void,
    toolExecutor: (tool: string | null | undefined, args: unknown) => Promise<DynamicToolResult>,
    signal: AbortSignal | undefined
  ): Promise<unknown> {
    while (true) {
      const line = await session.lineReader.nextLine(this.settings.codex.turnTimeoutMs, signal, "turn_timeout");
      if (line.exitStatus !== undefined) {
        throw new Error(`port_exit:${line.exitStatus}`);
      }

      const payload = parseJsonLine(line.text);
      if (payload === null) {
        if (protocolMessageCandidate(line.text)) {
          emitMessage(onMessage, session.metadata, {
            event: "malformed",
            payload: line.text,
            raw: line.text
          });
        } else if (line.text.trim() !== "") {
          emitMessage(onMessage, session.metadata, {
            event: "side_output",
            payload: line.text,
            raw: line.text
          });
        }
        continue;
      }

      const method = typeof payload.method === "string" ? payload.method : null;
      if (method === "turn/completed") {
        emitMessage(onMessage, session.metadata, {
          event: "turn_completed",
          payload,
          raw: line.text
        });
        await this.drainSideOutputAfterCompletion(session, onMessage, signal);
        return "turn_completed";
      }

      if (method === "turn/failed") {
        emitMessage(onMessage, session.metadata, { event: "turn_failed", payload, raw: line.text });
        throw new Error(`turn_failed:${JSON.stringify(payload.params ?? {})}`);
      }

      if (method === "turn/cancelled") {
        emitMessage(onMessage, session.metadata, { event: "turn_cancelled", payload, raw: line.text });
        throw new Error(`turn_cancelled:${JSON.stringify(payload.params ?? {})}`);
      }

      const handled = await this.maybeHandleInteractiveMessage(session, payload, line.text, onMessage, toolExecutor, signal);
      if (handled === "input_required") {
        emitMessage(onMessage, session.metadata, { event: "turn_input_required", payload, raw: line.text });
        throw new Error(`turn_input_required:${line.text}`);
      }

      if (handled === "approval_required") {
        emitMessage(onMessage, session.metadata, { event: "approval_required", payload, raw: line.text });
        throw new Error(`approval_required:${line.text}`);
      }

      if (handled === "unhandled") {
        if (method && needsInput(method, payload)) {
          emitMessage(onMessage, session.metadata, { event: "turn_input_required", payload, raw: line.text });
          throw new Error(`turn_input_required:${line.text}`);
        }
        emitMessage(onMessage, session.metadata, { event: method === null ? "other_message" : "notification", payload, raw: line.text });
      }
    }
  }

  private async maybeHandleInteractiveMessage(
    session: CodexSession,
    payload: Record<string, unknown>,
    raw: string,
    onMessage: (message: Record<string, unknown>) => void,
    toolExecutor: (tool: string | null | undefined, args: unknown) => Promise<DynamicToolResult>,
    signal: AbortSignal | undefined
  ): Promise<"approved" | "approval_required" | "input_required" | "unhandled"> {
    const method = typeof payload.method === "string" ? payload.method : "";
    const id = typeof payload.id === "string" || typeof payload.id === "number" ? payload.id : null;

    if (id !== null && isApprovalMethod(method)) {
      if (!session.autoApproveRequests) {
        return "approval_required";
      }
      sendMessage(session.process, { id, result: { decision: approvalDecision(method) } });
      emitMessage(onMessage, session.metadata, {
        event: "approval_auto_approved",
        payload,
        raw,
        decision: approvalDecision(method)
      });
      return "approved";
    }

    if (id !== null && method === "item/tool/call") {
      const params = isRecord(payload.params) ? payload.params : {};
      const toolName = toolCallName(params);
      const result = normalizeDynamicToolResult(await toolExecutor(toolName, toolCallArguments(params)));
      throwIfAborted(signal);
      sendMessage(session.process, { id, result });
      emitMessage(onMessage, session.metadata, {
        event: result.success ? "tool_call_completed" : toolName === null ? "unsupported_tool_call" : "tool_call_failed",
        payload,
        raw
      });
      return "approved";
    }

    if (id !== null && method === "item/tool/requestUserInput") {
      const params = isRecord(payload.params) ? payload.params : {};
      if (session.autoApproveRequests) {
        const approvalAnswers = toolRequestUserInputApprovalAnswers(params);
        if (approvalAnswers !== null) {
          sendMessage(session.process, { id, result: { answers: approvalAnswers.answers } });
          emitMessage(onMessage, session.metadata, {
            event: "approval_auto_approved",
            payload,
            raw,
            decision: approvalAnswers.decision
          });
          return "approved";
        }
      }
      const answers = unavailableAnswers(params);
      if (answers === null) {
        return "input_required";
      }
      sendMessage(session.process, { id, result: { answers } });
      emitMessage(onMessage, session.metadata, {
        event: "tool_input_auto_answered",
        payload,
        raw,
        answer: nonInteractiveToolInputAnswer
      });
      return "approved";
    }

    return "unhandled";
  }

  private async drainSideOutputAfterCompletion(
    session: CodexSession,
    onMessage: (message: Record<string, unknown>) => void,
    signal: AbortSignal | undefined
  ): Promise<void> {
    while (true) {
      let line: LineResult;
      try {
        line = await session.lineReader.nextLine(5, signal, "side_output_drain_timeout");
      } catch (error) {
        if (error instanceof Error && error.message === "side_output_drain_timeout") {
          return;
        }
        throw error;
      }

      if (line.exitStatus !== undefined) {
        return;
      }

      this.emitObservedLine(session, line.text, onMessage);
    }
  }

  private emitObservedLine(session: CodexSession, text: string, onMessage: (message: Record<string, unknown>) => void): void {
    const payload = parseJsonLine(text);
    if (payload !== null) {
      const method = typeof payload.method === "string" ? payload.method : null;
      emitMessage(onMessage, session.metadata, { event: method === null ? "other_message" : "notification", payload, raw: text });
      return;
    }

    if (protocolMessageCandidate(text)) {
      emitMessage(onMessage, session.metadata, {
        event: "malformed",
        payload: text,
        raw: text
      });
    } else if (text.trim() !== "") {
      emitMessage(onMessage, session.metadata, {
        event: "side_output",
        payload: text,
        raw: text
      });
    }
  }

  private stopProcess(process: ChildProcessWithoutNullStreams): void {
    if (!process.killed) {
      process.kill();
    }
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
      // Logging must not change Codex protocol handling.
    }
  }
}

export class JsonLineReader {
  private pending = "";
  private readonly lines: string[] = [];
  private readonly waiters: Array<(line: LineResult) => void> = [];
  private exitStatus: number | null = null;

  constructor(process: ChildProcessWithoutNullStreams) {
    process.stdout.setEncoding("utf8");
    process.stderr.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => this.push(chunk));
    process.stderr.on("data", (chunk: string) => this.push(chunk));
    process.on("close", (status) => {
      this.exitStatus = status ?? 1;
      this.flushWaiter();
    });
  }

  async nextLine(
    timeoutMs: number,
    signal: AbortSignal | undefined = undefined,
    timeoutError = "turn_timeout"
  ): Promise<LineResult> {
    throwIfAborted(signal);
    const immediate = this.shiftLine();
    if (immediate !== null) {
      return immediate;
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(abortError(signal));
        }
      };
      timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(timeoutError));
        }
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });

      this.waiters.push((line) => {
        if (!settled) {
          settled = true;
          cleanup();
          resolve(line);
        }
      });
    });
  }

  private push(chunk: string): void {
    this.pending += chunk;
    while (true) {
      const index = this.pending.indexOf("\n");
      if (index === -1) {
        break;
      }
      const line = this.pending.slice(0, index).replace(/\r$/, "");
      this.pending = this.pending.slice(index + 1);
      this.lines.push(line);
    }
    this.flushWaiter();
  }

  private flushWaiter(): void {
    while (this.waiters.length > 0) {
      const line = this.shiftLine();
      if (line === null) {
        return;
      }
      const waiter = this.waiters.shift();
      waiter?.(line);
    }
  }

  private shiftLine(): LineResult | null {
    const line = this.lines.shift();
    if (line !== undefined) {
      return { text: line };
    }
    if (this.exitStatus !== null) {
      return { text: "", exitStatus: this.exitStatus };
    }
    return null;
  }
}

interface LineResult {
  text: string;
  exitStatus?: number;
}

function sendMessage(process: ChildProcessWithoutNullStreams, message: Record<string, unknown>): void {
  process.stdin.write(`${JSON.stringify(message)}\n`);
}

async function awaitResponse(
  reader: JsonLineReader,
  requestId: number,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<Record<string, unknown>> {
  while (true) {
    const line = await reader.nextLine(timeoutMs, signal, "read_timeout");
    if (line.exitStatus !== undefined) {
      throw new Error(`port_exit:${line.exitStatus}`);
    }
    const payload = parseJsonLine(line.text);
    if (payload === null) {
      continue;
    }
    if (payload.id !== requestId) {
      continue;
    }
    if ("error" in payload) {
      throw new Error(`response_error:${JSON.stringify(payload.error)}`);
    }
    if (isRecord(payload.result)) {
      return payload.result;
    }
    throw new Error(`response_error:${JSON.stringify(payload)}`);
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw abortError(signal);
  }
}

function abortError(signal: AbortSignal | undefined): Error {
  if (signal?.reason instanceof Error) {
    return signal.reason;
  }
  return new Error(`aborted:${String(signal?.reason ?? "operation_cancelled")}`);
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(line);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function protocolMessageCandidate(line: string): boolean {
  const trimmed = line.trimStart();
  return trimmed.startsWith("{");
}

function emitMessage(
  onMessage: (message: Record<string, unknown>) => void,
  metadata: Record<string, unknown>,
  details: Record<string, unknown>
): void {
  const usage = usageFromPayload(details.payload);
  onMessage({
    ...metadata,
    ...(usage === null ? {} : { usage }),
    ...details,
    timestamp: new Date()
  });
}

function usageFromPayload(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload) || !isRecord(payload.usage)) {
    return null;
  }
  return payload.usage;
}

function isApprovalMethod(method: string): boolean {
  return [
    "item/commandExecution/requestApproval",
    "execCommandApproval",
    "applyPatchApproval",
    "item/fileChange/requestApproval"
  ].includes(method);
}

function approvalDecision(method: string): string {
  return method.startsWith("item/") ? "acceptForSession" : "approved_for_session";
}

function toolCallName(params: Record<string, unknown>): string | null {
  const name = params.tool ?? params.name;
  return typeof name === "string" && name.trim() !== "" ? name.trim() : null;
}

function toolCallArguments(params: Record<string, unknown>): unknown {
  return params.arguments ?? {};
}

function normalizeDynamicToolResult(result: unknown): DynamicToolResult & Record<string, unknown> {
  if (isRecord(result) && typeof result.success === "boolean") {
    const output = typeof result.output === "string" ? result.output : dynamicToolOutput(result);
    const contentItems = Array.isArray(result.contentItems) ? result.contentItems : dynamicToolContentItems(output);
    return {
      ...result,
      success: result.success,
      output,
      contentItems
    } as DynamicToolResult & Record<string, unknown>;
  }

  const output = encodeToolPayload(result);
  return {
    success: false,
    output,
    contentItems: dynamicToolContentItems(output)
  };
}

function dynamicToolOutput(result: Record<string, unknown>): string {
  const firstItem = Array.isArray(result.contentItems) ? result.contentItems[0] : null;
  if (isRecord(firstItem) && typeof firstItem.text === "string") {
    return firstItem.text;
  }
  return encodeToolPayload(result);
}

function dynamicToolContentItems(output: string): Array<{ type: "inputText"; text: string }> {
  return [{ type: "inputText", text: output }];
}

function encodeToolPayload(payload: unknown): string {
  if (typeof payload === "object" && payload !== null) {
    return JSON.stringify(payload, null, 2) ?? String(payload);
  }
  return String(payload);
}

function unavailableAnswers(params: Record<string, unknown>): Record<string, { answers: string[] }> | null {
  if (!Array.isArray(params.questions)) {
    return null;
  }

  const answers: Record<string, { answers: string[] }> = {};
  for (const question of params.questions) {
    if (!isRecord(question) || typeof question.id !== "string") {
      return null;
    }
    answers[question.id] = { answers: [nonInteractiveToolInputAnswer] };
  }
  return Object.keys(answers).length > 0 ? answers : null;
}

function toolRequestUserInputApprovalAnswers(params: Record<string, unknown>): {
  answers: Record<string, { answers: string[] }>;
  decision: string;
} | null {
  if (!Array.isArray(params.questions)) {
    return null;
  }

  const answers: Record<string, { answers: string[] }> = {};
  for (const question of params.questions) {
    if (!isRecord(question) || typeof question.id !== "string") {
      return null;
    }
    const answerLabel = approvalOptionLabel(question.options);
    if (answerLabel === null) {
      return null;
    }
    answers[question.id] = { answers: [answerLabel] };
  }

  return Object.keys(answers).length > 0 ? { answers, decision: "Approve this Session" } : null;
}

function approvalOptionLabel(options: unknown): string | null {
  if (!Array.isArray(options)) {
    return null;
  }

  const labels = options
    .map((option) => (isRecord(option) && typeof option.label === "string" ? option.label : null))
    .filter((label): label is string => label !== null);
  return labels.find((label) => label === "Approve this Session") ?? labels.find((label) => label === "Approve Once") ?? labels.find(isApprovalOptionLabel) ?? null;
}

function isApprovalOptionLabel(label: string): boolean {
  const normalized = label.trim().toLowerCase();
  return normalized.startsWith("approve") || normalized.startsWith("allow");
}

function needsInput(method: string, payload: Record<string, unknown>): boolean {
  return (
    [
      "turn/input_required",
      "turn/needs_input",
      "turn/need_input",
      "turn/request_input",
      "turn/request_response",
      "turn/provide_input",
      "turn/approval_required"
    ].includes(method) ||
    inputField(payload) ||
    (isRecord(payload.params) && inputField(payload.params))
  );
}

function inputField(payload: Record<string, unknown>): boolean {
  return (
    payload.requiresInput === true ||
    payload.needsInput === true ||
    payload.input_required === true ||
    payload.inputRequired === true ||
    payload.type === "input_required" ||
    payload.type === "needs_input"
  );
}

function getPath(value: unknown, segments: string[]): unknown {
  return segments.reduce<unknown>((current, segment) => {
    if (isRecord(current)) {
      return current[segment];
    }
    return undefined;
  }, value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
