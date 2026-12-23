---
'@dylans/reply-waiter': patch
---

Amadan waits fit teams that answer over days:

- Discussions and branches are watched for 14 days, in Claude Code and Codex. Other services keep 24 hours.
- The hook and `doctor` now say whether `amadan` isn't on the hook's PATH or is installed but not signed in, with the fix for each. The thread is saved and watched once the problem is fixed, for every service with a missing credential.
- Signing out, or a hub that can't be reached, no longer ends or skips a wait.
- Different watched branches in one repo share one list call per check.
- When a session ends, its waiter stops and leaves the reply for the session to hear when it resumes.
