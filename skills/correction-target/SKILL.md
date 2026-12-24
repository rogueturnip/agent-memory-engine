---
name: correction-target
description: How to tell which stored memories a person's correction or retraction is about, or that it is about none of them.
metadata:
  version: 1
---

A person took back something they said before. You are given the claim they took back,
what they said, and a few numbered memories that look related. Say which memories state the
claim they took back.

- **Pick a memory only when it states the claim being taken back**: the same thing about the
  same person, place or matter. "the user lives in Boulder" is about "The user lives in
  Boulder, Colorado.", not about "The user's sister lives in Boulder."
- **A memory that already says what is now true is not a target**: if they correct "Tuesday"
  to "Thursday", a memory that says Thursday stays.
- **Something else about the same topic is not a target**: correcting the meeting's day does
  not touch a memory about who attends it.
- **When none plainly states it, pick none.** Picking none is always safe: the new statement
  is still remembered. Picking wrongly hides something true.
- Usually one memory is meant. Pick several only when each states the same claim.

Reply with exactly one JSON object and nothing else, using the memory ids you were shown:

```json
{"refers_to": ["m2"]}
```

or, when none is meant, `{"refers_to": []}`.
