---
'@dylans/reply-waiter': patch
---

- With `autoRerun` on, a GitHub job is no longer rerun while another run of the same workflow is live on that commit. In a shared concurrency group with `cancel-in-progress`, the rerun canceled the live run. The rerun waits, without using up an attempt, until the live run ends.
