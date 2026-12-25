import { describe, expect, it, vi } from "vitest";
import { MemoryError } from "../../errors";
import { buildLocalEmbedder, type LoadModel } from "../local";

/** A stand-in model: each text becomes a unit vector of `size` whose first value records the text's length. */
function fakeModel(size = 768) {
  const calls: string[][] = [];
  const load = vi.fn<LoadModel>(async () => async (texts) => {
    calls.push(texts);
    return texts.map((t) => {
      const v = new Array<number>(size).fill(1);
      v[0] = t.length;
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    });
  });
  return { load, calls };
}

const norm = (v: number[]) => Math.hypot(...v);

describe("localEmbedder", () => {
  it("loads the model once, however many calls run at the same time", async () => {
    const { load } = fakeModel();
    const e = buildLocalEmbedder({}, load);
    await Promise.all([e.embed(["a"]), e.embed(["b"]), e.embedQuery("c"), e.load()]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("loads EmbeddingGemma at full precision by default, the copy that gives the same vectors as Ollama's", async () => {
    const { load } = fakeModel();
    const e = buildLocalEmbedder({}, load);
    await e.load();
    expect(load).toHaveBeenCalledWith({ model: "onnx-community/embeddinggemma-300m-ONNX", dtype: "fp32" });
    expect(e.dimensions).toBe(768);
  });

  it("passes the model, precision and cache folder it was given", async () => {
    const { load } = fakeModel();
    await buildLocalEmbedder({ model: "org/other-ONNX", precision: "q8", cacheDir: "/tmp/models" }, load).load();
    expect(load).toHaveBeenCalledWith({ model: "org/other-ONNX", dtype: "q8", cacheDir: "/tmp/models" });
  });

  it("tries the load again after one fails, so a failed download is not remembered for the life of the process", async () => {
    let fail = true;
    const load = vi.fn<LoadModel>(async () => {
      if (fail) throw new Error("network down");
      return async (texts) => texts.map(() => new Array<number>(128).fill(1));
    });
    const e = buildLocalEmbedder({ dimensions: 128 }, load);
    await expect(e.embed(["a"])).rejects.toThrow("network down");
    fail = false;
    await expect(e.embed(["a"])).resolves.toHaveLength(1);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("embeds in batches of batchSize, keeping the input order", async () => {
    const { load, calls } = fakeModel();
    const e = buildLocalEmbedder({ batchSize: 2 }, load);
    const out = await e.embed(["a", "bb", "ccc", "dddd", "eeeee"]);
    expect(calls).toEqual([["a", "bb"], ["ccc", "dddd"], ["eeeee"]]);
    expect(out).toHaveLength(5);
    // The fake model writes the text's length into the first value; order survives batching.
    const firsts = out.map((v) => v[0]!);
    expect([...firsts].sort((x, y) => x - y)).toEqual(firsts);
  });

  it("returns no vectors and loads nothing for no texts", async () => {
    const { load } = fakeModel();
    expect(await buildLocalEmbedder({}, load).embed([])).toEqual([]);
    expect(load).not.toHaveBeenCalled();
  });

  it("cuts each vector to the chosen Matryoshka size and makes it unit length again", async () => {
    const { load } = fakeModel();
    const e = buildLocalEmbedder({ dimensions: 256 }, load);
    expect(e.dimensions).toBe(256);
    const [v] = await e.embed(["hello"]);
    expect(v).toHaveLength(256);
    expect(norm(v!)).toBeCloseTo(1, 6);
    expect(await e.embedQuery("hello")).toHaveLength(256);
  });

  it("refuses a model whose vectors are shorter than the size asked for", async () => {
    const { load } = fakeModel(384);
    await expect(buildLocalEmbedder({}, load).embed(["a"])).rejects.toThrow(/384.*768/);
  });

  it("sends text as it is by default, which is what the published evaluations measured", async () => {
    const { load, calls } = fakeModel();
    const e = buildLocalEmbedder({}, load);
    await e.embed(["stored fact"]);
    await e.embedQuery("a question");
    expect(calls).toEqual([["stored fact"], ["a question"]]);
  });

  it("with prompts on, marks stored text and queries the way EmbeddingGemma was trained", async () => {
    const { load, calls } = fakeModel();
    const e = buildLocalEmbedder({ prompts: true }, load);
    await e.embed(["stored fact"]);
    await e.embedQuery("a question");
    expect(calls).toEqual([["title: none | text: stored fact"], ["task: search result | query: a question"]]);
  });

  it("refuses options it cannot honour, when it is built", () => {
    const { load } = fakeModel();
    const bad = [{ dimensions: 300 }, { batchSize: 0 }, { batchSize: 1.5 }, { precision: "fp16" }, { model: "" }];
    for (const opts of bad) {
      expect(() => buildLocalEmbedder(opts as never, load)).toThrow(MemoryError);
    }
  });
});
