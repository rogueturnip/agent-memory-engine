import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createMemoryEngine, type MemoryEngine } from "../../engine";
import type { MemoryScope, Viewer } from "../../scope";
import { createTestDatabase, TEST_DIMENSIONS, type TestDatabase } from "../../testing";
import { hashEmbedder, scriptedAgent } from "../../testing/models";
import { collectSubtree, pageMarkdown, wouldCycle } from "../pages";

let db: TestDatabase;
let engine: MemoryEngine;
const model = scriptedAgent(() => JSON.stringify({ facts: [] }));
let n = 0;
const fresh = (): MemoryScope => ({ tenantId: `org:k${++n}`, bankId: "main" });
const board: Viewer = { userId: "u-board", audiences: ["board"] };
const resident: Viewer = { userId: "u-res", audiences: [] };

beforeAll(async () => {
  db = await createTestDatabase();
  engine = createMemoryEngine({ pool: db.pool, jobs: { enqueue: async () => undefined }, models: { extractor: model.model }, embed: hashEmbedder(TEST_DIMENSIONS) });
}, 60_000);
afterAll(async () => {
  await db.close();
});

describe("the tree (§7.1)", () => {
  it("a page owns a model with the living-document defaults; names are unique per folder, case-insensitive, with no orphan model", async () => {
    const scope = fresh();
    const folder = await engine.pages.createFolder(scope, board, { name: "Amenities" });
    const { node, model: m } = await engine.pages.createPage(scope, board, { name: "Pool", parentId: folder.id, sourceQuery: "Everything about the pool" });
    expect(node).toMatchObject({ kind: "page", parentId: folder.id, mentalModelId: m.id });
    expect(m.maxTokens).toBe(4096);
    expect(m.trigger).toMatchObject({ mode: "delta", fact_types: ["observation"], exclude_mental_models: true, refresh_after_consolidation: true });
    await expect(engine.pages.createPage(scope, board, { name: "POOL", parentId: folder.id, sourceQuery: "dup" })).rejects.toThrow(/already exists/);
    expect(await engine.mentalModels.list(scope, board)).toHaveLength(1);
    // The same name elsewhere is fine; a page cannot be a parent.
    await engine.pages.createPage(scope, board, { name: "Pool", sourceQuery: "root pool" });
    await expect(engine.pages.createFolder(scope, board, { name: "x", parentId: node.id })).rejects.toThrow(/must be a folder/);
  });

  it("refuses to move a folder inside itself; moving and renaming a page keeps its model", async () => {
    const scope = fresh();
    const a = await engine.pages.createFolder(scope, board, { name: "A" });
    const b = await engine.pages.createFolder(scope, board, { name: "B", parentId: a.id });
    await expect(engine.pages.update(scope, board, a.id, { parentId: b.id })).rejects.toThrow(/inside itself/);
    const { node, model: m } = await engine.pages.createPage(scope, board, { name: "Gym", sourceQuery: "gym" });
    const moved = await engine.pages.update(scope, board, node.id, { parentId: b.id, name: "Fitness" });
    expect(moved).toMatchObject({ parentId: b.id, name: "Fitness", mentalModelId: m.id });
    expect((await engine.mentalModels.get(scope, board, m.id))!.name).toBe("Fitness");
  });

  it("delete takes the whole subtree with its pages' models — and refuses whole when it holds something the caller cannot see", async () => {
    const scope = fresh();
    const f = await engine.pages.createFolder(scope, board, { name: "Ops" });
    await engine.pages.createPage(scope, board, { name: "Board notes", parentId: f.id, sourceQuery: "x", visibility: { level: "audience", audience: "board" } });
    await engine.pages.createPage(scope, board, { name: "Public", parentId: f.id, sourceQuery: "y" });
    await expect(engine.pages.delete(scope, resident, f.id)).rejects.toThrow(/cannot see/);
    expect((await engine.pages.delete(scope, board, f.id)).deleted).toBe(3);
    expect(await engine.mentalModels.list(scope, board)).toEqual([]);
  });

  it("the tree shows each viewer only the pages they may see", async () => {
    const scope = fresh();
    await engine.pages.createPage(scope, board, { name: "Shared", sourceQuery: "a" });
    await engine.pages.createPage(scope, board, { name: "Board only", sourceQuery: "b", visibility: { level: "audience", audience: "board" } });
    expect((await engine.pages.tree(scope, resident)).map((x) => x.name)).toEqual(["Shared"]);
    expect((await engine.pages.tree(scope, board)).map((x) => x.name)).toEqual(["Board only", "Shared"]);
  });
});

