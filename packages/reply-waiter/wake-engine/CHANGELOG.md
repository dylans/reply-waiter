# @dylans/agent-wake-engine

## 0.6.3

### Patch Changes

- fb3019f: A lock released while another process is claiming it can no longer end up with two owners.

## 0.6.2

### Patch Changes

- 7142634: Replies are harder to miss:

  - A second reply sent while the agent is working now arrives, in Claude Code and Codex.
  - One brief refusal or rate limit no longer ends a wait. The hook says so when it stops watching a thread, and at most once a day per service in each session when checks keep failing.
  - Codex restarts its background worker at the end of a turn when replies are still pending, and a running worker notices sources you turn on later.
  - Hooks that run at the same time no longer overwrite each other's lists of comments and threads.
  - A reply handed between sessions more than once still reaches the next one, or the digest.
  - When a Wake server is unavailable, the hook checks the thread itself.

  Reply text now arrives quoted line by line. Google sign-in uses `state` and PKCE and ignores unrelated requests. State files are readable only by you, and a lock left by a process that has ended is freed even if its process ID is in use again.

## 0.6.1

### Patch Changes

- 0b32b26: Route new work to the Claude Code or Codex agent that handled it most recently. Keep updates with the owning session, hold work when the selected agent is away, and inspect the decision with `reply-waiter routing`. The mailbox filter now receives the target session as its second argument.

## 0.6.0

### Minor Changes

- 1ec4ca9: Choose providers and groups with `install --only`, save a role preset with `--profile`, or combine both for Claude Code or Codex. Preview the changes with `--dry-run` and rerun to add features without duplicating hooks. The shared reply hook skips unselected services before looking up credentials. Mailboxes can leave unselected entries for another session.

## 0.5.0

### Minor Changes

- 20364b9: Enable individual watchers for Codex at turn end or through the queue. Claude Code remains the default. Both agents share ownership and polling state. The wake engine now serializes mailbox updates with a file lock.

## 0.4.2

### Patch Changes

- 42746bd: Notify authors when their changes are ready on GitHub and GitLab with the optional `watchReady` setting.

## 0.4.1

### Patch Changes

- 6616e6c: Fix the Claude Code thread matcher printed by the installer. If you copied the affected settings, replace the thread matcher with the one from `reply-waiter install --dry-run` and restart Claude Code.

  Idle Claude hooks now respect changes to peer delivery settings. Codex defers batched messages until the next turn ends and keeps pending peer messages if the queue command throws. Folder routing now handles filesystem roots and parent segments.

## 0.4.0

### Minor Changes

- 5d4f73e: Peer messages: a Claude Code or Codex session can send a short message to another session on the same machine, by session id or folder. Claude Code wakes through a new `Stop` hook; Codex continues the turn, or gets `codex queue` in queue mode. Messages are framed as information from another agent with no user authority, capped per pair (6 an hour, 24 a day) and at 4 KB, acknowledgements never wake, and forwarding to a third session is refused. `mute peer` switches them off. The wake engine now exports `insideFolder` and `sessionFor`.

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
