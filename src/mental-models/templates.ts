import type { ConfigOverrides } from "../config";
import { parseOverrides } from "../config";
import type { SqlPool } from "../db";
import { withScope } from "../db";
import { ensureBank, getBank, updateBank } from "../banks";
import { invalidInput } from "../errors";
import { createDirective, listDirectives, updateDirective } from "../reflect/directives";
import { SYSTEM, type MemoryScope } from "../scope";
import { createMentalModel, listMentalModels, updateMentalModel } from "./store";
import { DEFAULT_TRIGGER, mergeTrigger, type TriggerPatch } from "./trigger";

/**
 * Bank templates (spec/mental-models.md §10): one manifest seeds or updates a
 * bank — its config overrides, its standing mental models, its directives.
 * A host might keep one per tenant kind. Applying is idempotent: what already
 * matches is skipped, what changed is updated, what is missing is created.
 *
 * A template is platform configuration, applied as the system: it carries no
 * credentials, and every model and directive it creates is tenant-visible.
 */

const MANIFEST_VERSION = 1;

export interface Manifest {
  version: string;
  bank?: ConfigOverrides;
  mental_models?: { id: string; name: string; source_query: string; tags?: string[]; max_tokens?: number; trigger?: TriggerPatch }[];
  directives?: { name: string; content: string; priority?: number; is_active?: boolean; tags?: string[] }[];
}

export interface ApplyResult {
  dryRun: boolean;
  configApplied: boolean;
  createdModels: string[];
  updatedModels: string[];
  createdDirectives: string[];
  updatedDirectives: string[];
  /** Model ids whose refresh the caller should now queue (created or changed). */
  refresh: string[];
}

const ID = /^[a-z0-9][a-z0-9-]*$/;

/** Every problem at once, so a template author fixes them in one pass. */
export function validateManifest(raw: unknown): { manifest: Manifest } | { errors: string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { errors: ["a manifest must be an object"] };
  const m = raw as Record<string, unknown>;
  const v = Number(m["version"]);
  if (typeof m["version"] !== "string" || !/^\d+$/.test(m["version"]) || v < 1 || v > MANIFEST_VERSION) errors.push(`version must be a numeric string from 1 to ${MANIFEST_VERSION}`);
  for (const k of Object.keys(m)) if (!["version", "bank", "mental_models", "directives"].includes(k)) errors.push(`unknown key "${k}"`);
  if (m["bank"] !== undefined) {
    try {
      parseOverrides(m["bank"], "manifest bank");
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }
  }
  const models = m["mental_models"] ?? [];
  if (!Array.isArray(models)) errors.push("mental_models must be a list");
  else {
    const ids = new Set<string>();
    models.forEach((x, i) => {
      const o = (x ?? {}) as Record<string, unknown>;
      if (typeof o["id"] !== "string" || !ID.test(o["id"])) errors.push(`mental_models[${i}].id must be lowercase letters, digits and hyphens`);
      else if (ids.has(o["id"])) errors.push(`mental_models[${i}].id "${o["id"]}" is duplicated`);
      else ids.add(o["id"]);
      if (typeof o["name"] !== "string" || !o["name"].trim()) errors.push(`mental_models[${i}].name is required`);
      if (typeof o["source_query"] !== "string" || !o["source_query"].trim()) errors.push(`mental_models[${i}].source_query is required`);
      if (o["max_tokens"] !== undefined && (!Number.isInteger(o["max_tokens"]) || (o["max_tokens"] as number) < 256 || (o["max_tokens"] as number) > 8192)) {
        errors.push(`mental_models[${i}].max_tokens must be 256-8192`);
      }
      if (o["trigger"] !== undefined) {
        try {
          mergeTrigger({}, o["trigger"] as TriggerPatch);
        } catch (err) {
          errors.push(`mental_models[${i}].${err instanceof Error ? err.message : String(err)}`);
        }
      }
    });
  }
  const directives = m["directives"] ?? [];
  if (!Array.isArray(directives)) errors.push("directives must be a list");
  else {
    const names = new Set<string>();
    directives.forEach((x, i) => {
      const o = (x ?? {}) as Record<string, unknown>;
      if (typeof o["name"] !== "string" || !o["name"].trim()) errors.push(`directives[${i}].name is required`);
      else if (names.has(o["name"].trim())) errors.push(`directives[${i}].name "${o["name"]}" is duplicated`);
      else names.add(o["name"].trim());
      if (typeof o["content"] !== "string" || !o["content"].trim()) errors.push(`directives[${i}].content is required`);
    });
  }
  return errors.length ? { errors } : { manifest: m as unknown as Manifest };
}

