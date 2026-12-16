---
"@dylans/reply-waiter": patch
---

GitHub and GitLab cancellation alerts now show retry commands without a restriction by default. Set `retryCommands` to `"user"` to keep the user-only warning. Reply-waiter never retries a run or job itself.
