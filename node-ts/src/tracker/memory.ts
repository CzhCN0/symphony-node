import type { Issue } from "../domain.js";
import { normalizeTrackerState, type TrackerAdapter } from "./tracker.js";

export interface MemoryTrackerOptions {
  issues?: Issue[];
  onComment?: (issueId: string, body: string) => void;
  onStateUpdate?: (issueId: string, stateName: string) => void;
}

export class MemoryTracker implements TrackerAdapter {
  private readonly issues: Issue[];
  private readonly onComment: ((issueId: string, body: string) => void) | undefined;
  private readonly onStateUpdate: ((issueId: string, stateName: string) => void) | undefined;

  constructor(opts: MemoryTrackerOptions = {}) {
    this.issues = opts.issues ?? [];
    this.onComment = opts.onComment;
    this.onStateUpdate = opts.onStateUpdate;
  }

  async fetchCandidateIssues(): Promise<Issue[]> {
    return [...this.issues];
  }

  async fetchIssuesByStates(states: string[]): Promise<Issue[]> {
    const wantedStates = new Set(states.map(normalizeTrackerState));
    return this.issues.filter((issue) => wantedStates.has(normalizeTrackerState(issue.state)));
  }

  async fetchIssueStatesByIds(issueIds: string[]): Promise<Issue[]> {
    const wantedIds = new Set(issueIds);
    return this.issues.filter((issue) => issue.id !== null && wantedIds.has(issue.id));
  }

  async createComment(issueId: string, body: string): Promise<void> {
    this.onComment?.(issueId, body);
  }

  async updateIssueState(issueId: string, stateName: string): Promise<void> {
    this.onStateUpdate?.(issueId, stateName);
  }
}
