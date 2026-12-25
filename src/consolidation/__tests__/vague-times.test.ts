import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A vague time stays vague in an observation. "A week-long break in mid-January" is stored with a
 * window around mid-January (Jan 10 to Jan 24) so searches by date find it, and the consolidating
 * model is shown that window beside each fact. It wrote "(Jan 10 to Jan 24)" into the observation,
 * and an answer then counted a 15-day break: a held-out miss ("17 days", a week plus ten). The
 * shown times place a fact in time; only dates the facts' own words give go into the text.
 */
const skill = readFileSync(join(__dirname, "..", "..", "..", "skills", "observation-consolidation", "SKILL.md"), "utf8");

describe("the consolidation skill", () => {
  it("says the times shown beside a fact place it, and are not dates anyone said", () => {
    expect(skill).toMatch(/The times beside a fact place it in time[^.]*\. They are not words anyone said/);
  });

  it("resolves a placeholder only from a fact's words, never from the times shown", () => {
    const rule = skill.slice(skill.indexOf("**Resolve placeholders.**"), skill.indexOf("**Never compute.**"));
    expect(rule).toMatch(/fact's (own )?words/i);
    expect(rule).toMatch(/never[\s\S]*times/i);
  });

  it("never writes a vague time as exact dates", () => {
    expect(skill).toMatch(/mid-January[\s\S]*never[\s\S]*Jan(uary)? 10/i);
  });
});
