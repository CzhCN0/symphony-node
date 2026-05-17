import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { SerialQueue } from "../src/orchestrator/serial-queue.js";

describe("serial queue", () => {
  test("runs operations one at a time and continues after failures", async () => {
    const queue = new SerialQueue();
    const events: string[] = [];
    let releaseFirst!: () => void;

    const first = queue.run(async () => {
      events.push("first:start");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push("first:end");
      return 1;
    });
    const second = queue.run(() => {
      events.push("second");
      return 2;
    });

    await Promise.resolve();
    assert.deepEqual(events, ["first:start"]);

    releaseFirst();
    assert.deepEqual(await Promise.all([first, second]), [1, 2]);
    assert.deepEqual(events, ["first:start", "first:end", "second"]);

    await assert.rejects(
      queue.run(() => {
        events.push("third:fail");
        throw new Error("boom");
      }),
      /boom/
    );

    assert.equal(
      await queue.run(() => {
        events.push("fourth");
        return 4;
      }),
      4
    );
    assert.deepEqual(events, ["first:start", "first:end", "second", "third:fail", "fourth"]);
  });
});
