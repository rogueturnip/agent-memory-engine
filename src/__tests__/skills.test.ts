import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { collectSkills, GENERATED, renderCatalog } from "../../scripts/build-skills";
import { activationText, INSTRUCTIONS_BUDGET, memoryAgentInstructions, SkillRegistry, type SkillRule } from "../skills/registry";
import { parseSkillMarkdown, type SkillSource } from "../skills/source";

const skill = (name: string, version = "1", body = `Do ${name} carefully.`): SkillSource => ({
  name,
  description: `How to do ${name} in memory work.`,
  version,
  instructions: body,
  references: {},
});

describe("SKILL.md parsing", () => {
  const md = `---
name: fact-extraction
description: "How to pull durable facts out of a conversation turn."
metadata:
  version: 2.1
---

# Steps
1. Read the turn.
`;

  it("reads name, description, version and the body", () => {
    expect(parseSkillMarkdown(md, { "references/x.md": "ref" })).toEqual({
      name: "fact-extraction",
      description: "How to pull durable facts out of a conversation turn.",
      version: "2.1",
      instructions: "# Steps\n1. Read the turn.",
      references: { "references/x.md": "ref" },
    });
  });

  it.each([
    ["an unknown frontmatter key", md.replace("description:", "descripton:")],
    ["an unknown metadata key", md.replace("  version: 2.1", "  verison: 2.1")],
    ["a missing version", md.replace("metadata:\n  version: 2.1\n", "")],
    ["a bad name", md.replace("fact-extraction", "Fact Extraction")],
    ["an empty body", md.replace(/# Steps[\s\S]*/, "")],
    ["no frontmatter", "# just text"],
  ])("rejects %s", (_label, text) => {
    expect(() => parseSkillMarkdown(text)).toThrow();
  });
});

describe("SkillRegistry", () => {
  const catalog = [skill("core"), skill("labels"), skill("thin-evidence"), skill("other-job")];
  const rules: SkillRule[] = [
    { job: "extractor", skill: "core", mode: "required" },
    { job: "extractor", skill: "labels", mode: "conditional", when: (c) => c["hasLabels"] === true },
    { job: "reflector", skill: "thin-evidence", mode: "on-demand" },
    { job: "consolidator", skill: "other-job", mode: "required" },
  ];

  it("pre-activates required skills and only the conditional ones the call needs", () => {
    const reg = new SkillRegistry(catalog, rules);
    expect(reg.resolve("extractor").preactivated.map((s) => s.name)).toEqual(["core"]);
    expect(reg.resolve("extractor", { hasLabels: true }).preactivated.map((s) => s.name)).toEqual(["core", "labels"]);
  });

  it("offers on-demand skills separately and never mixes jobs", () => {
    const r = new SkillRegistry(catalog, rules).resolve("reflector");
    expect(r.preactivated).toEqual([]);
    expect(r.onDemand.map((s) => s.name)).toEqual(["thin-evidence"]);
  });

  it("records every skill version that could shape the output", () => {
    const reg = new SkillRegistry([skill("core", "3"), skill("labels", "2"), skill("thin-evidence"), skill("other-job")], rules, {
      extra: { extractor: [skill("community-facts", "5")] },
    });
    expect(reg.resolve("extractor", { hasLabels: true }).producedBy).toEqual({ core: "3", labels: "2", "community-facts": "5" });
  });

  it("appends host skills after the package's own", () => {
    const reg = new SkillRegistry(catalog, rules, { extra: { extractor: [skill("community-facts")] } });
    expect(reg.resolve("extractor").preactivated.map((s) => s.name)).toEqual(["core", "community-facts"]);
  });

  it("lets the host override a skill by name, and says so", () => {
    const log = vi.fn();
    const reg = new SkillRegistry(catalog, rules, { overrides: { core: skill("core", "9", "Host version.") } }, log);
    const r = reg.resolve("extractor");
    expect(r.producedBy["core"]).toBe("9");
    expect(activationText(r.preactivated[0]!)).toContain("Host version.");
    expect(log).toHaveBeenCalledWith(expect.stringContaining('"core" overridden'));
  });

  it.each([
    ["a rule naming an unknown skill", () => new SkillRegistry(catalog, [{ job: "extractor", skill: "nope", mode: "required" }])],
    ["a conditional rule with no predicate", () => new SkillRegistry(catalog, [{ job: "extractor", skill: "labels", mode: "conditional" }])],
    ["an override of an unknown skill", () => new SkillRegistry(catalog, rules, { overrides: { nope: skill("nope") } })],
    ["a duplicate skill", () => new SkillRegistry([skill("core"), skill("core")], [])],
  ])("refuses %s at construction, not at call time", (_label, build) => {
    expect(build).toThrow();
  });

  it("activation text is the skill's instructions as Mastra presents them", () => {
    const text = activationText(new SkillRegistry(catalog, rules).resolve("extractor").preactivated[0]!);
    expect(text).toContain("Do core carefully.");
  });
});

describe("the system prompt holds identity only", () => {
  it("accepts instructions within the budget", () => {
    expect(memoryAgentInstructions("  You extract facts. Output JSON matching the schema.  ")).toBe(
      "You extract facts. Output JSON matching the schema.",
    );
  });

  it("refuses a prompt that grew past the budget", () => {
    expect(() => memoryAgentInstructions("x".repeat(INSTRUCTIONS_BUDGET + 1))).toThrow(/Move the procedure into a skill/);
  });
});

describe("generated catalog", () => {
  it("is up to date with skills/*/SKILL.md (run skills:build after editing a skill)", () => {
    expect(readFileSync(GENERATED, "utf8")).toBe(renderCatalog(collectSkills()));
  });
});

describe("one-pass answering", () => {
  it("loads the temporal rules with the answering skill, not only on demand", async () => {
    // The one-pass answerer has no skill tool, so an on-demand skill never
    // reached it: "a month that overlaps the period counts" was never read, and
    // LongMemEval 3a704032 left out a plant "from my sister last month".
    const { SKILL_RULES } = await import("../engine");
    const { SKILL_CATALOG } = await import("../skills/catalog.generated");
    const names = new SkillRegistry(SKILL_CATALOG, SKILL_RULES).resolve("reflector", { phase: "answer" }).preactivated.map((s) => s.name);
    expect(names).toEqual(["memory-answering", "temporal-questions"]);
  });
});
