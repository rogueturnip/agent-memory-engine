import { createHash } from "node:crypto";

/**
 * The structured document behind every mental model (spec/mental-models.md §5).
 *
 * A document is sections of verbatim markdown BLOCKS — one paragraph, list,
 * table or code fence each — addressed by stable ids. A model never rewrites a
 * page; it emits small operations against those ids, and code applies them.
 * That is what makes "prose drift on unchanged content" structurally
 * impossible: a block no operation names is copied byte for byte.
 */

const DOCUMENT_VERSION = 2;

interface Block {
  id: string;
  text: string;
}
interface Section {
  id: string;
  heading: string;
  level: number;
  blocks: Block[];
}
export interface MentalModelDocument {
  version: 2;
  sections: Section[];
}

// ── ids ──────────────────────────────────────────────────────────────────

export function slug(heading: string): string {
  const s = heading.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return s || "section";
}

/** A free id: `base`, else `base-2`, `base-3`, … */
function unique(base: string, taken: Set<string>): string {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

/** Strip leading and trailing BLANK LINES only — trailing spaces are a hard break, leading spaces are code. */
function normalizeBlock(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && lines[0]!.trim() === "") lines.shift();
  while (lines.length && lines[lines.length - 1]!.trim() === "") lines.pop();
  return lines.join("\n");
}

function blockIdFor(text: string, taken: Set<string>): string {
  const h = createHash("sha1").update(normalizeBlock(text)).digest("hex").slice(0, 8);
  return unique(`b${h}`, taken);
}

function allBlockIds(doc: MentalModelDocument): Set<string> {
  return new Set(doc.sections.flatMap((s) => s.blocks.map((b) => b.id)));
}

// ── §5.2 render ──────────────────────────────────────────────────────────

export function render(doc: MentalModelDocument): string {
  const parts = doc.sections
    .map((s) => {
      const blocks = s.blocks.map((b) => normalizeBlock(b.text)).filter((t) => t.trim() !== "");
      const head = s.heading.trim() ? [`${"#".repeat(Math.min(Math.max(s.level, 1), 6))} ${s.heading.trim()}`] : [];
      return [...head, ...blocks].join("\n\n");
    })
    .filter((p) => p !== "");
  return parts.length ? `${parts.join("\n\n")}\n` : "";
}

// ── §5.3 split (the only parser) ─────────────────────────────────────────

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(\S.*?)\s*#*\s*$/;

export function split(markdown: string): MentalModelDocument {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const sectionIds = new Set<string>();
  const blockIds = new Set<string>();
  const sections: Section[] = [];
  let current: { heading: string; level: number; blocks: string[] } | null = null;
  let buf: string[] = [];
  let fence: string | null = null;

  const flushBlock = () => {
    const t = normalizeBlock(buf.join("\n"));
    buf = [];
    if (t.trim() === "") return;
    current ??= { heading: "", level: 2, blocks: [] };
    current.blocks.push(t);
  };
  const flushSection = () => {
    flushBlock();
    if (!current) return;
    const id = unique(current.heading ? slug(current.heading) : "preamble", sectionIds);
    sections.push({ id, heading: current.heading, level: current.level, blocks: current.blocks.map((text) => ({ id: blockIdFor(text, blockIds), text })) });
    current = null;
  };

  for (const line of lines) {
    if (fence) {
      buf.push(line);
      if (line.trim().startsWith(fence)) fence = null;
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      fence = f[1]!;
      buf.push(line);
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      flushSection();
      current = { heading: h[2]!.trim(), level: h[1]!.length, blocks: [] };
      continue;
    }
    if (line.trim() === "") {
      flushBlock();
      continue;
    }
    buf.push(line);
  }
  flushSection();
  return { version: DOCUMENT_VERSION, sections };
}

