/**
 * Where a memory came from (spec/data-model.md, documents).
 *
 * The host says it when it retains, and recall and reflect hand it back, so an
 * app can show or open the source:
 *
 * - `conversation`: a chat the host keeps (with Mastra, a memory thread). The
 *   ids let the host load the whole conversation, if it still exists.
 * - `document`: something uploaded or filed, by its name (and a link, if any).
 * - `external`: data from another system (a CRM, a calendar), by its name.
 *
 * The model is told only the kind and the name ("a conversation on 5 May",
 * "the document Lease.pdf"), never a thread id.
 */
import { invalidInput } from "./errors";

export type MemoryOrigin =
  | { kind: "conversation"; threadId: string; resourceId?: string }
  | { kind: "document"; name: string; uri?: string }
  | { kind: "external"; name: string; uri?: string };

const MAX = 500;

function text(v: unknown, what: string, required: boolean): string | undefined {
  if (v === undefined || v === null) {
    if (required) throw invalidInput(`origin.${what} is required`);
    return undefined;
  }
  if (typeof v !== "string" || !v.trim() || v.length > MAX) throw invalidInput(`origin.${what} must be a non-empty string of at most ${MAX} characters`);
  return v;
}

/** A validated copy holding only the known fields, or a thrown INVALID_INPUT. */
export function parseOrigin(v: unknown): MemoryOrigin {
  if (!v || typeof v !== "object") throw invalidInput("origin must be an object");
  const o = v as Record<string, unknown>;
  switch (o["kind"]) {
    case "conversation": {
      const resourceId = text(o["resourceId"], "resourceId", false);
      return { kind: "conversation", threadId: text(o["threadId"], "threadId", true)!, ...(resourceId ? { resourceId } : {}) };
    }
    case "document":
    case "external": {
      const uri = text(o["uri"], "uri", false);
      return { kind: o["kind"], name: text(o["name"], "name", true)!, ...(uri ? { uri } : {}) };
    }
    default:
      throw invalidInput('origin.kind must be "conversation", "document" or "external"');
  }
}

/** Same origin: same kind and the same thread, or the same name and link. */
export function sameOrigin(a: MemoryOrigin, b: MemoryOrigin): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** What the model may read about a source: its kind and name, never an id. */
export function describeOrigin(o: MemoryOrigin): string {
  switch (o.kind) {
    case "conversation":
      return "a conversation";
    case "document":
      return `the document "${o.name}"`;
    case "external":
      return `${o.name} (external data)`;
  }
}
