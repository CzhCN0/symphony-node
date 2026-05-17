import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { configureLogFile, defaultLogFile, formatLogLine } from "../src/log-file.js";

describe("log file", () => {
  test("defaultLogFile uses the current working directory", () => {
    assert.equal(defaultLogFile(), path.join(process.cwd(), "log", "symphony.log"));
  });

  test("defaultLogFile builds the log path under a custom root", () => {
    assert.equal(defaultLogFile("/tmp/symphony-logs"), "/tmp/symphony-logs/log/symphony.log");
  });

  test("formatLogLine writes stable key-value fields", () => {
    assert.equal(
      formatLogLine(new Date("2026-05-09T00:00:00.000Z"), "info", "Codex session started", {
        issue_id: "issue-1",
        issue_identifier: "MT-1",
        session_id: "thread-turn",
        nested: { ok: true },
        ignored: undefined
      }),
      'time=2026-05-09T00:00:00.000Z level=info message="Codex session started" issue_id=issue-1 issue_identifier=MT-1 session_id=thread-turn nested="{\\"ok\\":true}"\n'
    );
  });

  test("formatLogLine handles scalar, unsafe, and unserializable values", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const line = formatLogLine(new Date("2026-05-09T00:00:00.000Z"), "debug", "line one\nline two", {
      "unsafe key": "value with spaces",
      at: new Date("2026-05-09T01:02:03.000Z"),
      count: 3,
      enabled: false,
      empty: null,
      circular,
      bigint: 1n
    });

    assert.match(line, /message="line one\\\\nline two"/);
    assert.match(line, /unsafe_key="value with spaces"/);
    assert.match(line, /at=2026-05-09T01:02:03.000Z/);
    assert.match(line, /count=3 enabled=false empty=null/);
    assert.match(line, /circular="unserializable_log_value:/);
    assert.match(line, /bigint="unserializable_log_value:/);
  });

  test("rotating logger creates directories and rotates old files", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-log-file-"));
    const logPath = defaultLogFile(tmp);
    const logger = await configureLogFile({
      filePath: logPath,
      maxBytes: 120,
      maxFiles: 2,
      now: () => new Date("2026-05-09T00:00:00.000Z")
    });

    await logger.info("first entry", { issue_id: "issue-1", issue_identifier: "MT-1" });
    await logger.warning("second entry with enough bytes to rotate", {
      issue_id: "issue-2",
      issue_identifier: "MT-2"
    });
    await logger.error("third entry with enough bytes to rotate again", {
      issue_id: "issue-3",
      issue_identifier: "MT-3"
    });

    const current = await readFile(logPath, "utf8");
    const previous = await readFile(`${logPath}.1`, "utf8");
    const older = await readFile(`${logPath}.2`, "utf8");

    assert.match(current, /third entry/);
    assert.match(previous, /second entry/);
    assert.match(older, /first entry/);
  });

  test("rotating logger can disable rotation and still serializes queued debug writes", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "symphony-node-ts-log-file-no-rotate-"));
    const logPath = defaultLogFile(tmp);
    const logger = await configureLogFile({
      filePath: logPath,
      maxBytes: 1,
      maxFiles: 0,
      now: () => new Date("2026-05-09T00:00:00.000Z")
    });

    await Promise.all([logger.debug("debug entry"), logger.info("info entry")]);

    const current = await readFile(logPath, "utf8");
    assert.match(current, /debug entry/);
    assert.match(current, /info entry/);
    await assert.rejects(readFile(`${logPath}.1`, "utf8"));
  });
});