/** §5.4: the stored structure if it is a valid v2 document, else the split of the stored markdown. */
export function loadDocument(structured: unknown, content: string | null): MentalModelDocument | null {
  const v = validateDocument(structured);
  if (v) return v;
  try {
    return split(content ?? "");
  } catch {
    return null;
  }
}

export function validateDocument(raw: unknown): MentalModelDocument | null {
  if (!raw || typeof raw !== "object") return null;
  const d = raw as Record<string, unknown>;
  if (d["version"] !== DOCUMENT_VERSION || !Array.isArray(d["sections"]) || Object.keys(d).some((k) => k !== "version" && k !== "sections")) return null;
  const sections: Section[] = [];
  for (const s of d["sections"] as unknown[]) {
    if (!s || typeof s !== "object") return null;
    const o = s as Record<string, unknown>;
    if (Object.keys(o).some((k) => !["id", "heading", "level", "blocks"].includes(k))) return null;
    if (typeof o["id"] !== "string" || typeof o["heading"] !== "string" || !Number.isInteger(o["level"]) || !Array.isArray(o["blocks"])) return null;
    const blocks: Block[] = [];
    for (const b of o["blocks"] as unknown[]) {
      const bo = b as Record<string, unknown> | null;
      if (!bo || typeof bo !== "object" || typeof bo["id"] !== "string" || typeof bo["text"] !== "string" || Object.keys(bo).some((k) => k !== "id" && k !== "text")) return null;
      blocks.push({ id: bo["id"], text: bo["text"] });
    }
    sections.push({ id: o["id"], heading: o["heading"], level: o["level"] as number, blocks });
  }
  return { version: DOCUMENT_VERSION, sections };
}

// ── §5.5 the document the reflect agent emits ────────────────────────────

