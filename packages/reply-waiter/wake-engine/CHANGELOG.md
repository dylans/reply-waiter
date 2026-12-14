# @dylans/agent-wake-engine

## 0.3.0

### Minor Changes

- 191ab5a: Long-running watchers exit quietly when their code changes. Each hook hashes its own file and the local modules it imports, and when an install replaces one, it releases its locks and exits 0 without waking anyone, so the next turn starts the new code instead of the old process holding the lock for up to a day.

## 0.2.1

### Patch Changes

- f7ae387: Taking over a lock whose holder died could leave two owners: a claimant that renamed a live lock away to check it could put it back over a lock another process had just taken. Takeover now goes through a separate takeover lock and never moves a live lock.

## 0.2.0

### Minor Changes

- 5cc650d: The engine sends hook errors to GlitchTip or Sentry: `errorReporter` and `reportUncaught` moved into it from reply-waiter, with the environment variable, Keychain item, logger and release passed in, so other hook sets can report under their own names. reply-waiter reports exactly as before, through the engine.
- 7dddfa5: Both packages now require Node 22 or later, since Node 18 and 20 are past end of life. Every pull request runs the tests on Node 22 and 24.

## 0.1.0

### Minor Changes

- a855ef3: First release on npm. `@dylans/agent-wake-engine` holds what the waiters share: the process lock, per-session state files with a caller-chosen directory and file-name pattern, mailboxes, claims and hand-offs, the one-decider marker, scope from the transcript, the takeover timer, the digest and the asyncRewake and `UserPromptSubmit` helpers. `@dylans/reply-waiter` carries a copy of the engine, installs with `npx @dylans/reply-waiter install`, sends a reply whose session ended to the next live session or the digest for every thread source, applies role presets to Granola meeting notes, and reports GitLab pipelines turning green and discussions being resolved.
