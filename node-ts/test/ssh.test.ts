import assert from "node:assert/strict";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { remoteShellCommand, runSsh, shellEscape, sshArgs } from "../src/ssh.js";

describe("ssh helpers parity", () => {
  test("parses host:port targets and optional ssh config", () => {
    assert.deepEqual(sshArgs("localhost:2222", "echo ready", { SYMPHONY_SSH_CONFIG: "/tmp/symphony-test-ssh-config" }), [
      "-F",
      "/tmp/symphony-test-ssh-config",
      "-T",
      "-p",
      "2222",
      "localhost",
      "bash -lc 'echo ready'"
    ]);
  });

  test("keeps user prefixes and bracketed IPv6 host:port targets", () => {
    assert.deepEqual(sshArgs("root@127.0.0.1:2200", "printf ok", {}), [
      "-T",
      "-p",
      "2200",
      "root@127.0.0.1",
      "bash -lc 'printf ok'"
    ]);

    assert.deepEqual(sshArgs("root@[::1]:2200", "printf ok", {}), [
      "-T",
      "-p",
      "2200",
      "root@[::1]",
      "bash -lc 'printf ok'"
    ]);
  });

  test("leaves unbracketed IPv6-style targets unchanged", () => {
    assert.deepEqual(sshArgs("::1:2200", "printf ok", {}), ["-T", "::1:2200", "bash -lc 'printf ok'"]);
  });

  test("escapes embedded single quotes for remote shell commands", () => {
    assert.equal(shellEscape("printf 'hello'"), "'printf '\"'\"'hello'\"'\"''");
    assert.equal(remoteShellCommand("printf 'hello'"), "bash -lc 'printf '\"'\"'hello'\"'\"''");
  });

  test("runSsh merges stderr by default and can suppress it", async () => {
    const tmp = await tempRoot("ssh-output");
    await withFakeSsh(
      tmp,
      `
printf stdout
printf stderr >&2
exit 0
`,
      async () => {
        assert.deepEqual(await runSsh("worker-01", "echo ready"), {
          output: "stdoutstderr",
          status: 0
        });
        assert.deepEqual(await runSsh("worker-01", "echo ready", { stderrToStdout: false }), {
          output: "stdout",
          status: 0
        });
      }
    );
  });

  test("runSsh reports process startup failures and command timeouts", async () => {
    const previousPath = process.env.PATH;
    const emptyPath = await tempRoot("ssh-empty-path");
    process.env.PATH = emptyPath;
    try {
      await assert.rejects(runSsh("worker-01", "echo ready"), { code: "ENOENT" });
    } finally {
      restoreEnv("PATH", previousPath);
    }

    const tmp = await tempRoot("ssh-timeout");
    await withFakeSsh(
      tmp,
      `
sleep 1
exit 0
`,
      async () => {
        await assert.rejects(runSsh("worker-01", "echo ready", { timeoutMs: 5 }), /command_timeout:5/);
      }
    );
  });
});

async function tempRoot(label: string): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), `symphony-node-ts-${label}-`));
}

async function withFakeSsh(tmp: string, body: string, run: () => Promise<void>): Promise<void> {
  const fakeSsh = path.join(tmp, "ssh");
  const previousPath = process.env.PATH;

  await writeFile(
    fakeSsh,
    `#!/bin/sh
${body}
`
  );
  await chmod(fakeSsh, 0o755);

  try {
    process.env.PATH = `${tmp}:${previousPath ?? ""}`;
    await run();
  } finally {
    restoreEnv("PATH", previousPath);
  }
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
