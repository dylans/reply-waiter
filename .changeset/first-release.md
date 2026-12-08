---
"@dylans/reply-waiter": minor
"@dylans/agent-wake-engine": minor
---

First release on npm. `@dylans/agent-wake-engine` holds what the waiters share: the process lock, per-session state files with a caller-chosen directory and file-name pattern, mailboxes, claims and hand-offs, the one-decider marker, scope from the transcript, the takeover timer, the digest and the asyncRewake and `UserPromptSubmit` helpers. `@dylans/reply-waiter` carries a copy of the engine, installs with `npx @dylans/reply-waiter install`, sends a reply whose session ended to the next live session or the digest for every thread source, applies role presets to Granola meeting notes, and reports GitLab pipelines turning green and discussions being resolved.
