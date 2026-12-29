import { createHash } from "node:crypto";
import type { SqlPool, Tx } from "./db";
import { withScope } from "./db";
import type { MemoryScope, Viewer, Visibility } from "./scope";

/**
 * The always-on profile (issue #9): a short picture of the person that sits in
 * every prompt, while recall still fetches everything else on demand.
 *
 * A profile is a mental model with a reserved id, one per visibility level, so
 * it is an authored note with its own history, refreshed after consolidation,
 * and written as a reader of exactly its own level: a private memory can never
 * reach a profile someone else reads. It is never the source of truth: every
 * line cites the memories it came from, and a line whose memories are all
 * superseded, retracted or out of the reader's sight is dropped when it is read.
 *
 * The model writes the lines and picks their citations. Code does the rest:
 * it drops a line that cites nothing real, dates each line from its memories
 * ("last confirmed"), and renders the text the same way every time.
 */

export const PROFILE_NAME = "Profile";
export const PROFILE_SOURCE_QUERY = "Who is this person: what lasts about them, and what is going on for them now?";

const hex20 = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 20);

/** The reserved mental-model id of the profile at one visibility level. */
export function profileId(v: Visibility): string {
  switch (v.level) {
    case "tenant":
      return "profile";
    case "audience":
      return `profile-a-${hex20(v.audience)}`;
    case "private":
      return `profile-u-${hex20(v.ownerUserId)}`;
  }
}

export const isProfileId = (id: string): boolean => id === "profile" || /^profile-[au]-[0-9a-f]{20}$/.test(id);

export interface ProfileLine {
  text: string;
  /** Memory ids the line rests on. Never empty. */
  cites: string[];
  /** The newest date among its memories (YYYY-MM-DD), worked out in code. */
  confirmed: string | null;
}

export interface Profile {
  /** Stable traits and preferences. */
  lasting: ProfileLine[];
  /** Ongoing situations and plans. */
  current: ProfileLine[];
}

/** A memory as the profile writer sees it: `alias` is what it cites. */
export interface ProfileSource {
  alias: string;
  id: string;
  text: string;
  type: string;
  said: Date | null;
}

const MAX_LINES = 40;
const MAX_LINE_CHARS = 300;
const PARTS = ["lasting", "current"] as const;

function parseJson(raw: string): unknown {
  const t = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(t);
  const body = fenced ? fenced[1]! : t;
  try {
    return JSON.parse(body);
  } catch {
    const first = body.indexOf("{");
    const last = body.lastIndexOf("}");
    if (first < 0 || last <= first) return null;
    try {
      return JSON.parse(body.slice(first, last + 1));
    } catch {
      return null;
    }
  }
}

/** A line's own text: one line, no date the model wrote (the date is code's), not too long. */
function cleanText(v: unknown): string {
  if (typeof v !== "string") return "";
  let t = v.replace(/\s+/g, " ").trim();
  t = t.replace(/^[-*•]\s*/, "");
  // Trailing citations and dates are code's to add, in whatever order the model wrote them.
  for (let before = ""; before !== t; ) {
    before = t;
    t = t.replace(/\s*\[[a-z]?\d+\]$/i, "").replace(/\s*\((?:last )?confirmed[^)]*\)$/i, "").trim();
  }
  return t.length > MAX_LINE_CHARS ? `${t.slice(0, MAX_LINE_CHARS - 1).trimEnd()}…` : t;
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * The writer's reply, checked: a line that cites no memory it was shown is
 * dropped; each kept line is dated from its memories. Null when the reply is
 * not the expected shape at all.
 */
export function parseProfileReply(raw: string, sources: readonly ProfileSource[]): Profile | null {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (!PARTS.some((p) => Array.isArray(obj[p]))) return null;
  const byAlias = new Map(sources.map((s) => [s.alias.toLowerCase(), s]));
  const out: Profile = { lasting: [], current: [] };
  for (const part of PARTS) {
    const items = Array.isArray(obj[part]) ? (obj[part] as unknown[]) : [];
    const seen = new Set<string>();
    for (const item of items) {
      if (out[part].length >= MAX_LINES) break;
      if (!item || typeof item !== "object") continue;
      const text = cleanText((item as { text?: unknown }).text);
      if (!text || seen.has(text.toLowerCase())) continue;
      const rawCites = (item as { cites?: unknown }).cites;
      const cited = (Array.isArray(rawCites) ? rawCites : [])
        .map((c) => (typeof c === "string" ? byAlias.get(c.replace(/[[\]\s]/g, "").toLowerCase()) : undefined))
        .filter((s): s is ProfileSource => s !== undefined);
      const ids = [...new Set(cited.map((s) => s.id))];
      if (!ids.length) continue;
      const newest = cited.reduce<Date | null>((a, s) => (s.said && (!a || s.said > a) ? s.said : a), null);
      seen.add(text.toLowerCase());
      out[part].push({ text, cites: ids, confirmed: day(newest) });
    }
  }
  return out;
}

/** Only the lines at least one of whose memories the reader can still see as current. */
export function keepLive(p: Profile, live: ReadonlySet<string>): Profile {
  const keep = (lines: ProfileLine[]) => lines.filter((l) => l.cites.some((id) => live.has(id)));
  return { lasting: keep(p.lasting), current: keep(p.current) };
}

