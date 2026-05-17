import { mkdir, rename, rm, stat, appendFile } from "node:fs/promises";
import path from "node:path";

const defaultLogRelativePath = path.join("log", "symphony.log");
const defaultMaxBytes = 10 * 1024 * 1024;
const defaultMaxFiles = 5;

export type LogLevel = "debug" | "info" | "warning" | "error";

export interface RuntimeLogger {
  debug(message: string, fields?: Record<string, unknown>): Promise<void> | void;
  info(message: string, fields?: Record<string, unknown>): Promise<void> | void;
  warning(message: string, fields?: Record<string, unknown>): Promise<void> | void;
  error(message: string, fields?: Record<string, unknown>): Promise<void> | void;
}

export interface RotatingLogFileOptions {
  filePath: string;
  maxBytes?: number;
  maxFiles?: number;
  now?: () => Date;
}

export function defaultLogFile(logsRoot = process.cwd()): string {
  return path.join(logsRoot, defaultLogRelativePath);
}

export async function configureLogFile(opts: RotatingLogFileOptions): Promise<RotatingLogFile> {
  const logger = new RotatingLogFile(opts);
  await logger.ensureReady();
  return logger;
}

export class RotatingLogFile {
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly now: () => Date;
  private chain: Promise<void> = Promise.resolve();

  constructor(opts: RotatingLogFileOptions) {
    this.filePath = path.resolve(opts.filePath);
    this.maxBytes = opts.maxBytes ?? defaultMaxBytes;
    this.maxFiles = opts.maxFiles ?? defaultMaxFiles;
    this.now = opts.now ?? (() => new Date());
  }

  async ensureReady(): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
  }

  write(level: LogLevel, message: string, fields: Record<string, unknown> = {}): Promise<void> {
    const line = formatLogLine(this.now(), level, message, fields);
    this.chain = this.chain.then(() => this.writeLine(line));
    return this.chain;
  }

  debug(message: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.write("debug", message, fields);
  }

  info(message: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.write("info", message, fields);
  }

  warning(message: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.write("warning", message, fields);
  }

  error(message: string, fields: Record<string, unknown> = {}): Promise<void> {
    return this.write("error", message, fields);
  }

  private async writeLine(line: string): Promise<void> {
    await this.ensureReady();
    await this.rotateIfNeeded(Buffer.byteLength(line));
    await appendFile(this.filePath, line, "utf8");
  }

  private async rotateIfNeeded(nextBytes: number): Promise<void> {
    if (this.maxFiles <= 0 || this.maxBytes <= 0) {
      return;
    }

    const size = await fileSize(this.filePath);
    if (size === 0 || size + nextBytes <= this.maxBytes) {
      return;
    }

    await rm(`${this.filePath}.${this.maxFiles}`, { force: true });
    for (let index = this.maxFiles - 1; index >= 1; index -= 1) {
      await renameIfExists(`${this.filePath}.${index}`, `${this.filePath}.${index + 1}`);
    }
    await renameIfExists(this.filePath, `${this.filePath}.1`);
  }
}

export function formatLogLine(
  timestamp: Date,
  level: LogLevel,
  message: string,
  fields: Record<string, unknown> = {}
): string {
  const parts = [
    `time=${timestamp.toISOString()}`,
    `level=${level}`,
    `message=${formatLogValue(message)}`,
    ...Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => `${safeLogKey(key)}=${formatLogValue(value)}`)
  ];
  return `${parts.join(" ")}\n`;
}

function formatLogValue(value: unknown): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === "string") {
    return quoteIfNeeded(value);
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return String(value);
  }
  try {
    return quoteIfNeeded(JSON.stringify(value) ?? String(value));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return quoteIfNeeded(`unserializable_log_value:${reason}`);
  }
}

function quoteIfNeeded(value: string): string {
  const normalized = value.replaceAll("\n", "\\n").replaceAll("\r", "\\r");
  return /^[A-Za-z0-9._:/@-]+$/.test(normalized) ? normalized : JSON.stringify(normalized);
}

function safeLogKey(key: string): string {
  return key.replace(/[^A-Za-z0-9_.-]/g, "_");
}

async function fileSize(filePath: string): Promise<number> {
  try {
    return (await stat(filePath)).size;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

async function renameIfExists(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return;
    }
    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}
