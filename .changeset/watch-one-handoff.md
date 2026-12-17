---
'@dylans/reply-waiter': patch
---

Let Claude watchers run a single poll with `--once`. The shared delivery tests now wait for both polls to finish and check that a handoff wakes exactly one session.
