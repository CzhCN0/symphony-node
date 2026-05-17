import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parseConfig } from "../src/config/schema.js";
import { LinearClient } from "../src/linear/client.js";

const runLiveSmoke = process.env.SYMPHONY_RUN_LIVE_SMOKE === "1";
const skipReason = "set SYMPHONY_RUN_LIVE_SMOKE=1 and LINEAR_API_KEY to run live Linear smoke checks";

describe("live smoke profile", () => {
  test("can authenticate to Linear GraphQL", { skip: runLiveSmoke ? false : skipReason }, async () => {
    assert.ok(process.env.LINEAR_API_KEY, "LINEAR_API_KEY must be set when SYMPHONY_RUN_LIVE_SMOKE=1");
    const settings = parseConfig({
      tracker: {
        kind: "linear",
        api_key: "$LINEAR_API_KEY"
      }
    });
    const client = new LinearClient({ settings });
    const response = await client.graphql(`
      query SymphonyNodeTsLiveSmokeViewer {
        viewer { id name }
      }
    `);

    assert.equal(typeof getPath(response, ["data", "viewer", "id"]), "string");
  });
});

function getPath(value: unknown, segments: string[]): unknown {
  return segments.reduce<unknown>((current, segment) => {
    if (typeof current === "object" && current !== null && !Array.isArray(current)) {
      return (current as Record<string, unknown>)[segment];
    }
    return undefined;
  }, value);
}
