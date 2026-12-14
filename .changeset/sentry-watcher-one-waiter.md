---
"@dylans/reply-waiter": patch
---

sentry-watcher keeps one waiting copy per session. Before, every turn started a copy that waited up to 24 hours, so a busy session piled up hundreds of them.
