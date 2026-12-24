---
"@rogueturnip/agent-memory-engine": minor
---

Reflect writes its final answer as plain text, not inside a tool call's JSON arguments.

- A small local model sometimes broke those arguments (a stray brace, a zero byte), so the provider refused the call and the answer cost a re-ask. Plain text has nothing to break.
- Citations come from the ids written in the answer (`[f3]`), on every path, synthesis included.
- Whether the answer was found comes from its last line, `ANSWER FOUND: yes` or `no`. With no such line, `answer_ready`'s flag stands.
- A knowledge page is written as markdown, one section per heading. It is no longer asked for as JSON sections.
- The `directive_compliance` note is gone. Nothing read it.
- Skills `answer-as-document`, `directive-compliance` and `reflect-evidence-and-citation` are updated.
