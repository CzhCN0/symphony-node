export interface BlockerRef {
  id: string | null;
  identifier: string | null;
  state: string | null;
}

export interface Issue {
  id: string | null;
  identifier: string | null;
  title: string | null;
  description: string | null;
  priority: number | null;
  state: string | null;
  branch_name: string | null;
  url: string | null;
  assignee_id: string | null;
  labels: string[];
  blocked_by: BlockerRef[];
  assigned_to_worker: boolean;
  created_at: Date | null;
  updated_at: Date | null;
}

export interface WorkflowDefinition {
  config: Record<string, unknown>;
  prompt: string;
  promptTemplate: string;
}

export interface RetryEntry {
  issueId: string;
  identifier: string;
  attempt: number;
  dueAtMs: number;
  retryToken: symbol;
  timer: NodeJS.Timeout;
  error: string | null;
  workerHost?: string | null;
  workspacePath?: string | null;
}

export interface CodexTotals {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  secondsRunning: number;
}

export interface RunningEntry {
  issueId: string;
  identifier: string;
  issue: Issue;
  startedAt: Date;
  workerHost: string | null;
  workspacePath: string | null;
  sessionId: string | null;
  codexAppServerPid: string | null;
  lastCodexEvent: string | null;
  lastCodexTimestamp: Date | null;
  lastCodexMessage: unknown;
  codexInputTokens: number;
  codexOutputTokens: number;
  codexTotalTokens: number;
  codexLastReportedInputTokens: number;
  codexLastReportedOutputTokens: number;
  codexLastReportedTotalTokens: number;
  turnCount: number;
  retryAttempt: number;
}
