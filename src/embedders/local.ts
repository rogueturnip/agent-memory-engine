import { MemoryError } from "../errors";

/**
 * Embeddings computed in this process: no key, no server, nothing leaving the host.
 *
 * It runs EmbeddingGemma-300M (ONNX) with transformers.js, so it works where a local model
 * server can't, on Vercel Functions and AWS Lambda included. `@huggingface/transformers` is an
 * optional peer dependency: install it only to use this.
 *
 * The default is full precision (`fp32`, about 1.2 GB of model files): its vectors are the same
 * as Ollama's `embeddinggemma`, the embedder every published local evaluation used, so those
 * results describe this embedder exactly. `q8` (about 310 MB) and `q4` (about 200 MB) are
 * smaller and their vectors differ slightly (cosine about 0.994 for q8). One store must use one
 * model and one precision throughout: changing either means re-embedding every row.
 */

export type LocalEmbedderPrecision = "fp32" | "q8" | "q4";

/** EmbeddingGemma's Matryoshka sizes: a vector cut to one of these keeps most of its quality. */
export type LocalEmbedderDimensions = 768 | 512 | 256 | 128;

export interface LocalEmbedderOptions {
  /** A Hugging Face model id with ONNX weights. Default `onnx-community/embeddinggemma-300m-ONNX`. */
  model?: string;
  /** Default `fp32`. EmbeddingGemma has no fp16 weights. */
  precision?: LocalEmbedderPrecision;
  /** Vector size, and so the baseline's `dimensions`. Default 768. */
  dimensions?: LocalEmbedderDimensions;
  /**
   * Where the model files are downloaded and kept. On a serverless host point it at a writable
   * folder such as `/tmp`. transformers.js keeps this setting for the whole process.
   */
  cacheDir?: string;
  /**
   * Mark stored text and queries with the prompts EmbeddingGemma was trained with
   * (`title: none | text: …` and `task: search result | query: …`). Default off: the published
   * evaluations embedded text as it is. Changing it on an existing store means re-embedding.
   */
  prompts?: boolean;
  /** Texts embedded per model call. Default 32. */
  batchSize?: number;
}

export interface LocalEmbedder {
  /** The vector size, for the baseline migration's `dimensions`. */
  readonly dimensions: number;
  /** The engine's `embed`: stored text, one vector per text. */
  embed(texts: string[]): Promise<number[][]>;
  /** The engine's `embedQuery`: one search query. */
  embedQuery(query: string): Promise<number[]>;
  /** Load the model now, for example while a server starts, instead of on the first call. */
  load(): Promise<void>;
}

/** Texts in, one vector per text out. */
export type EncodeTexts = (texts: string[]) => Promise<number[][]>;

/** Loads a model and returns its encoder. */
export type LoadModel = (opts: { model: string; dtype: LocalEmbedderPrecision; cacheDir?: string }) => Promise<EncodeTexts>;

const DEFAULT_MODEL = "onnx-community/embeddinggemma-300m-ONNX";
const PRECISIONS: readonly string[] = ["fp32", "q8", "q4"];
const SIZES: readonly number[] = [768, 512, 256, 128];
const DOC_PROMPT = "title: none | text: ";
const QUERY_PROMPT = "task: search result | query: ";

/** A local embedder that runs EmbeddingGemma in this process. The model loads on first use. */
export function localEmbedder(options: LocalEmbedderOptions = {}): LocalEmbedder {
  return buildLocalEmbedder(options, loadWithTransformers);
}

/** The embedder around any model loader; `localEmbedder` passes transformers.js. Exported for tests. */
export function buildLocalEmbedder(options: LocalEmbedderOptions, loadModel: LoadModel): LocalEmbedder {
  const model = options.model ?? DEFAULT_MODEL;
  const precision = options.precision ?? "fp32";
  const dimensions = options.dimensions ?? 768;
  const batchSize = options.batchSize ?? 32;
  if (model.length === 0) throw invalid("model must be a model id");
  if (!PRECISIONS.includes(precision)) throw invalid(`precision must be fp32, q8 or q4, got ${String(precision)}`);
  if (!SIZES.includes(dimensions)) throw invalid(`dimensions must be 768, 512, 256 or 128, got ${String(dimensions)}`);
  if (!Number.isInteger(batchSize) || batchSize < 1) throw invalid(`batchSize must be a positive integer, got ${String(batchSize)}`);

  // One load per process, shared by calls that arrive while it runs. A failed load is
  // forgotten, so the next call tries again instead of failing for the life of the process.
  let loading: Promise<EncodeTexts> | null = null;
  const encoder = (): Promise<EncodeTexts> => {
    loading ??= loadModel({ model, dtype: precision, ...(options.cacheDir ? { cacheDir: options.cacheDir } : {}) }).catch((err: unknown) => {
      loading = null;
      throw err;
    });
    return loading;
  };

  const run = async (texts: string[]): Promise<number[][]> => {
    if (texts.length === 0) return [];
    const encode = await encoder();
    const out: number[][] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      for (const v of await encode(texts.slice(i, i + batchSize))) out.push(fit(v, dimensions));
    }
    return out;
  };

  const doc = options.prompts ? (t: string) => DOC_PROMPT + t : (t: string) => t;
  const query = options.prompts ? (q: string) => QUERY_PROMPT + q : (q: string) => q;

  return {
    dimensions,
    embed: (texts) => run(texts.map(doc)),
    embedQuery: async (q) => (await run([query(q)]))[0]!,
    load: async () => {
      await encoder();
    },
  };
}

/** A vector cut to `size` and made unit length again, as Matryoshka embeddings are meant to be used. */
function fit(v: number[], size: number): number[] {
  if (v.length < size) throw invalid(`the model returned ${v.length}-dimensional vectors, fewer than the ${size} asked for`);
  const cut = v.length === size ? v : v.slice(0, size);
  const n = Math.hypot(...cut);
  return n === 0 ? cut : cut.map((x) => x / n);
}

const invalid = (msg: string) => new MemoryError("INVALID_INPUT", `localEmbedder: ${msg}`);

/** The transformers.js loader. Uses the model's own `sentence_embedding` output (pooled, projected, normalised). */
const loadWithTransformers: LoadModel = async ({ model, dtype, cacheDir }) => {
  let t: typeof import("@huggingface/transformers");
  try {
    t = await import("@huggingface/transformers");
  } catch {
    throw new MemoryError("NOT_CONFIGURED", "localEmbedder needs @huggingface/transformers: install it beside this package");
  }
  if (cacheDir) t.env.cacheDir = cacheDir;
  const [tokenizer, encoder] = await Promise.all([t.AutoTokenizer.from_pretrained(model), t.AutoModel.from_pretrained(model, { dtype })]);
  return async (texts) => {
    const out = (await encoder(await tokenizer(texts, { padding: true, truncation: true }))) as { sentence_embedding?: { tolist(): number[][] } };
    if (!out.sentence_embedding) throw new MemoryError("NOT_CONFIGURED", `localEmbedder: ${model} has no sentence_embedding output`);
    return out.sentence_embedding.tolist();
  };
};
