---
"@dylans/reply-waiter": patch
"@dylans/agent-wake-engine": minor
---

Long-running watchers exit quietly when their code changes. Each hook hashes its own file and the local modules it imports, and when an install replaces one, it releases its locks and exits 0 without waking anyone, so the next turn starts the new code instead of the old process holding the lock for up to a day.