const sameTags = (manifest: readonly string[] | undefined, stored: readonly string[]) =>
  // An empty manifest tag list means "leave tags alone" — never a difference.
  !manifest || manifest.length === 0 || [...manifest].sort().join("\u0000") === [...stored].sort().join("\u0000");

export async function applyManifest(
  pool: SqlPool,
  scope: MemoryScope,
  embed: (texts: string[]) => Promise<number[][]>,
  raw: unknown,
  opts: { dryRun?: boolean } = {},
): Promise<ApplyResult> {
  const v = validateManifest(raw);
  if ("errors" in v) throw invalidInput(`manifest: ${v.errors.join("; ")}`);
  const m = v.manifest;
  const dry = opts.dryRun === true;
  const out: ApplyResult = { dryRun: dry, configApplied: false, createdModels: [], updatedModels: [], createdDirectives: [], updatedDirectives: [], refresh: [] };

  const bankConfig = Object.fromEntries(Object.entries(m.bank ?? {}).filter(([, x]) => x !== null && x !== undefined));
  out.configApplied = Object.keys(bankConfig).length > 0;
  if (!dry) {
    // A missing bank is created as part of applying its template.
    await withScope(pool, scope, SYSTEM, async (tx) => {
      await ensureBank(tx, scope);
      if (out.configApplied) await updateBank(tx, scope, { config: bankConfig as ConfigOverrides });
    });
  }

  const models = new Map((await listMentalModels(pool, scope, SYSTEM)).map((x) => [x.id, x]));
  for (const mm of m.mental_models ?? []) {
    const existing = models.get(mm.id);
    const trigger = mergeTrigger({}, mm.trigger ?? {});
    if (!existing) {
      out.createdModels.push(mm.id);
      out.refresh.push(mm.id);
      if (!dry) await createMentalModel(pool, scope, SYSTEM, embed, { id: mm.id, name: mm.name, sourceQuery: mm.source_query, tags: mm.tags, maxTokens: mm.max_tokens, trigger: mm.trigger });
      continue;
    }
    const unchanged =
      existing.name === mm.name.trim() &&
      existing.sourceQuery === mm.source_query.trim() &&
      existing.maxTokens === (mm.max_tokens ?? existing.maxTokens) &&
      JSON.stringify(existing.trigger) === JSON.stringify(mm.trigger ? trigger : DEFAULT_TRIGGER) &&
      sameTags(mm.tags, existing.tags);
    if (unchanged) continue;
    out.updatedModels.push(mm.id);
    out.refresh.push(mm.id);
    if (!dry) {
      await updateMentalModel(pool, scope, SYSTEM, embed, mm.id, {
        name: mm.name,
        sourceQuery: mm.source_query,
        ...(mm.max_tokens ? { maxTokens: mm.max_tokens } : {}),
        ...(mm.tags && mm.tags.length ? { tags: mm.tags } : {}),
        trigger: mm.trigger ? { ...DEFAULT_TRIGGER, ...mm.trigger } : DEFAULT_TRIGGER,
      });
    }
  }

  const directives = new Map((await listDirectives(pool, scope, SYSTEM)).map((d) => [d.name, d]));
  for (const d of m.directives ?? []) {
    const name = d.name.trim();
    const existing = directives.get(name);
    if (!existing) {
      out.createdDirectives.push(name);
      if (!dry) await createDirective(pool, scope, SYSTEM, { name, content: d.content, priority: d.priority, isActive: d.is_active, tags: d.tags });
      continue;
    }
    const unchanged = existing.content === d.content.trim() && existing.priority === (d.priority ?? 0) && existing.isActive === (d.is_active ?? true) && sameTags(d.tags, existing.tags);
    if (unchanged) continue;
    out.updatedDirectives.push(name);
    if (!dry) await updateDirective(pool, scope, SYSTEM, existing.id, { content: d.content, priority: d.priority ?? 0, isActive: d.is_active ?? true, ...(d.tags && d.tags.length ? { tags: d.tags } : {}) });
  }
  return out;
}

/** The bank as a manifest: its own overrides, its mental models and its directives. */
export async function exportManifest(pool: SqlPool, scope: MemoryScope): Promise<Manifest> {
  const bank = await withScope(pool, scope, SYSTEM, (tx) => getBank(tx, scope));
  const models = await listMentalModels(pool, scope, SYSTEM);
  const directives = await listDirectives(pool, scope, SYSTEM);
  return {
    version: String(MANIFEST_VERSION),
    ...(bank && Object.keys(bank.config).length ? { bank: bank.config } : {}),
    mental_models: models.map((x) => ({ id: x.id, name: x.name, source_query: x.sourceQuery, tags: x.tags, max_tokens: x.maxTokens, trigger: x.trigger })),
    directives: directives.map((d) => ({ name: d.name, content: d.content, priority: d.priority, is_active: d.isActive, tags: d.tags })),
  };
}
