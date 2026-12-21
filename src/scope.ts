import { invalidInput, invalidScope } from "./errors";

/**
 * WHERE a piece of work happens: one bank inside one tenant.
 *
 * There is no engine entry point without one. The tenant id is opaque to the
 * engine — the host decides its shape (for example `org:<uuid>`, `user:<uuid>`)
 * and is responsible for never handing a caller a scope it does not belong to.
 */
export interface MemoryScope {
  tenantId: string;
  bankId: string;
}

/**
 * WHO is looking: decides which rows inside the tenant are visible
 *. Resolved by the host from its own
 * authorization, per request — never from model output or tool arguments.
 */
export interface Viewer {
  userId: string | null;
  /** Audiences this viewer belongs to inside the tenant, e.g. `["admins"]`. */
  audiences: readonly string[];
}

/**
 * Background work (consolidation, refresh, sweeps) runs as the system viewer:
 * it sees every visibility level inside ONE tenant so it can build each
 * level's derived knowledge from exactly that level's facts. It is never used
 * on a path that answers a person.
 */
export const SYSTEM = Symbol("memory.system-viewer");
export type Actor = Viewer | typeof SYSTEM;

/** Who may see one row. */
export type Visibility =
  | { level: "tenant" }
  | { level: "audience"; audience: string }
  | { level: "private"; ownerUserId: string };

export const TENANT_VISIBLE: Visibility = { level: "tenant" };

const TOKEN = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,199}$/;
const AUDIENCE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function assertScope(scope: MemoryScope): MemoryScope {
  if (!scope || typeof scope !== "object") throw invalidScope("scope is required");
  if (typeof scope.tenantId !== "string" || !TOKEN.test(scope.tenantId)) {
    throw invalidScope("tenantId must be 1-200 characters of letters, digits and : . _ -");
  }
  if (typeof scope.bankId !== "string" || !TOKEN.test(scope.bankId)) {
    throw invalidScope("bankId must be 1-200 characters of letters, digits and : . _ -");
  }
  return scope;
}

export function assertViewer(viewer: Viewer): Viewer {
  if (!viewer || typeof viewer !== "object") throw invalidScope("viewer is required");
  if (viewer.userId !== null && (typeof viewer.userId !== "string" || !TOKEN.test(viewer.userId))) {
    throw invalidScope("viewer.userId must be null or 1-200 characters of letters, digits and : . _ -");
  }
  for (const a of viewer.audiences) {
    // A comma would split into two audiences inside the session setting.
    if (!AUDIENCE.test(a)) throw invalidScope(`audience "${a}" must match ${AUDIENCE.source}`);
  }
  return viewer;
}

export function assertVisibility(v: Visibility): Visibility {
  switch (v.level) {
    case "tenant":
      return v;
    case "audience":
      if (!AUDIENCE.test(v.audience)) throw invalidInput(`audience "${v.audience}" must match ${AUDIENCE.source}`);
      return v;
    case "private":
      if (typeof v.ownerUserId !== "string" || !TOKEN.test(v.ownerUserId)) {
        throw invalidInput("private visibility needs an ownerUserId");
      }
      return v;
    default:
      throw invalidInput("unknown visibility level");
  }
}

/** The three stored columns for one visibility. */
export function visibilityColumns(v: Visibility): {
  visibility: Visibility["level"];
  audience: string | null;
  owner_user_id: string | null;
} {
  switch (v.level) {
    case "tenant":
      return { visibility: "tenant", audience: null, owner_user_id: null };
    case "audience":
      return { visibility: "audience", audience: v.audience, owner_user_id: null };
    case "private":
      return { visibility: "private", audience: null, owner_user_id: v.ownerUserId };
  }
}

export function visibilityFromRow(row: {
  visibility: string;
  audience: string | null;
  owner_user_id: string | null;
}): Visibility {
  if (row.visibility === "audience" && row.audience) return { level: "audience", audience: row.audience };
  if (row.visibility === "private" && row.owner_user_id) return { level: "private", ownerUserId: row.owner_user_id };
  return TENANT_VISIBLE;
}

/**
 * Can this viewer see a row at this visibility? The SAME rule as the RLS
 * policy's `memory.can_see`, used for checks the engine makes before writing
 * (a viewer may only create what they could read back).
 */
export function canSee(actor: Actor, v: Visibility): boolean {
  if (actor === SYSTEM) return true;
  switch (v.level) {
    case "tenant":
      return true;
    case "audience":
      return actor.audiences.includes(v.audience);
    case "private":
      return actor.userId !== null && actor.userId === v.ownerUserId;
  }
}
