---
"@rogueturnip/agent-memory-engine": minor
---

A built-in local embedder: `localEmbedder()` from `@rogueturnip/agent-memory-engine/embedders/local` runs EmbeddingGemma-300M in your process with transformers.js, with no key, no model server and no per-call cost, so the engine runs on serverless hosts with no hosted embedding API. At full precision (the default) its vectors are the same as Ollama's `embeddinggemma`, which every published local result used; `q8` and `q4` are smaller. `@huggingface/transformers` is an optional peer dependency.
