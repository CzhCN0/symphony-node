import type { Issue } from "../domain.js";

export interface TrackerAdapter {
  fetchCandidateIssues(): Promise<Issue[]>;
  fetchIssuesByStates(states: string[]): Promise<Issue[]>;
  fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]>;
  createComment(issueId: string, body: string): Promise<void>;
  updateIssueState(issueId: string, stateName: string): Promise<void>;
}

export function normalizeTrackerState(state: string | null | undefined): string {
  return typeof state === "string" ? state.trim().toLowerCase() : "";
}
