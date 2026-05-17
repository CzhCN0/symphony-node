import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { WorkflowStore } from "../src/workflow-store.js";

describe("workflow store", () => {
  test("reloads changed workflows and keeps the last good workflow on bad reloads", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-workflow-store-"));
    const workflowPath = path.join(tmp, "WORKFLOW.md");
    const reloadErrors: unknown[] = [];
    await writeFile(
      workflowPath,
      `---
tracker:
  kind: memory
---
First {{ issue.identifier }}
`
    );

    const store = new WorkflowStore({
      path: workflowPath,
      pollIntervalMs: 60_000,
      onReloadError: (reason) => reloadErrors.push(reason)
    });

    try {
      await store.start();
      assert.equal((await store.current()).promptTemplate, "First {{ issue.identifier }}");

      await writeFile(
        workflowPath,
        `---
tracker:
  kind: linear
---
Second {{ issue.identifier }}
`
      );
      assert.equal((await store.current()).promptTemplate, "Second {{ issue.identifier }}");

      await writeFile(
        workflowPath,
        `---
- invalid
- frontmatter
---
Broken
`
      );
      assert.equal((await store.current()).promptTemplate, "Second {{ issue.identifier }}");
      assert.equal(reloadErrors.length, 1);

      await rm(workflowPath);
      assert.equal((await store.current()).promptTemplate, "Second {{ issue.identifier }}");
      assert.equal(reloadErrors.length, 2);
    } finally {
      store.stop();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("start fails when the initial workflow cannot be loaded", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-workflow-store-missing-"));
    const store = new WorkflowStore({ path: path.join(tmp, "missing-WORKFLOW.md") });

    await assert.rejects(store.start(), { code: "missing_workflow_file" });
    store.stop();
    await rm(tmp, { recursive: true, force: true });
  });

  test("current lazily loads and forceReload can switch workflow files", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-workflow-store-lazy-"));
    const firstPath = path.join(tmp, "FIRST.md");
    const secondPath = path.join(tmp, "SECOND.md");
    await writeFile(firstPath, "First prompt\n");
    await writeFile(secondPath, "Second prompt\n");
    const store = new WorkflowStore({ path: firstPath });

    try {
      assert.equal((await store.current()).promptTemplate, "First prompt");
      await store.forceReload(secondPath);
      assert.equal((await store.current()).promptTemplate, "Second prompt");
    } finally {
      store.stop();
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("scheduled polling reloads changed workflows and reports reload errors", async () => {
    await withCapturedTimers(async (timers) => {
      const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-workflow-store-poll-"));
      const workflowPath = path.join(tmp, "WORKFLOW.md");
      const reloadErrors: unknown[] = [];
      await writeFile(workflowPath, "Poll one\n");
      const store = new WorkflowStore({
        path: workflowPath,
        pollIntervalMs: 10,
        onReloadError: (reason) => reloadErrors.push(reason)
      });

      try {
        await store.start();
        assert.equal(timers.length, 1);

        await writeFile(workflowPath, "Poll two\n");
        timers[0]?.callback();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal((await store.current()).promptTemplate, "Poll two");

        await writeFile(
          workflowPath,
          `---
- invalid
---
Broken
`
        );
        timers.at(-1)?.callback();
        await Promise.resolve();
        await Promise.resolve();
        assert.equal((await store.current()).promptTemplate, "Poll two");
        assert.ok(reloadErrors.length >= 1);
      } finally {
        store.stop();
        await rm(tmp, { recursive: true, force: true });
      }
    });
  });
});

interface CapturedTimer {
  callback: () => void;
  cleared: boolean;
}

async function withCapturedTimers(run: (timers: CapturedTimer[]) => Promise<void>): Promise<void> {
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers: CapturedTimer[] = [];

  globalThis.setTimeout = ((callback: Parameters<typeof setTimeout>[0]) => {
    const timer: CapturedTimer = {
      callback: typeof callback === "function" ? () => callback() : () => undefined,
      cleared: false
    };
    timers.push(timer);
    return timer as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    const timer = handle as unknown as CapturedTimer | undefined;
    if (timer !== undefined && typeof timer === "object" && "cleared" in timer) {
      timer.cleared = true;
    }
  }) as typeof clearTimeout;

  try {
    await run(timers);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
}
