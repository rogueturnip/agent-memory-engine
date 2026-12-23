---
"@rogueturnip/agent-memory-engine": minor
---

Two new migrations: `0008_document_origin` and `0009_temporal_neighbour_index`. Apply them
before deploying this version.

- **Where a memory came from.** A retain item takes an `origin`: a conversation (its thread), a
  document or external data. Recall returns `origins` on every fact and observation, and so does
  reflect's `basedOn`. The model is told only the kind and the name, never a thread id.
- **Mastra threads.** `memoryOutputProcessor` records the Mastra thread each turn came from
  (`recordThread: false` turns it off). `loadConversation(mastraMemory, origins)` opens the whole
  conversation, or returns null once the thread is deleted. Tests run against a real Mastra
  `Memory` on libSQL, with history, working memory and deletion.
- **Answers for people.** Reflect answers leave memory ids out of their text by default.
  `reflectIdsInAnswer` or `idsInAnswer` keeps them; `basedOn` always has them. The answering
  skills (memory-answering v6, reflect-evidence-and-citation v2) write plain, warm sentences that
  stay exact about names, numbers and dates, and name a document when it backs the answer.
- **Language.** `language` on a reflect request ("French", "pt-BR") overrides the bank's
  `llmOutputLanguage`. `memoryReflectTool` takes a bound `language`, and the model may ask for
  another when the person does. The tool also returns `from`: the sources by name.
- **Faster retain at scale.**
  - The documents of one request are written side by side, four at a time.
  - Temporal and semantic links are found once per request, after every document has
    committed, so documents of one request link to each other. Temporal neighbours come from one
    batched query per 100 facts.
  - A new index serves the temporal-neighbour lookup, which used to sort every fact in the bank.
  - Bulk retain went from 13–28 to about 140 facts a second at 10,000 facts.
  - The semantic link pass uses pgvector's iterative scan, as recall does, so a small tenant in a
    shared database still finds its neighbours.
- `scripts/eval-scale.ts` measures one large tenant and many tenants in one database, with no
  model calls.
