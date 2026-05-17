import type { OrchestratorSnapshot, RetrySnapshotEntry, RunningSnapshotEntry } from "../orchestrator/orchestrator.js";
import { formatSnapshotContent, humanizeCodexMessage } from "./status-dashboard.js";

export interface ObservableOrchestrator {
  snapshot(): Promise<OrchestratorSnapshot>;
  requestRefresh(): Promise<{
    queued: true;
    coalesced: boolean;
    requested_at: Date;
    operations: string[];
  }>;
}

export async function statePayload(orchestrator: ObservableOrchestrator): Promise<Record<string, unknown>> {
  const generatedAt = iso8601(new Date());
  let snapshot: OrchestratorSnapshot;
  try {
    snapshot = await orchestrator.snapshot();
  } catch {
    return { generated_at: generatedAt, error: { code: "snapshot_unavailable", message: "Snapshot unavailable" } };
  }

  return {
    generated_at: generatedAt,
    counts: {
      running: snapshot.running.length,
      retrying: snapshot.retrying.length
    },
    running: snapshot.running.map(runningEntryPayload),
    retrying: snapshot.retrying.map(retryEntryPayload),
    codex_totals: codexTotalsPayload(snapshot.codex_totals),
    rate_limits: snapshot.rate_limits,
    polling: snapshot.polling
  };
}

export async function issuePayload(
  issueIdentifier: string,
  orchestrator: ObservableOrchestrator
): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; code: "issue_not_found" }> {
  const snapshot = await orchestrator.snapshot();
  const running = snapshot.running.find((entry) => entry.identifier === issueIdentifier);
  const retry = snapshot.retrying.find((entry) => entry.identifier === issueIdentifier);

  if (running === undefined && retry === undefined) {
    return { ok: false, code: "issue_not_found" };
  }

  return {
    ok: true,
    payload: {
      issue_identifier: issueIdentifier,
      issue_id: running?.issue_id ?? retry?.issue_id ?? null,
      status: running ? "running" : "retrying",
      workspace: {
        path: running?.workspace_path ?? retry?.workspace_path ?? null,
        host: running?.worker_host ?? retry?.worker_host ?? null
      },
      attempts: {
        restart_count: Math.max((retry?.attempt ?? 0) - 1, 0),
        current_retry_attempt: retry?.attempt ?? 0
      },
      running: running ? runningIssuePayload(running) : null,
      retry: retry ? retryIssuePayload(retry) : null,
      logs: { codex_session_logs: [] },
      recent_events: running?.last_codex_timestamp
        ? [
            {
              at: iso8601(running.last_codex_timestamp),
              event: running.last_codex_event,
              message: summarizeMessage(running.last_codex_message)
            }
          ]
        : [],
      last_error: retry?.error ?? null,
      tracked: {}
    }
  };
}

export async function refreshPayload(orchestrator: ObservableOrchestrator): Promise<Record<string, unknown>> {
  const payload = await orchestrator.requestRefresh();
  return {
    queued: payload.queued,
    coalesced: payload.coalesced,
    requested_at: iso8601(payload.requested_at),
    operations: payload.operations
  };
}

export function snapshotForStatus(snapshot: OrchestratorSnapshot): string {
  return `${formatSnapshotContent(snapshot)}\n`;
}

function runningEntryPayload(entry: RunningSnapshotEntry): Record<string, unknown> {
  return {
    issue_id: entry.issue_id,
    issue_identifier: entry.identifier,
    state: entry.state,
    worker_host: entry.worker_host,
    workspace_path: entry.workspace_path,
    session_id: entry.session_id,
    turn_count: entry.turn_count,
    last_event: entry.last_codex_event,
    last_message: summarizeMessage(entry.last_codex_message),
    started_at: iso8601(entry.started_at),
    last_event_at: entry.last_codex_timestamp === null ? null : iso8601(entry.last_codex_timestamp),
    tokens: {
      input_tokens: entry.codex_input_tokens,
      output_tokens: entry.codex_output_tokens,
      total_tokens: entry.codex_total_tokens
    }
  };
}

function retryEntryPayload(entry: RetrySnapshotEntry): Record<string, unknown> {
  return {
    issue_id: entry.issue_id,
    issue_identifier: entry.identifier,
    attempt: entry.attempt,
    due_at: iso8601(new Date(Date.now() + entry.due_in_ms)),
    error: entry.error,
    worker_host: entry.worker_host,
    workspace_path: entry.workspace_path
  };
}

function runningIssuePayload(entry: RunningSnapshotEntry): Record<string, unknown> {
  return {
    worker_host: entry.worker_host,
    workspace_path: entry.workspace_path,
    session_id: entry.session_id,
    turn_count: entry.turn_count,
    state: entry.state,
    started_at: iso8601(entry.started_at),
    last_event: entry.last_codex_event,
    last_message: summarizeMessage(entry.last_codex_message),
    last_event_at: entry.last_codex_timestamp === null ? null : iso8601(entry.last_codex_timestamp),
    tokens: {
      input_tokens: entry.codex_input_tokens,
      output_tokens: entry.codex_output_tokens,
      total_tokens: entry.codex_total_tokens
    }
  };
}

function retryIssuePayload(entry: RetrySnapshotEntry): Record<string, unknown> {
  return {
    attempt: entry.attempt,
    due_at: new Date(Date.now() + entry.due_in_ms).toISOString(),
    error: entry.error,
    worker_host: entry.worker_host,
    workspace_path: entry.workspace_path
  };
}

function codexTotalsPayload(totals: OrchestratorSnapshot["codex_totals"]): Record<string, unknown> {
  return {
    input_tokens: totals.inputTokens,
    output_tokens: totals.outputTokens,
    total_tokens: totals.totalTokens,
    seconds_running: totals.secondsRunning
  };
}

function summarizeMessage(message: unknown): string | null {
  if (message === null || message === undefined) {
    return null;
  }
  const summary = humanizeCodexMessage(message);
  return summary === "" ? null : summary;
}

function iso8601(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}
