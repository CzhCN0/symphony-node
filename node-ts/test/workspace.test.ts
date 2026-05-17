import assert from "node:assert/strict";
import { access, chmod, mkdir, mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { parseConfig } from "../src/config/schema.js";
import type { Issue } from "../src/domain.js";
import { canonicalize } from "../src/path-safety.js";
import { WorkspaceManager } from "../src/workspace.js";

describe("workspace lifecycle parity", () => {
  test("reuses an existing issue directory without deleting local changes", async () => {
    const tmp = await tempRoot("workspace-reuse");
    const manager = managerFor(tmp);
    const issue = makeIssue({ identifier: "MT-REUSE" });
    const workspace = await manager.createForIssue(issue);
    await writeFile(path.join(workspace, "keep.txt"), "local change");

    assert.equal(await manager.createForIssue(issue), workspace);
    assert.equal(await readFile(path.join(workspace, "keep.txt"), "utf8"), "local change");
  });

  test("uses the default issue workspace and only runs after_create for newly created directories", async () => {
    const tmp = await tempRoot("workspace-default-issue");
    const manager = managerFor(tmp, {
      hooks: { after_create: "printf x >> created.txt" }
    });

    const workspace = await manager.createForIssue(null);
    assert.equal(workspace, path.join(await canonicalize(tmp), "issue"));
    assert.equal(await manager.workspacePathForIssue(null), workspace);
    assert.equal(await readFile(path.join(workspace, "created.txt"), "utf8"), "x");

    await manager.createForIssue(null);
    assert.equal(await readFile(path.join(workspace, "created.txt"), "utf8"), "x");
  });

  test("replaces stale non-directory paths with directories", async () => {
    const tmp = await tempRoot("workspace-stale-file");
    const stalePath = path.join(tmp, "MT_STALE");
    await writeFile(stalePath, "not a directory");
    const manager = managerFor(tmp);

    const workspace = await manager.createForIssue(makeIssue({ identifier: "MT STALE" }));
    const info = await stat(workspace);

    assert.equal(workspace, path.join(await canonicalize(tmp), "MT_STALE"));
    assert.equal(info.isDirectory(), true);
  });

  test("rejects symlink escape issue directories under the configured root", async () => {
    const tmp = await tempRoot("workspace-symlink");
    const root = path.join(tmp, "root");
    const outside = path.join(tmp, "outside");
    await mkdir(root);
    await mkdir(outside);
    await symlink(outside, path.join(root, "MT_ESCAPE"));
    const manager = managerFor(root);

    await assert.rejects(manager.createForIssue(makeIssue({ identifier: "MT ESCAPE" })), /workspace_outside_root/);
  });

  test("rejects removing the workspace root itself", async () => {
    const tmp = await tempRoot("workspace-remove-root");
    const manager = managerFor(tmp);

    await assert.rejects(manager.remove(await canonicalize(tmp)), /workspace_equals_root/);
  });

  test("surfaces after_create hook failures and timeouts", async () => {
    const failureRoot = await tempRoot("workspace-hook-failure");
    const failingManager = managerFor(failureRoot, {
      hooks: { after_create: "exit 7" }
    });
    await assert.rejects(failingManager.createForIssue(makeIssue({ identifier: "MT-FAIL" })), /workspace_hook_failed:after_create/);

    const timeoutRoot = await tempRoot("workspace-hook-timeout");
    const timeoutManager = managerFor(timeoutRoot, {
      hooks: { after_create: "sleep 1", timeout_ms: 5 }
    });
    await assert.rejects(timeoutManager.createForIssue(makeIssue({ identifier: "MT-TIMEOUT" })), /workspace_hook_timeout/);
  });

  test("ignores before_remove hook failures and still removes the workspace", async () => {
    const tmp = await tempRoot("workspace-before-remove");
    const manager = managerFor(tmp, {
      hooks: { before_remove: "printf nope >&2; exit 3" }
    });
    const workspace = await manager.createForIssue(makeIssue({ identifier: "MT-REMOVE" }));

    await manager.remove(workspace);

    await assert.rejects(access(workspace));
  });

  test("removing a missing workspace and unknown issue identifier is a no-op", async () => {
    const tmp = await tempRoot("workspace-remove-missing");
    const manager = managerFor(tmp);

    await manager.remove(path.join(tmp, "MT-MISSING"));
    await manager.removeIssueWorkspaces(null);
    await manager.removeIssueWorkspaces(undefined);
  });

  test("ignores after_run hook failures and timeouts", async () => {
    const failureRoot = await tempRoot("workspace-after-run-failure");
    const failingManager = managerFor(failureRoot, {
      hooks: { after_run: "printf failed >&2; exit 9" }
    });
    const failureWorkspace = await failingManager.createForIssue(makeIssue({ identifier: "MT-AFTER-FAIL" }));

    await failingManager.runAfterRunHook(failureWorkspace, makeIssue({ identifier: "MT-AFTER-FAIL" }));
    await access(failureWorkspace);

    const timeoutRoot = await tempRoot("workspace-after-run-timeout");
    const timeoutManager = managerFor(timeoutRoot, {
      hooks: { after_run: "sleep 1", timeout_ms: 5 }
    });
    const timeoutWorkspace = await timeoutManager.createForIssue(makeIssue({ identifier: "MT-AFTER-TIMEOUT" }));

    await timeoutManager.runAfterRunHook(timeoutWorkspace, makeIssue({ identifier: "MT-AFTER-TIMEOUT" }));
    await access(timeoutWorkspace);
  });

  test("surfaces before_run failures with issue context", async () => {
    const tmp = await tempRoot("workspace-before-run-failure");
    const manager = managerFor(tmp, {
      hooks: { before_run: "printf before-run-failed >&2; exit 4" }
    });
    const workspace = await manager.createForIssue("MT-BEFORE-RUN");

    await assert.rejects(
      manager.runBeforeRunHook(workspace, "MT-BEFORE-RUN"),
      /workspace_hook_failed:before_run:MT-BEFORE-RUN:4:before-run-failed/
    );
  });

  test("remote workspace lifecycle uses ssh host aliases and canonical remote paths", async () => {
    const tmp = await tempRoot("workspace-remote-lifecycle");
    const remoteWorkspace = "/remote/home/.symphony-remote-workspaces/MT-SSH-WS";

    await withFakeSsh(
      tmp,
      `
case "$*" in
  *"__SYMPHONY_WORKSPACE__"*)
    printf '%s\\t%s\\t%s\\n' '__SYMPHONY_WORKSPACE__' '1' '${remoteWorkspace}'
    ;;
esac
exit 0
`,
      async (traceFile) => {
        const manager = managerFor("~/.symphony-remote-workspaces", {
          worker: { ssh_hosts: ["worker-01:2200"] },
          hooks: {
            after_create: "echo after-create",
            before_run: "echo before-run",
            after_run: "echo after-run",
            before_remove: "echo before-remove"
          }
        });

        const workspace = await manager.createForIssue("MT-SSH-WS", "worker-01:2200");
        await manager.runBeforeRunHook(workspace, "MT-SSH-WS", "worker-01:2200");
        await manager.runAfterRunHook(workspace, "MT-SSH-WS", "worker-01:2200");
        await manager.removeIssueWorkspaces("MT-SSH-WS", "worker-01:2200");

        assert.equal(workspace, remoteWorkspace);
        const trace = await readFile(traceFile, "utf8");
        assert.match(trace, /-p 2200 worker-01 bash -lc/);
        assert.match(trace, /__SYMPHONY_WORKSPACE__/);
        assert.match(trace, /~\/.symphony-remote-workspaces\/MT-SSH-WS/);
        assert.match(trace, /\$\{workspace#~\/\}/);
        assert.match(trace, /echo after-create/);
        assert.match(trace, /echo before-run/);
        assert.match(trace, /echo after-run/);
        assert.match(trace, /echo before-remove/);
        assert.match(trace, /rm -rf/);
        assert.match(trace, /\/remote\/home\/.symphony-remote-workspaces\/MT-SSH-WS/);
      }
    );
  });

  test("remote workspace prepare rejects invalid paths and malformed ssh output", async () => {
    const invalidManager = managerFor("bad\nroot");
    await assert.rejects(invalidManager.createForIssue("MT-BAD", "worker-01"), /workspace_path_unreadable/);

    const tmp = await tempRoot("workspace-remote-invalid-output");
    await withFakeSsh(
      tmp,
      `
printf 'not a marker\\n'
exit 0
`,
      async () => {
        const manager = managerFor("/remote/workspaces");
        await assert.rejects(manager.createForIssue("MT-BAD-OUTPUT", "worker-01"), /workspace_prepare_failed:invalid_output/);
      }
    );
  });

  test("remote workspace prepare and remove failures surface stable errors", async () => {
    const prepareTmp = await tempRoot("workspace-remote-prepare-failure");
    await withFakeSsh(
      prepareTmp,
      `
printf 'prepare failed'
exit 7
`,
      async () => {
        const manager = managerFor("/remote/workspaces");
        await assert.rejects(manager.createForIssue("MT-PREPARE-FAIL", "worker-01"), /workspace_prepare_failed:worker-01:7:prepare failed/);
      }
    );

    const removeTmp = await tempRoot("workspace-remote-remove-failure");
    await withFakeSsh(
      removeTmp,
      `
printf 'remove failed'
exit 8
`,
      async () => {
        const manager = managerFor("/remote/workspaces");
        await assert.rejects(manager.remove("/remote/workspaces/MT-REMOVE-FAIL", "worker-01"), /workspace_remove_failed:worker-01:8:remove failed/);
      }
    );
  });

  test("remote existing workspaces skip after_create hooks", async () => {
    const tmp = await tempRoot("workspace-remote-existing");
    const remoteWorkspace = "/remote/workspaces/MT-EXISTING";

    await withFakeSsh(
      tmp,
      `
case "$*" in
  *"__SYMPHONY_WORKSPACE__"*)
    printf '%s\\t%s\\t%s\\n' '__SYMPHONY_WORKSPACE__' '0' '${remoteWorkspace}'
    ;;
esac
exit 0
`,
      async (traceFile) => {
        const manager = managerFor("/remote/workspaces", {
          hooks: { after_create: "echo should-not-run" }
        });

        assert.equal(await manager.createForIssue("MT-EXISTING", "worker-01"), remoteWorkspace);
        const trace = await readFile(traceFile, "utf8");
        assert.equal(trace.includes("should-not-run"), false);
      }
    );
  });

  test("local removeIssueWorkspaces clears all configured ssh workers", async () => {
    const tmp = await tempRoot("workspace-remote-remove-all-hosts");

    await withFakeSsh(
      tmp,
      `
exit 0
`,
      async (traceFile) => {
        const manager = managerFor("/remote/workspaces", {
          worker: { ssh_hosts: ["worker-a", "worker-b:2022"] }
        });

        await manager.removeIssueWorkspaces("MT ALL");

        const trace = await readFile(traceFile, "utf8");
        assert.match(trace, /worker-a bash -lc/);
        assert.match(trace, /-p 2022 worker-b bash -lc/);
        assert.match(trace, /rm -rf/);
        assert.match(trace, /\/remote\/workspaces\/MT_ALL/);
      }
    );
  });
});

async function tempRoot(label: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `symphony-node-ts-${label}-`));
}

function managerFor(root: string, overrides: Record<string, unknown> = {}): WorkspaceManager {
  return new WorkspaceManager({
    settings: parseConfig(
      deepMerge(
        {
          workspace: { root }
        },
        overrides
      ),
      { tmpDir: root }
    )
  });
}

function makeIssue(overrides: Partial<Issue> = {}): Issue {
  return {
    id: "issue-1",
    identifier: "MT-1",
    title: "Example",
    description: "Example description",
    priority: 1,
    state: "Todo",
    branch_name: null,
    url: null,
    assignee_id: null,
    labels: [],
    blocked_by: [],
    assigned_to_worker: true,
    created_at: null,
    updated_at: null,
    ...overrides
  };
}

function deepMerge(left: Record<string, unknown>, right: Record<string, unknown>): Record<string, unknown> {
  const output = { ...left };
  for (const [key, value] of Object.entries(right)) {
    const existing = output[key];
    if (isRecord(existing) && isRecord(value)) {
      output[key] = deepMerge(existing, value);
    } else {
      output[key] = value;
    }
  }
  return output;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function withFakeSsh(tmp: string, body: string, run: (traceFile: string) => Promise<void>): Promise<void> {
  const traceFile = path.join(tmp, "ssh.trace");
  const fakeSsh = path.join(tmp, "ssh");
  const previousPath = process.env.PATH;
  const previousTrace = process.env.SYMP_TEST_SSH_TRACE;

  await writeFile(
    fakeSsh,
    `#!/bin/sh
trace_file="\${SYMP_TEST_SSH_TRACE:-/tmp/symphony-fake-ssh.trace}"
printf 'ARGV:%s\\n' "$*" >> "$trace_file"
${body}
`
  );
  await chmod(fakeSsh, 0o755);

  try {
    process.env.SYMP_TEST_SSH_TRACE = traceFile;
    process.env.PATH = `${tmp}:${previousPath ?? ""}`;
    await run(traceFile);
  } finally {
    restoreEnv("PATH", previousPath);
    restoreEnv("SYMP_TEST_SSH_TRACE", previousTrace);
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
