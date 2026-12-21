import type { InlineSkill } from "@mastra/core/skills";
import type { SkillSearchResult, WorkspaceSkills } from "@mastra/core/workspace";

/**
 * The engine's on-demand skills as a Mastra `WorkspaceSkills`, so Mastra's own
 * `skill`, `skill_search` and `skill_read` tools can serve them to a
 * tool-using agent (on-demand skills are loaded through Mastra).
 *
 * Read-only and in memory: the skills are compiled into the package
 * (`skills:build`), so there is no filesystem to scan, nothing to refresh,
 * and no scripts or assets. Search is a small keyword ranker over each
 * skill's name, description and body — a handful of skills needs no index.
 */
export function inlineWorkspaceSkills(skills: readonly InlineSkill[]): WorkspaceSkills {
  const byName = new Map(skills.map((s) => [s.name, s]));
  const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return {
    list: async () => skills.map(({ name, path, description, metadata }) => ({ name, path, description, ...(metadata ? { metadata } : {}) })),
    get: async (name) => byName.get(name) ?? null,
    has: async (name) => byName.has(name),
    refresh: async () => undefined,
    maybeRefresh: async () => undefined,
    search: async (query, options) => {
      const q = new Set(words(query));
      const pool = options?.skillNames?.length ? skills.filter((s) => options.skillNames!.includes(s.name)) : skills;
      const scored: SkillSearchResult[] = pool.map((s) => {
        const head = words(`${s.name} ${s.description}`);
        const body = words(s.instructions);
        // Name and description weigh three times the body: they say what the skill is FOR.
        const score = head.filter((w) => q.has(w)).length * 3 + body.filter((w) => q.has(w)).length;
        return { skillName: s.name, skillPath: s.path, source: "SKILL.md", content: s.description, score };
      });
      return scored.filter((r) => r.score > 0).sort((a, b) => b.score - a.score).slice(0, options?.topK ?? 5);
    },
    getReference: async (name, ref) => byName.get(name)?.__referenceContents[ref] ?? null,
    getScript: async () => null,
    getAsset: async () => null,
    listReferences: async (name) => Object.keys(byName.get(name)?.__referenceContents ?? {}),
    listScripts: async () => [],
    listAssets: async () => [],
  };
}
