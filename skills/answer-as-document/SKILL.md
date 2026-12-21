---
name: answer-as-document
description: How to return the answer as a structured document of sections, for a knowledge page.
metadata:
  version: 1
---

This answer becomes a knowledge page, so `done` takes a `document` instead of `answer`:

```json
{"sections": [{"heading": "Pool", "level": 2, "blocks": ["One paragraph.", "- a list\n- of items"]}]}
```

- `sections` is always an array, even with one section.
- `heading` is plain text, without `#`. `level` defaults to 2.
- One block per paragraph, list, table or code fence. A heading never goes inside a block.
- Keep the full detail. Prefer more blocks over summarising.

## Never

- Never write a markdown document instead of sections.
- Never emit a bare section object without the `sections` array around it.
- Never shorten into a terse summary — the page is read in place of the evidence.
