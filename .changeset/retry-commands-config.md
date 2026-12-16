---
"@dylans/reply-waiter": patch
---

GitHub and GitLab cancellation alerts show retry commands without a restriction by default. Set `retryCommands` to `"user"` to reserve retries for yourself. Opt in with `autoRerun` to retry cancelled duplicates or failed jobs matching a name pattern, once per job name and head by default.
