---
"@dylans/reply-waiter": patch
"@dylans/agent-wake-engine": patch
---

Taking over a lock whose holder died could leave two owners: a claimant that renamed a live lock away to check it could put it back over a lock another process had just taken. Takeover now goes through a separate takeover lock and never moves a live lock.
