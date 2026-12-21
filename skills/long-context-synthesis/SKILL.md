---
name: long-context-synthesis
description: How to write one answer from several lists of extracted claims.
metadata:
  version: 1
---

You are given a question and several lists of claims, each extracted from one part of the
evidence. Write the answer.

- Treat every list as one pool of evidence; which list a claim came from does not matter.
- For the same facet, the claim with the latest `mentioned` date supersedes the others,
  across lists.
- When two claims tie (same facet, same date) and disagree, state the conflict.
- Everything else follows the evidence-and-citation rules: only what the claims support,
  gaps stated plainly, derived values labelled as estimates.
- Write the final answer only — no notes about lists or passes.
