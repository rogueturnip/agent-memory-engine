/**
 * Errors the engine raises on purpose. Each carries a stable `code` so a host
 * can map it to its own response (for example an HTTP status and error code)
 * without matching on message text.
 */
export type MemoryErrorCode =
  | "INVALID_SCOPE"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "FORBIDDEN"
  | "NOT_CONFIGURED"
  /** Reflect produced no usable answer (never a placeholder in its place). */
  | "REFLECT_FAILED";

export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MemoryError";
  }
}

export const invalidScope = (msg: string) => new MemoryError("INVALID_SCOPE", msg);
export const invalidInput = (msg: string) => new MemoryError("INVALID_INPUT", msg);
export const notFound = (msg: string) => new MemoryError("NOT_FOUND", msg);
export const conflict = (msg: string) => new MemoryError("CONFLICT", msg);
export const forbidden = (msg: string) => new MemoryError("FORBIDDEN", msg);