/** Normalise without guessing; refuse type violations, reporting EVERY error at once. */
export function fromEmitted(raw: unknown): MentalModelDocument | { errors: string[] } {
  let v = raw;
  if (v && typeof v === "object" && !Array.isArray(v) && !("sections" in v) && ("heading" in v || "blocks" in v)) v = { sections: [v] };
  if (!v || typeof v !== "object" || !Array.isArray((v as { sections?: unknown }).sections)) return { errors: ["`sections` must be an array"] };
  const errors: string[] = [];
  const sectionIds = new Set<string>();
  const blockIds = new Set<string>();
  const sections: Section[] = [];
  ((v as { sections: unknown[] }).sections).forEach((s, i) => {
    if (!s || typeof s !== "object" || Array.isArray(s)) return void errors.push(`sections[${i}] must be an object`);
    const o = s as Record<string, unknown>;
    const heading = typeof o["heading"] === "string" ? o["heading"].trim().replace(/^#+\s*/, "") : "";
    if (o["heading"] !== undefined && typeof o["heading"] !== "string") errors.push(`sections[${i}].heading must be a string`);
    const lv = Number(o["level"]);
    const level = Number.isFinite(lv) ? Math.min(Math.max(Math.round(lv), 1), 6) : 2;
    const raws = o["blocks"] === undefined ? [] : o["blocks"];
    if (!Array.isArray(raws)) return void errors.push(`sections[${i}].blocks must be an array of strings`);
    const texts: string[] = [];
    raws.forEach((b, j) => {
      if (typeof b !== "string") return void errors.push(`sections[${i}].blocks[${j}] must be a string`);
      // One string holding several blank-line-separated fragments is several blocks.
      for (const sec of split(b).sections) for (const blk of sec.blocks) texts.push(blk.text);
    });
    if (!heading && texts.length === 0) return;
    sections.push({ id: unique(heading ? slug(heading) : "preamble", sectionIds), heading, level, blocks: texts.map((text) => ({ id: blockIdFor(text, blockIds), text })) });
  });
  return errors.length ? { errors } : { version: DOCUMENT_VERSION, sections };
}

// ── §5.6 operations ──────────────────────────────────────────────────────

export type Operation =
  | { op: "append_block"; section_id: string; text: string }
  | { op: "insert_block"; section_id: string; after_block_id: string | null; text: string }
  | { op: "replace_block"; section_id: string; block_id: string; text: string }
  | { op: "remove_block"; section_id: string; block_id: string }
  | { op: "add_section"; heading: string; level?: number; blocks?: string[]; after_section_id?: string; new_id?: string }
  | { op: "remove_section"; section_id: string }
  | { op: "replace_section_blocks"; section_id: string; blocks: string[] }
  | { op: "rename_section"; section_id: string; new_heading: string };

const KEYS: Record<Operation["op"], { required: string[]; optional: string[] }> = {
  append_block: { required: ["section_id", "text"], optional: [] },
  insert_block: { required: ["section_id", "after_block_id", "text"], optional: [] },
  replace_block: { required: ["section_id", "block_id", "text"], optional: [] },
  remove_block: { required: ["section_id", "block_id"], optional: [] },
  add_section: { required: ["heading"], optional: ["level", "blocks", "after_section_id", "new_id"] },
  remove_section: { required: ["section_id"], optional: [] },
  replace_section_blocks: { required: ["section_id", "blocks"], optional: [] },
  rename_section: { required: ["section_id", "new_heading"], optional: [] },
};

/** The retraction pass may only remove or rewrite (our hardening, §6.2). */
export const RETRACTION_OPS: ReadonlySet<Operation["op"]> = new Set(["remove_block", "remove_section", "replace_block", "replace_section_blocks"]);

export interface ShapeError {
  index: number;
  error: string;
  op: string;
}

function firstBalancedObject(s: string): string | null {
  const start = s.search(/[[{]/);
  if (start < 0) return null;
  const open = s[start]!;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inStr = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return s.slice(start, i + 1);
  }
  return null;
}

/**
 * Layer 1 (§5.6): the whole reply must be valid — one bad op refuses the
 * reply, because an op the model got wrong is evidence about the others.
 */
export function parseOperations(raw: unknown, allowed?: ReadonlySet<Operation["op"]>): { ops: Operation[] } | { errors: ShapeError[] } {
  let v = raw;
  if (typeof v === "string") {
    const t = v.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1");
    try {
      v = JSON.parse(t);
    } catch {
      const obj = firstBalancedObject(t);
      if (!obj) return { errors: [{ index: -1, error: "the reply is not JSON", op: t.slice(0, 600) }] };
      try {
        v = JSON.parse(obj);
      } catch {
        return { errors: [{ index: -1, error: "the reply is not JSON", op: t.slice(0, 600) }] };
      }
    }
  }
  const list = Array.isArray(v) ? v : v && typeof v === "object" && Array.isArray((v as { operations?: unknown }).operations) ? (v as { operations: unknown[] }).operations : null;
  if (!list) return { errors: [{ index: -1, error: "expected {\"operations\": [...]}", op: JSON.stringify(v).slice(0, 600) }] };
  const errors: ShapeError[] = [];
  const ops: Operation[] = [];
  list.forEach((item, index) => {
    const shown = JSON.stringify(item).slice(0, 600);
    if (!item || typeof item !== "object" || Array.isArray(item)) return void errors.push({ index, error: "an operation must be an object", op: shown });
    const o = { ...(item as Record<string, unknown>) };
    const kind = o["op"] as Operation["op"];
    const spec = KEYS[kind];
    if (!spec) return void errors.push({ index, error: `unknown op "${String(o["op"])}"`, op: shown });
    if (allowed && !allowed.has(kind)) return void errors.push({ index, error: `"${kind}" is not allowed in this pass`, op: shown });
    const keys = Object.keys(o).filter((k) => k !== "op");
    const extra = keys.filter((k) => !spec.required.includes(k) && !spec.optional.includes(k));
    if (extra.length) return void errors.push({ index, error: `unknown key(s): ${extra.join(", ")}`, op: shown });
    const missing = spec.required.filter((k) => !(k in o));
    if (missing.length) return void errors.push({ index, error: `missing key(s): ${missing.join(", ")}`, op: shown });
    for (const k of keys) {
      const val = o[k];
      if (k === "after_block_id") {
        if (val !== null && typeof val !== "string") return void errors.push({ index, error: "after_block_id must be a string or null", op: shown });
      } else if (val === null) {
        return void errors.push({ index, error: `${k} must not be null`, op: shown });
      } else if (k === "blocks") {
        if (!Array.isArray(val)) return void errors.push({ index, error: "blocks must be an array of strings", op: shown });
        // The one predictable spelling absorbed: {id, text} entries are taken as their text (the id is discarded).
        const texts = val.map((b) => (typeof b === "string" ? b : b && typeof b === "object" && typeof (b as { text?: unknown }).text === "string" ? (b as { text: string }).text : null));
        if (texts.some((t) => t === null)) return void errors.push({ index, error: "blocks must be an array of strings", op: shown });
        o[k] = texts;
      } else if (k === "level") {
        if (!Number.isInteger(val) || (val as number) < 1 || (val as number) > 6) return void errors.push({ index, error: "level must be an integer 1-6", op: shown });
      } else if (typeof val !== "string") {
        return void errors.push({ index, error: `${k} must be a string`, op: shown });
      }
    }
    ops.push(o as Operation);
  });
  return errors.length ? { errors } : { ops };
}

export interface OpLog {
  index: number;
  op: Operation["op"];
  applied: boolean;
  reason?: string;
  /** For add_section: the id assigned. For a table-row fold: the table block it joined. */
  sectionId?: string;
  blockId?: string;
}

const isTableRows = (t: string) => t.split("\n").every((l) => l.trim().startsWith("|"));
const isSeparator = (l: string) => /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l);
const isTable = (t: string) => {
  const lines = t.split("\n");
  return lines.length >= 2 && isTableRows(t) && lines.some(isSeparator);
};

/**
 * Layer 2 (§5.6): apply in order on a deep copy. A reference that does not
 * resolve skips THAT op, with the reason; nothing is ever guessed or edited in
 * a section the op did not name.
 */
export function applyOperations(doc: MentalModelDocument, ops: readonly Operation[]): { document: MentalModelDocument; log: OpLog[] } {
  const d: MentalModelDocument = structuredClone(doc);
  // New block ids are reserved for the whole batch, including ones later removed.
  const reserved = allBlockIds(d);
  const sectionIds = new Set(d.sections.map((s) => s.id));
  const addedByName = new Map<string, string>();
  const log: OpLog[] = [];

  const section = (id: string) => d.sections.find((s) => s.id === id);
  const whereIs = (blockId: string) => d.sections.find((s) => s.blocks.some((b) => b.id === blockId));
  const newBlocks = (texts: readonly string[]) => texts.map(normalizeBlock).filter((t) => t.trim() !== "").map((text) => ({ id: blockIdFor(text, reserved), text }));
  const skip = (index: number, op: Operation["op"], reason: string) => log.push({ index, op, applied: false, reason });
  const blockRef = (s: Section, blockId: string): Block | string => {
    const b = s.blocks.find((x) => x.id === blockId);
    if (b) return b;
    const other = whereIs(blockId);
    return other ? `block_id ${blockId} belongs to section ${other.id}, not ${s.id}` : `unknown block_id: ${blockId}`;
  };
  /** Insert `text` at `pos` in `s`; orphan table rows join the table just before the insertion point. */
  const insertText = (s: Section, pos: number, text: string): string => {
    const t = normalizeBlock(text);
    const prev = s.blocks[pos - 1];
    if (prev && isTableRows(t) && !t.split("\n").some(isSeparator) && isTable(prev.text)) {
      prev.text = `${prev.text}\n${t}`;
      return prev.id;
    }
    const b = { id: blockIdFor(t, reserved), text: t };
    s.blocks.splice(pos, 0, b);
    return b.id;
  };

  ops.forEach((op, index) => {
    switch (op.op) {
      case "append_block":
      case "insert_block": {
        const s = section(op.section_id);
        if (!s) return skip(index, op.op, `unknown section_id: ${op.section_id}`);
        if (!op.text.trim()) return skip(index, op.op, "block text is empty");
        let pos = s.blocks.length;
        if (op.op === "insert_block") {
          if (op.after_block_id === null) pos = 0;
          else {
            const ref = blockRef(s, op.after_block_id);
            if (typeof ref === "string") return skip(index, op.op, ref);
            pos = s.blocks.indexOf(ref) + 1;
          }
        }
        return log.push({ index, op: op.op, applied: true, blockId: insertText(s, pos, op.text) });
      }
      case "replace_block": {
        const s = section(op.section_id);
        if (!s) return skip(index, op.op, `unknown section_id: ${op.section_id}`);
        if (!op.text.trim()) return skip(index, op.op, "block text is empty");
        const ref = blockRef(s, op.block_id);
        if (typeof ref === "string") return skip(index, op.op, ref);
        ref.text = normalizeBlock(op.text); // keeps its id and position
        return log.push({ index, op: op.op, applied: true, blockId: ref.id });
      }
      case "remove_block": {
        const s = section(op.section_id);
        if (!s) return skip(index, op.op, `unknown section_id: ${op.section_id}`);
        const ref = blockRef(s, op.block_id);
        if (typeof ref === "string") return skip(index, op.op, ref);
        s.blocks.splice(s.blocks.indexOf(ref), 1);
        return log.push({ index, op: op.op, applied: true, blockId: ref.id });
      }
      case "add_section": {
        let at = d.sections.length;
        if (op.after_section_id !== undefined) {
          const a = op.after_section_id;
          const target =
            section(a) ?? section(addedByName.get(a) ?? "") ?? section(slug(a)) ?? d.sections.find((s) => s.heading.trim().toLowerCase() === a.trim().toLowerCase());
          if (!target) return skip(index, op.op, `unknown after_section_id: ${a}`);
          at = d.sections.indexOf(target) + 1;
        }
        const heading = op.heading.trim().replace(/^#+\s*/, "");
        const id = unique(op.new_id ? slug(op.new_id) : slug(heading), sectionIds);
        addedByName.set(heading, id);
        if (op.new_id) addedByName.set(op.new_id, id);
        d.sections.splice(at, 0, { id, heading, level: op.level ?? 2, blocks: newBlocks(op.blocks ?? []) });
        return log.push({ index, op: op.op, applied: true, sectionId: id });
      }
      case "remove_section": {
        const s = section(op.section_id);
        if (!s) return skip(index, op.op, `unknown section_id: ${op.section_id}`);
        d.sections.splice(d.sections.indexOf(s), 1);
        return log.push({ index, op: op.op, applied: true, sectionId: s.id });
      }
      case "replace_section_blocks": {
        const s = section(op.section_id);
        if (!s) return skip(index, op.op, `unknown section_id: ${op.section_id}`);
        s.blocks = newBlocks(op.blocks);
        return log.push({ index, op: op.op, applied: true, sectionId: s.id });
      }
      case "rename_section": {
        const s = section(op.section_id);
        if (!s) return skip(index, op.op, `unknown section_id: ${op.section_id}`);
        if (!op.new_heading.trim()) return skip(index, op.op, "new_heading is empty");
        s.heading = op.new_heading.trim().replace(/^#+\s*/, "");
        return log.push({ index, op: op.op, applied: true, sectionId: s.id });
      }
    }
  });
  return { document: d, log };
}

/** The document as the edit model sees it: ids and text only. */
export function documentForModel(doc: MentalModelDocument): string {
  return JSON.stringify({ sections: doc.sections.map((s) => ({ id: s.id, heading: s.heading, level: s.level, blocks: s.blocks.map((b) => ({ id: b.id, text: b.text })) })) });
}
