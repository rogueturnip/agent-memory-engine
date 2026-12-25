import { describe, expect, it } from "vitest";
import { localEmbedder } from "../local";

/**
 * The real model, through transformers.js. It downloads EmbeddingGemma (about 1.2 GB at full
 * precision) on the first run, so it runs only when asked: MEMORY_TEST_LOCAL_EMBEDDER=1.
 */
const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);

describe.runIf(process.env.MEMORY_TEST_LOCAL_EMBEDDER === "1")("localEmbedder with the real model", () => {
  const embedder = localEmbedder();

  it("embeds stored text and queries as unit vectors, nearer for related text", async () => {
    const [job, trip] = await embedder.embed(["I started working night shifts at the hospital in March.", "My sister's wedding is in Lisbon next June."]);
    const question = await embedder.embedQuery("What job does the person have?");
    for (const v of [job!, trip!, question]) {
      expect(v).toHaveLength(768);
      expect(Math.hypot(...v)).toBeCloseTo(1, 4);
    }
    expect(cos(question, job!)).toBeGreaterThan(cos(question, trip!));
  }, 600_000);

  it("gives the same vector for a text alone and inside a padded batch", async () => {
    const [alone] = await embedder.embed(["short"]);
    const [inBatch] = await embedder.embed(["short", "a much longer sentence that makes the batch pad the short one"]);
    expect(cos(alone!, inBatch!)).toBeGreaterThan(0.9999);
  }, 600_000);
});
