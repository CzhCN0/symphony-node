import { readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { loadWorkflow, workflowFilePath } from "./workflow.js";
import type { WorkflowDefinition } from "./domain.js";

export interface WorkflowStoreOptions {
  path?: string;
  pollIntervalMs?: number;
  onReloadError?: (reason: unknown) => void;
}

interface WorkflowStamp {
  mtimeMs: number;
  size: number;
  hash: string;
}

export class WorkflowStore {
  private path: string;
  private stamp: WorkflowStamp | null = null;
  private workflow: WorkflowDefinition | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = true;
  private readonly pollIntervalMs: number;
  private readonly onReloadError: (reason: unknown) => void;

  constructor(opts: WorkflowStoreOptions = {}) {
    this.path = opts.path ?? workflowFilePath();
    this.pollIntervalMs = opts.pollIntervalMs ?? 1_000;
    this.onReloadError = opts.onReloadError ?? (() => undefined);
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.forceReload();
    this.schedulePoll();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async current(): Promise<WorkflowDefinition> {
    if (this.workflow === null) {
      await this.forceReload();
    } else {
      await this.reloadIfChanged().catch((reason) => this.onReloadError(reason));
    }

    if (this.workflow === null) {
      throw new Error("workflow_unavailable");
    }

    return this.workflow;
  }

  async forceReload(nextPath = this.path): Promise<void> {
    const workflow = await loadWorkflow(nextPath);
    const stamp = await currentStamp(nextPath);
    this.path = nextPath;
    this.workflow = workflow;
    this.stamp = stamp;
  }

  private schedulePoll(): void {
    if (this.stopped) {
      return;
    }

    this.timer = setTimeout(() => {
      void this.reloadIfChanged()
        .catch((reason) => this.onReloadError(reason))
        .finally(() => this.schedulePoll());
    }, this.pollIntervalMs);
  }

  private async reloadIfChanged(): Promise<void> {
    const nextStamp = await currentStamp(this.path);
    if (this.stamp && stampsEqual(this.stamp, nextStamp)) {
      return;
    }

    const workflow = await loadWorkflow(this.path);
    this.workflow = workflow;
    this.stamp = nextStamp;
  }
}

async function currentStamp(path: string): Promise<WorkflowStamp> {
  const [fileStat, content] = await Promise.all([stat(path), readFile(path)]);
  return {
    mtimeMs: fileStat.mtimeMs,
    size: fileStat.size,
    hash: createHash("sha256").update(content).digest("hex")
  };
}

function stampsEqual(left: WorkflowStamp, right: WorkflowStamp): boolean {
  return left.mtimeMs === right.mtimeMs && left.size === right.size && left.hash === right.hash;
}
