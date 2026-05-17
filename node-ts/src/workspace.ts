import { mkdir, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Issue } from "./domain.js";
import type { SymphonySettings } from "./config/schema.js";
import { canonicalize, workspaceKey } from "./path-safety.js";
import { runSsh, shellEscape } from "./ssh.js";
import { spawn } from "node:child_process";

export type WorkerHost = string | null;

export interface WorkspaceManagerOptions {
  settings: SymphonySettings;
}

export interface WorkspaceContext {
  issue_id: string | null;
  issue_identifier: string;
}

export class WorkspaceManager {
  private readonly settings: SymphonySettings;

  constructor(opts: WorkspaceManagerOptions) {
    this.settings = opts.settings;
  }

  async createForIssue(issueOrIdentifier: Issue | string | null, workerHost: WorkerHost = null): Promise<string> {
    const context = issueContext(issueOrIdentifier);
    const safeId = workspaceKey(context.issue_identifier);
    const workspace = await this.workspacePathForSafeId(safeId, workerHost);
    await this.validateWorkspacePath(workspace, workerHost);
    const prepared = await this.ensureWorkspace(workspace, workerHost);

    if (prepared.created && this.settings.hooks.afterCreate !== null) {
      await this.runHook(this.settings.hooks.afterCreate, prepared.workspace, context, "after_create", workerHost);
    }

    return prepared.workspace;
  }

  async remove(workspace: string, workerHost: WorkerHost = null): Promise<void> {
    if (workerHost !== null) {
      await this.runBeforeRemoveHook(workspace, workerHost);
      const result = await runSsh(workerHost, `rm -rf ${shellEscape(workspace)}`, {
        timeoutMs: this.settings.hooks.timeoutMs
      });
      if (result.status !== 0) {
        throw new Error(`workspace_remove_failed:${workerHost}:${result.status}:${result.output}`);
      }
      return;
    }

    if (await exists(workspace)) {
      await this.validateWorkspacePath(workspace, null);
      await this.runBeforeRemoveHook(workspace, null);
    }

    await rm(workspace, { recursive: true, force: true });
  }

  async removeIssueWorkspaces(identifier: string | null | undefined, workerHost: WorkerHost = null): Promise<void> {
    if (typeof identifier !== "string") {
      return;
    }

    if (workerHost === null && this.settings.worker.sshHosts.length > 0) {
      await Promise.all(this.settings.worker.sshHosts.map((host) => this.removeIssueWorkspaces(identifier, host)));
      return;
    }

    const workspace = await this.workspacePathForSafeId(workspaceKey(identifier), workerHost);
    await this.remove(workspace, workerHost).catch(() => undefined);
  }

  async runBeforeRunHook(workspace: string, issueOrIdentifier: Issue | string | null, workerHost: WorkerHost = null): Promise<void> {
    if (this.settings.hooks.beforeRun !== null) {
      await this.runHook(this.settings.hooks.beforeRun, workspace, issueContext(issueOrIdentifier), "before_run", workerHost);
    }
  }

  async runAfterRunHook(workspace: string, issueOrIdentifier: Issue | string | null, workerHost: WorkerHost = null): Promise<void> {
    if (this.settings.hooks.afterRun !== null) {
      await this.runHook(this.settings.hooks.afterRun, workspace, issueContext(issueOrIdentifier), "after_run", workerHost).catch(
        () => undefined
      );
    }
  }

  async workspacePathForIssue(issueOrIdentifier: Issue | string | null, workerHost: WorkerHost = null): Promise<string> {
    return this.workspacePathForSafeId(workspaceKey(issueContext(issueOrIdentifier).issue_identifier), workerHost);
  }

  private async workspacePathForSafeId(safeId: string, workerHost: WorkerHost): Promise<string> {
    const rawPath = path.join(this.settings.workspace.root, safeId);
    return workerHost === null ? canonicalize(rawPath) : rawPath;
  }

  private async ensureWorkspace(workspace: string, workerHost: WorkerHost): Promise<{ created: boolean; workspace: string }> {
    if (workerHost !== null) {
      const script = [
        "set -eu",
        `workspace=${shellEscape(workspace)}`,
        `case "$workspace" in '~') workspace="$HOME" ;; '~/'*) workspace="$HOME/\${workspace#~/}" ;; esac`,
        `if [ -d "$workspace" ]; then created=0; elif [ -e "$workspace" ]; then rm -rf "$workspace"; mkdir -p "$workspace"; created=1; else mkdir -p "$workspace"; created=1; fi`,
        `cd "$workspace"`,
        `printf '%s\\t%s\\t%s\\n' '__SYMPHONY_WORKSPACE__' "$created" "$(pwd -P)"`
      ].join("\n");
      const result = await runSsh(workerHost, script, { timeoutMs: this.settings.hooks.timeoutMs });
      if (result.status !== 0) {
        throw new Error(`workspace_prepare_failed:${workerHost}:${result.status}:${result.output}`);
      }
      return parseRemoteWorkspaceOutput(result.output);
    }

    const existing = await fileType(workspace);
    if (existing === "dir") {
      return { created: false, workspace };
    }

    if (existing !== "missing") {
      await rm(workspace, { recursive: true, force: true });
    }

    await mkdir(workspace, { recursive: true });
    return { created: true, workspace };
  }

