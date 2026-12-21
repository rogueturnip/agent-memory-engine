/**
 * Reading `skills/<name>/SKILL.md` into a typed source.
 *
 * Skills are authored as files — that is what makes them easy to improve
 * without touching an agent's prompt — but they SHIP as code: a build step
 * compiles them into `catalog.generated.ts`. So nothing reads the filesystem
 * at runtime, and a skill can never be missing from a bundled Lambda.
 *
 * The frontmatter accepted here is deliberately tiny and strict: `name`,
 * `description`, and `metadata.version`. Anything else is an error, so a
 * typo'd key fails the build instead of being silently ignored.
 */
export interface SkillSource {
  name: string;
  description: string;
  version: string;
  /** The SKILL.md body: the procedure the agent follows. */
  instructions: string;
  /** Supporting files under `references/`, keyed by relative path. */
  references: Record<string, string>;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION = /^[0-9]+(\.[0-9]+){0,2}$/;

export function parseSkillMarkdown(markdown: string, references: Record<string, string> = {}): SkillSource {
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(markdown.replace(/\r\n/g, "\n"));
  if (!match) throw new Error("SKILL.md must start with a --- frontmatter block");
  const [, head = "", body = ""] = match;

  const fields: Record<string, string> = {};
  let inMetadata = false;
  for (const raw of head.split("\n")) {
    if (raw.trim() === "") continue;
    const nested = /^ {2}([a-z_]+):\s*(.*)$/.exec(raw);
    const top = /^([a-z_]+):\s*(.*)$/.exec(raw);
    if (nested && inMetadata) {
      const [, key = "", value = ""] = nested;
      if (key !== "version") throw new Error(`unknown metadata key "${key}"`);
      fields["version"] = unquote(value);
    } else if (top) {
      const [, key = "", value = ""] = top;
      inMetadata = key === "metadata" && value === "";
      if (inMetadata) continue;
      if (key !== "name" && key !== "description") throw new Error(`unknown frontmatter key "${key}"`);
      fields[key] = unquote(value);
    } else {
      throw new Error(`cannot parse frontmatter line: ${raw}`);
    }
  }

  const name = fields["name"] ?? "";
  const description = fields["description"] ?? "";
  const version = fields["version"] ?? "";
  if (!NAME.test(name)) throw new Error(`skill name "${name}" must match ${NAME.source}`);
  if (description.length < 10 || description.length > 1024) throw new Error(`skill ${name}: description must be 10-1024 characters`);
  if (!VERSION.test(version)) throw new Error(`skill ${name}: metadata.version must look like 1, 1.2 or 1.2.3`);
  const instructions = body.trim();
  if (instructions.length === 0) throw new Error(`skill ${name}: the body (instructions) is empty`);
  return { name, description, version, instructions, references };
}

function unquote(v: string): string {
  const t = v.trim();
  return (t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")) ? t.slice(1, -1) : t;
}
