---
"@rogueturnip/agent-memory-engine": patch
---

The words a memory came from now show its detail wherever it sits in a long turn. Before answering "not recorded", reflect quotes the turn each found memory came from. It now quotes up to 2,000 characters of that turn, and a longer turn from the stretch the question and the memory point at, instead of its first 600 characters. A name or figure deep in a long answer or a pasted article was cut off before. `sourceExcerpts` takes `query` and `sourceTurnChars`.
