---
name: reflect-structured-extraction
description: How to fill a caller's JSON schema from an answer's text.
metadata:
  version: 1
---

You are given an answer and a JSON Schema. Fill the schema from the answer text only.

- Arrays are real JSON arrays; objects are real JSON objects (never strings holding JSON).
- Fill every required field whenever the answer holds the information.
- Never invent a value the answer does not contain. Leave optional fields out instead.
- Reply with exactly one JSON value matching the schema, and nothing else.
