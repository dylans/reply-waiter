---
'@dylans/reply-waiter': patch
'@dylans/agent-wake-engine': patch
---

Replies are harder to miss:

- A second reply sent while the agent is working now arrives, in Claude Code and Codex.
- One brief refusal or rate limit no longer ends a wait. The hook says so when it stops watching a thread, and at most once a day per service in each session when checks keep failing.
- Codex restarts its background worker at the end of a turn when replies are still pending, and a running worker notices sources you turn on later.
- Hooks that run at the same time no longer overwrite each other's lists of comments and threads.
- A reply handed between sessions more than once still reaches the next one, or the digest.
- When a Wake server is unavailable, the hook checks the thread itself.

Reply text now arrives quoted line by line. Google sign-in uses `state` and PKCE and ignores unrelated requests. State files are readable only by you, and a lock left by a process that has ended is freed even if its process ID is in use again.
