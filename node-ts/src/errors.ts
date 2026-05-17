export class SymphonyError extends Error {
  readonly code: string;
  readonly details: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "SymphonyError";
    this.code = code;
    this.details = details;
  }
}

export function errorCode(reason: unknown): string {
  if (reason instanceof SymphonyError) {
    return reason.code;
  }

  if (reason instanceof Error) {
    return reason.name;
  }

  return String(reason);
}
