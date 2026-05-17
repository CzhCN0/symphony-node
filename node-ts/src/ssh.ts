import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

export interface CommandResult {
  output: string;
  status: number;
}

export interface RunCommandOptions {
  cwd?: string;
  timeoutMs?: number;
  stderrToStdout?: boolean;
}

export function remoteShellCommand(command: string): string {
  return `bash -lc ${shellEscape(command)}`;
}

export async function runSsh(host: string, command: string, opts: RunCommandOptions = {}): Promise<CommandResult> {
  const args = sshArgs(host, command);
  return runProcess("ssh", args, opts);
}

export function startSshPort(host: string, command: string): ChildProcessWithoutNullStreams {
  return spawn("ssh", sshArgs(host, command), {
    stdio: ["pipe", "pipe", "pipe"]
  });
}

export function sshArgs(host: string, command: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const target = parseTarget(host);
  const args: string[] = [];

  if (env.SYMPHONY_SSH_CONFIG && env.SYMPHONY_SSH_CONFIG.trim() !== "") {
    args.push("-F", env.SYMPHONY_SSH_CONFIG);
  }

  args.push("-T");

  if (target.port !== null) {
    args.push("-p", target.port);
  }

  args.push(target.destination, remoteShellCommand(command));
  return args;
}

export function shellEscape(value: string): string {
  return `'${value.replaceAll("'", "'\"'\"'")}'`;
}

async function runProcess(command: string, args: string[], opts: RunCommandOptions): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: opts.cwd,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let output = "";
    let settled = false;
    const timeout =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            if (!settled) {
              settled = true;
              child.kill("SIGKILL");
              reject(new Error(`command_timeout:${opts.timeoutMs}`));
            }
          }, opts.timeoutMs)
        : null;

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (opts.stderrToStdout !== false) {
        output += chunk;
      }
    });

    child.on("error", (error) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (!settled) {
        settled = true;
        reject(error);
      }
    });

    child.on("close", (status) => {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (!settled) {
        settled = true;
        resolve({ output, status: status ?? 1 });
      }
    });
  });
}

function parseTarget(rawTarget: string): { destination: string; port: string | null } {
  const target = rawTarget.trim();
  const match = /^(.*):(\d+)$/.exec(target);

  if (match === null) {
    return { destination: target, port: null };
  }

  const destination = match[1] ?? "";
  const port = match[2] ?? "";

  if (validPortDestination(destination)) {
    return { destination, port };
  }

  return { destination: target, port: null };
}

function validPortDestination(destination: string): boolean {
  return destination !== "" && (!destination.includes(":") || bracketedHost(destination));
}

function bracketedHost(destination: string): boolean {
  return destination.includes("[") && destination.includes("]");
}