  private async validateWorkspacePath(workspace: string, workerHost: WorkerHost): Promise<void> {
    if (workerHost !== null) {
      if (workspace.trim() === "" || workspace.includes("\n") || workspace.includes("\r") || workspace.includes("\0")) {
        throw new Error(`workspace_path_unreadable:${workerHost}`);
      }
      return;
    }

    const canonicalWorkspace = await canonicalize(workspace);
    const canonicalRoot = await canonicalize(this.settings.workspace.root);
    const rootPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : `${canonicalRoot}${path.sep}`;

    if (canonicalWorkspace === canonicalRoot) {
      throw new Error(`workspace_equals_root:${canonicalWorkspace}`);
    }

    const workspaceWithSep = canonicalWorkspace.endsWith(path.sep) ? canonicalWorkspace : `${canonicalWorkspace}${path.sep}`;
    if (!workspaceWithSep.startsWith(rootPrefix)) {
      throw new Error(`workspace_outside_root:${canonicalWorkspace}:${canonicalRoot}`);
    }
  }

  private async runBeforeRemoveHook(workspace: string, workerHost: WorkerHost): Promise<void> {
    if (this.settings.hooks.beforeRemove === null) {
      return;
    }

    const context = { issue_id: null, issue_identifier: path.basename(workspace) };

    if (workerHost !== null) {
      const command = `workspace=${shellEscape(workspace)}\nif [ -d "$workspace" ]; then cd "$workspace"; ${this.settings.hooks.beforeRemove}; fi`;
      await runSsh(workerHost, command, { timeoutMs: this.settings.hooks.timeoutMs }).catch(() => undefined);
      return;
    }

    if (await isDirectory(workspace)) {
      await this.runHook(this.settings.hooks.beforeRemove, workspace, context, "before_remove", null).catch(() => undefined);
    }
  }

  private async runHook(
    command: string,
    workspace: string,
    context: WorkspaceContext,
    hookName: string,
    workerHost: WorkerHost
  ): Promise<void> {
    if (workerHost !== null) {
      const result = await runSsh(workerHost, `cd ${shellEscape(workspace)} && ${command}`, {
        timeoutMs: this.settings.hooks.timeoutMs
      });
      if (result.status !== 0) {
        throw new Error(`workspace_hook_failed:${hookName}:${context.issue_identifier}:${result.status}:${result.output}`);
      }
      return;
    }

    const result = await runLocalShell(command, { cwd: workspace, timeoutMs: this.settings.hooks.timeoutMs });
    if (result.status !== 0) {
      throw new Error(`workspace_hook_failed:${hookName}:${context.issue_identifier}:${result.status}:${result.output}`);
    }
  }
}

function issueContext(issueOrIdentifier: Issue | string | null): WorkspaceContext {
  if (typeof issueOrIdentifier === "string") {
    return { issue_id: null, issue_identifier: issueOrIdentifier };
  }

  if (issueOrIdentifier && typeof issueOrIdentifier === "object") {
    return {
      issue_id: issueOrIdentifier.id,
      issue_identifier: issueOrIdentifier.identifier ?? "issue"
    };
  }

  return { issue_id: null, issue_identifier: "issue" };
}

async function runLocalShell(command: string, opts: { cwd: string; timeoutMs: number }): Promise<{ output: string; status: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", ["-lc", command], {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        child.kill("SIGKILL");
        reject(new Error(`workspace_hook_timeout:${opts.timeoutMs}`));
      }
    }, opts.timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    child.on("close", (status) => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ output, status: status ?? 1 });
      }
    });
  });
}

async function exists(target: string): Promise<boolean> {
  return fileType(target).then((type) => type !== "missing");
}

async function isDirectory(target: string): Promise<boolean> {
  return fileType(target).then((type) => type === "dir");
}

async function fileType(target: string): Promise<"dir" | "file" | "missing"> {
  try {
    const info = await stat(target);
    return info.isDirectory() ? "dir" : "file";
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "missing";
    }
    throw error;
  }
}

function parseRemoteWorkspaceOutput(output: string): { created: boolean; workspace: string } {
  for (const line of output.split("\n")) {
    const [marker, created, workspace] = line.split("\t");
    if (marker === "__SYMPHONY_WORKSPACE__" && (created === "0" || created === "1") && workspace) {
      return { created: created === "1", workspace };
    }
  }
  throw new Error(`workspace_prepare_failed:invalid_output:${output}`);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}
