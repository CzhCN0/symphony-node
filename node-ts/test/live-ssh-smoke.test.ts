import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseConfig } from "../src/config/schema.js";
import { runSsh, shellEscape } from "../src/ssh.js";
import { WorkspaceManager } from "../src/workspace.js";

const runSshSmoke = process.env.SYMPHONY_RUN_SSH_SMOKE === "1";
const sshHost = process.env.SYMPHONY_SSH_HOST ?? "";
const workspaceRoot = process.env.SYMPHONY_SSH_WORKSPACE_ROOT ?? "~/.symphony-node-ts-smoke-workspaces";
const skipReason = "set SYMPHONY_RUN_SSH_SMOKE=1 and SYMPHONY_SSH_HOST to run live SSH worker smoke checks";

describe("live SSH worker smoke profile", () => {
  test(
    "can create, hook, probe, and remove a remote workspace",
    { skip: runSshSmoke ? false : skipReason, timeout: 60_000 },
    async () => {
      assert.ok(sshHost, "SYMPHONY_SSH_HOST must be set when SYMPHONY_RUN_SSH_SMOKE=1");

      const identifier = `SMOKE-SSH-${Date.now()}`;
      const manager = new WorkspaceManager({
        settings: parseConfig({
          tracker: { kind: "memory" },
          workspace: { root: workspaceRoot },
          worker: { ssh_hosts: [sshHost] },
          hooks: {
            after_create: "printf after_create > after_create.txt",
            before_run: "printf before_run > before_run.txt",
            after_run: "printf after_run > after_run.txt",
            before_remove: "test -f after_create.txt"
          }
        })
      });

      let workspace: string | null = null;
      try {
        workspace = await manager.createForIssue(identifier, sshHost);
        assert.match(workspace, /SMOKE-SSH-/);

        await manager.runBeforeRunHook(workspace, identifier, sshHost);
        await manager.runAfterRunHook(workspace, identifier, sshHost);

        const probe = await runSsh(
          sshHost,
          [
            `cd ${shellEscape(workspace)}`,
            "test -f after_create.txt",
            "test -f before_run.txt",
            "test -f after_run.txt",
            "printf ok"
          ].join(" && "),
          { timeoutMs: 30_000 }
        );

        assert.equal(probe.status, 0, probe.output);
        assert.match(probe.output, /ok/);
      } finally {
        await manager.removeIssueWorkspaces(identifier, sshHost).catch(() => undefined);
      }
    }
  );
});
