import { createSkill, type InlineSkill } from "@mastra/core/skills";
import { formatSkillActivation } from "@mastra/core/workspace";
import type { SkillSource } from "./source";

/**
 * Which skills a memory agent gets for one call.
 *
 * The point of the whole arrangement: improving how memory works means
 * editing or adding a SKILL.md, never re-tuning an agent's system prompt.
 *
 * - **Pre-activated** skills are injected for every call of a single-shot
 *   structured job (extraction, consolidation, …). Such a call has no tool
 *   loop, so the model never gets the chance to skip a skill it needs — and no
 *   round trip is spent fetching one.
 * - **Conditional** skills are pre-activated only when the call needs them
 *   (the bank has a label taxonomy, the scope is near its cap, …). Turning a
 *   feature on for a bank changes which skills load, not any prompt.
 * - **On-demand** skills are listed for multi-step agents (the reflector),
 *   which load one through Mastra's `skill` tool when the question calls for it.
 *
 * Hosts extend the catalog without forking: `extra` adds skills to a job
 * (domain-specific extraction guidance lives in the host, not here),
 * `overrides` replaces a package skill by name. Tenants never author skills:
 * a skill is instructions the agent obeys, so a tenant-written one would be
 * prompt injection with a nicer name. Missions, directives and taxonomies are
 * tenant DATA that a skill tells the agent how to apply.
 */

export const MEMORY_JOBS = ["extractor", "corrector", "consolidator", "deduper", "reflector", "page-editor", "profiler", "mission-merger"] as const;
export type MemoryJob = (typeof MEMORY_JOBS)[number];

/** Facts about one call that conditional skills key on. */
export type SkillContext = Readonly<Record<string, boolean | string | number | undefined>>;

export interface SkillRule {
  job: MemoryJob;
  skill: string;
  mode: "required" | "conditional" | "on-demand";
  /** For `conditional`: load when this returns true. */
  when?: (ctx: SkillContext) => boolean;
}

export interface SkillHostOptions {
  /** Additional skills per job, always pre-activated after the package's own. */
  extra?: Partial<Record<MemoryJob, readonly SkillSource[]>>;
  /** Replace a package skill by name. */
  overrides?: Readonly<Record<string, SkillSource>>;
}

export interface ResolvedSkills {
  /** Injected into the run up front, in this order. */
  preactivated: InlineSkill[];
  /** Offered through Mastra's skill tools (multi-step agents only). */
  onDemand: InlineSkill[];
  /** Skill name → version for every skill that could have shaped the output. Stored as `produced_by`. */
  producedBy: Record<string, string>;
}

/** Characters allowed in a memory agent's own instructions. Know-how goes in skills. */
export const INSTRUCTIONS_BUDGET = 600;

export function toMastraSkill(src: SkillSource): InlineSkill {
  return createSkill({
    name: src.name,
    description: src.description,
    instructions: src.instructions,
    metadata: { version: src.version },
    references: src.references,
    "user-invocable": false,
  });
}

/** The exact text Mastra's own `skill` tool would return — so a pre-activated skill reads identically. */
export function activationText(skill: InlineSkill): string {
  return formatSkillActivation(skill);
}

export class SkillRegistry {
  private readonly sources = new Map<string, SkillSource>();
  private readonly mastra = new Map<string, InlineSkill>();

  constructor(
    catalog: readonly SkillSource[],
    private readonly rules: readonly SkillRule[],
    private readonly host: SkillHostOptions = {},
    private readonly log: (msg: string) => void = () => undefined,
  ) {
    for (const s of catalog) {
      if (this.sources.has(s.name)) throw new Error(`duplicate skill "${s.name}" in the catalog`);
      this.sources.set(s.name, s);
    }
    for (const [name, replacement] of Object.entries(host.overrides ?? {})) {
      if (!this.sources.has(name)) throw new Error(`override for unknown skill "${name}"`);
      if (replacement.name !== name) throw new Error(`override for "${name}" must keep the name`);
      // Logged, so a quietly replaced skill is visible at startup.
      this.log(`memory skill "${name}" overridden by the host (version ${replacement.version})`);
      this.sources.set(name, replacement);
    }
    for (const r of rules) {
      if (!this.sources.has(r.skill)) throw new Error(`rule for ${r.job} names unknown skill "${r.skill}"`);
      if (r.mode === "conditional" && !r.when) throw new Error(`conditional rule for "${r.skill}" needs a when()`);
    }
  }

  private skill(name: string): InlineSkill {
    let s = this.mastra.get(name);
    if (!s) {
      s = toMastraSkill(this.sources.get(name)!);
      this.mastra.set(name, s);
    }
    return s;
  }

  resolve(job: MemoryJob, ctx: SkillContext = {}): ResolvedSkills {
    const pre: string[] = [];
    const onDemand: string[] = [];
    for (const r of this.rules) {
      if (r.job !== job) continue;
      if (r.mode === "required" || (r.mode === "conditional" && r.when!(ctx))) pre.push(r.skill);
      else if (r.mode === "on-demand") onDemand.push(r.skill);
    }
    const extra = this.host.extra?.[job] ?? [];
    const producedBy: Record<string, string> = {};
    for (const n of [...pre, ...onDemand]) producedBy[n] = this.sources.get(n)!.version;
    for (const e of extra) producedBy[e.name] = e.version;
    return {
      preactivated: [...pre.map((n) => this.skill(n)), ...extra.map(toMastraSkill)],
      onDemand: onDemand.map((n) => this.skill(n)),
      producedBy,
    };
  }
}

/** Enforced on every memory agent: identity, output contract and invariants only. */
export function memoryAgentInstructions(text: string): string {
  const t = text.trim();
  if (t.length > INSTRUCTIONS_BUDGET) {
    throw new Error(
      `memory agent instructions are ${t.length} characters (budget ${INSTRUCTIONS_BUDGET}). ` +
        `Move the procedure into a skill — the system prompt holds identity only.`,
    );
  }
  return t;
}