describe("search (§7.3)", () => {
  it("ranks pages by the fused vector + keyword rank; empty content reads 'No content yet.'", async () => {
    const scope = fresh();
    const { model: pool } = await engine.pages.createPage(scope, board, { name: "Pool rules", sourceQuery: "pool" });
    await engine.mentalModels.update(scope, board, pool.id, { content: "## Rules\n\nNo glass at the pool. Lifeguard on weekends.\n" });
    await engine.pages.createPage(scope, board, { name: "Parking", sourceQuery: "parking" });
    const hits = await engine.pages.search(scope, board, "pool glass rules");
    expect(hits[0]!.name).toBe("Pool rules");
    expect(hits[0]!.score).toBeLessThanOrEqual(1);
    expect(hits.find((h) => h.name === "Parking")?.snippet ?? "No content yet.").toBe("No content yet.");
    expect(await engine.pages.search(scope, board, "   ")).toEqual([]);
  });
});

describe("markdown and export (§7.4)", () => {
  it("frontmatter quotes every scalar (no YAML special forms), hides type: tags, and names the type", () => {
    const md = pageMarkdown({ id: "kn-1", name: 'Yes: "no"\nmaybe', sourceQuery: "q", tags: ["type:policy", "pool"], content: "", lastRefreshedAt: null, createdAt: new Date("2026-01-01T00:00:00Z") });
    expect(md).toContain('title: "Yes: \\"no\\"\\nmaybe"');
    expect(md).toContain('type: "policy"');
    expect(md).toContain('  - "pool"');
    expect(md).not.toContain("type:policy");
    expect(md.endsWith("---\n")).toBe(true); // an empty page exports as frontmatter alone
  });

  it("exports index.md, one file and one history log per page", async () => {
    const scope = fresh();
    const f = await engine.pages.createFolder(scope, board, { name: "Docs" });
    const { node, model: m } = await engine.pages.createPage(scope, board, { name: "Bylaws", parentId: f.id, sourceQuery: "What do the bylaws say?" });
    await engine.mentalModels.update(scope, board, m.id, { content: "First version.\n" });
    await engine.mentalModels.update(scope, board, m.id, { content: "Second version.\n" });
    const files = await engine.pages.export(scope, board);
    expect(files.map((x) => x.path).sort()).toEqual(["index.md", `${node.id}.log.md`, `${node.id}.md`]);
    expect(files.find((x) => x.path === "index.md")!.content).toContain(`- **Docs/**\n  - [Bylaws](./${node.id}.md) — What do the bylaws say?`);
    expect(files.find((x) => x.path === `${node.id}.md`)!.content).toContain("Second version.");
    expect(files.find((x) => x.path === `${node.id}.log.md`)!.content).toContain("First version.");
  });
});

describe("tree helpers", () => {
  it("detect a cycle, and refuse to walk a stored one forever", () => {
    const nodes = [{ id: "a", parentId: null }, { id: "b", parentId: "a" }, { id: "c", parentId: "b" }];
    expect(wouldCycle(nodes, "a", "c")).toBe("cycle");
    expect(wouldCycle(nodes, "c", "a")).toBeNull();
    expect(wouldCycle([{ id: "x", parentId: "y" }, { id: "y", parentId: "x" }], "z", "x")).toBe("corrupt");
    expect(collectSubtree([{ id: "x", parentId: "y" }, { id: "y", parentId: "x" }], "x").map((n) => n.id).sort()).toEqual(["x", "y"]);
  });
});
