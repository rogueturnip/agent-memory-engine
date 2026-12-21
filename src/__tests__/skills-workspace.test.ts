import { describe, expect, it } from "vitest";
import { SKILL_CATALOG } from "../skills/catalog.generated";
import { toMastraSkill } from "../skills/registry";
import { inlineWorkspaceSkills } from "../skills/workspace";

describe("inlineWorkspaceSkills", () => {
  const ws = inlineWorkspaceSkills(SKILL_CATALOG.filter((s) => ["temporal-questions", "conflicting-memories", "thin-evidence-answers"].includes(s.name)).map(toMastraSkill));

  it("lists, gets and checks skills by name", async () => {
    expect((await ws.list()).map((s) => s.name).sort()).toEqual(["conflicting-memories", "temporal-questions", "thin-evidence-answers"]);
    expect((await ws.get("temporal-questions"))?.instructions).toContain("Anchor on the asking date");
    expect(await ws.has("nope")).toBe(false);
  });

  it("search ranks by what a skill is for", async () => {
    expect((await ws.search("how many days ago"))[0]?.skillName).toBe("temporal-questions");
    expect((await ws.search("two memories disagree"))[0]?.skillName).toBe("conflicting-memories");
    expect(await ws.search("zzzz")).toEqual([]);
  });
});