/** The profile as text, the same bytes for the same profile. Empty when it has no lines. */
export function renderProfile(p: Profile): string {
  const line = (l: ProfileLine) => `- ${l.text}${l.confirmed ? ` (last confirmed ${l.confirmed})` : ""}`;
  const parts: string[] = [];
  if (p.lasting.length) parts.push(`## Lasting\n\n${p.lasting.map(line).join("\n")}`);
  if (p.current.length) parts.push(`## Current\n\n${p.current.map(line).join("\n")}`);
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

/** A stored profile (`reflect_response.profile`), or null when it is not one. */
export function storedProfile(v: unknown): Profile | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const lines = (x: unknown): ProfileLine[] | null =>
    Array.isArray(x)
      ? x.flatMap((l) => {
          const r = l as Partial<ProfileLine> | null;
          return r && typeof r.text === "string" && Array.isArray(r.cites) && r.cites.every((c) => typeof c === "string") && r.cites.length
            ? [{ text: r.text, cites: r.cites, confirmed: typeof r.confirmed === "string" ? r.confirmed : null }]
            : [];
        })
      : null;
  const lasting = lines(o["lasting"]);
  const current = lines(o["current"]);
  return lasting && current ? { lasting, current } : null;
}

/** What the profile writer reads: the person's own memories, newest first, within a budget. */
export async function profileSources(tx: Tx, scope: MemoryScope, opts: { before: Date; maxChars: number; maxRows?: number }): Promise<ProfileSource[]> {
  // The person's words: their own facts, and observations built from at least one of them.
  // What only the assistant said (experience) is not who they are.
  const { rows } = await tx.query<{ id: string; text: string; fact_type: string; said: Date | string | null }>(
    `SELECT u.id, u.text, u.fact_type, coalesce(u.mentioned_at, u.occurred_start, u.created_at) AS said
       FROM memory.memory_units u
      WHERE u.tenant_id = $1 AND u.bank_id = $2 AND u.updated_at <= $3
        AND (u.fact_type = 'world'
             OR (u.fact_type = 'observation' AND EXISTS (
                   SELECT 1 FROM memory.memory_units s
                    WHERE s.tenant_id = u.tenant_id AND s.bank_id = u.bank_id AND s.id = ANY (u.source_memory_ids) AND s.fact_type = 'world')))
      ORDER BY said DESC NULLS LAST, u.id
      LIMIT $4`,
    [scope.tenantId, scope.bankId, opts.before, opts.maxRows ?? 400],
  );
  const out: ProfileSource[] = [];
  let used = 0;
  for (const r of rows) {
    used += r.text.length + 24;
    if (used > opts.maxChars && out.length) break;
    out.push({ alias: `m${out.length + 1}`, id: r.id, text: r.text, type: r.fact_type, said: r.said ? new Date(r.said) : null });
  }
  return out;
}

/** The writer's input: today, then the memories, newest first, each with its alias and date. */
export function profileInput(sources: readonly ProfileSource[], today: Date): string {
  const lines = sources.map((s) => `[${s.alias}] (${day(s.said) ?? "undated"}) ${s.text}`);
  return `## Today\n${day(today)}\n\n## The person's memories, newest first\n${lines.join("\n") || "(none)"}`;
}

export interface ProfileView {
  /** Every profile this viewer may read, most general first, as one text. */
  text: string;
  updatedAt: Date | null;
}

const LEVEL_ORDER: Record<string, number> = { tenant: 0, audience: 1, private: 2 };

/**
 * The profile this viewer sees: every profile row RLS lets them read (tenant,
 * then audience, then their own private one), each cut to the lines whose
 * memories they can still see as current. Null when there is nothing to show.
 */
export async function readProfile(pool: SqlPool, scope: MemoryScope, viewer: Viewer): Promise<ProfileView | null> {
  return withScope(pool, scope, viewer, (tx) => readProfileTx(tx, scope));
}

export async function readProfileTx(tx: Tx, scope: MemoryScope): Promise<ProfileView | null> {
  const { rows } = await tx.query<{ id: string; visibility: string; profile: unknown; last_refreshed_at: Date | string | null }>(
    `SELECT id, visibility, reflect_response->'profile' AS profile, last_refreshed_at FROM memory.memory_mental_models
      WHERE tenant_id = $1 AND bank_id = $2 AND (id = 'profile' OR id LIKE 'profile-%')`,
    [scope.tenantId, scope.bankId],
  );
  const profiles = rows
    .filter((r) => isProfileId(r.id))
    .sort((a, b) => (LEVEL_ORDER[a.visibility] ?? 3) - (LEVEL_ORDER[b.visibility] ?? 3) || a.id.localeCompare(b.id))
    .map((r) => ({ profile: storedProfile(r.profile), at: r.last_refreshed_at ? new Date(r.last_refreshed_at) : null }))
    .filter((p): p is { profile: Profile; at: Date | null } => p.profile !== null);
  if (!profiles.length) return null;
  const cited = [...new Set(profiles.flatMap((p) => [...p.profile.lasting, ...p.profile.current].flatMap((l) => l.cites)))].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  // Read as the viewer: a superseded, retracted or hidden memory is simply not there.
  const live = cited.length
    ? new Set((await tx.query<{ id: string }>(`SELECT id FROM memory.memory_units WHERE tenant_id = $1 AND bank_id = $2 AND id = ANY ($3::uuid[])`, [scope.tenantId, scope.bankId, cited])).rows.map((r) => r.id))
    : new Set<string>();
  const texts = profiles.map((p) => renderProfile(keepLive(p.profile, live))).filter((t) => t.trim());
  if (!texts.length) return null;
  const updatedAt = profiles.reduce<Date | null>((a, p) => (p.at && (!a || p.at > a) ? p.at : a), null);
  return { text: texts.join("\n").trim(), updatedAt };
}
