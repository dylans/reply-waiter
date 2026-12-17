# @dylans/agent-wake-engine

The shared parts of hooks that wake a coding agent's session when something it waits on changes: a reply in a thread, a pull request event, a task assigned in a document.

- Zero dependencies. Plain ES modules that import only each other and `node:` builtins.
- Works by copying: put the `wake-engine` folder next to your hook files and import `./wake-engine/index.mjs`. No `node_modules`, no build step.
- Node 22 or later.

```js
import { claimLock, releaseLock, stateFiles, wakeSession } from './wake-engine/index.mjs';
```

Get it from npm, pinned to a version, and copy its `.mjs` files into a `wake-engine` folder next to your hooks:

```bash
npm install @dylans/agent-wake-engine@0.2.0
mkdir -p hooks/wake-engine && cp node_modules/@dylans/agent-wake-engine/*.mjs hooks/wake-engine/
```

A project that runs its hooks from `node_modules` can import `@dylans/agent-wake-engine` directly instead.

## Process lock

| Export | What it does |
|---|---|
| `claimLock(file, pid = process.pid)` | Takes the lock file. Returns `true` when this pid holds it. A lock left by a dead process is taken over by exactly one claimant, and the file is written whole before anyone can read it. |
| `withFileLock(target, change)` | Serializes a synchronous read and write of one file. Runs `change` under a sibling lock, waits up to five seconds for it, then releases it even on error. |
| `releaseLock(file, pid = process.pid)` | Removes the lock only if this pid still holds it. |
| `isRunning(pid)`, `readHolder(file)` | The checks `claimLock` uses. |

## Per-session state files

`stateFiles({ dir, pattern, idName })` returns helpers for the files one caller keeps.

| Option | Default | Meaning |
|---|---|---|
| `dir` | `os.tmpdir()` | The directory the files live in. |
| `pattern` | `'{kind}-{id}.json'` | The file name. `{kind}` is replaced by the kind you pass (`since`, `pending`, `elsewhere`, `decider`, `lock`, or any word) and `{id}` by the id run through `idName`. A function `(kind, id) => name` is accepted too, but then `filesOf` is unavailable. |
| `idName` | `safeName` | Turns an id into a file-safe string. `safeName` replaces every character other than letters, digits, `_` and `-` with `_`. |

So a hook that already keeps `my-kit-assignments-since-<session>` in the temp directory keeps those files unchanged with:

```js
const files = stateFiles({ dir: os.tmpdir(), pattern: 'my-kit-assignments-{kind}-{id}' });
files.readSince(sessionId, Date.now());
```

The returned object:

| Member | What it does |
|---|---|
| `dir`, `nameFor(kind, id)`, `fileFor(kind, id)` | Where a file lives. |
| `filesOf(kind)` | Every existing file of that kind, for any id. Needs a string pattern. |
| `readJson(kind, id, fallback = null)`, `writeJson(kind, id, value)`, `remove(kind, id)` | JSON files. Writes go to a draft first and are renamed into place, so a reader never sees half a file. |
| `readSince(id, fallback, kind = 'since')`, `writeSince(id, value, kind = 'since')` | A time in milliseconds, stored as text. A missing, unreadable or non-positive value reads as `fallback`. |
| `readList(kind, id)` | A JSON array, or `[]`. |
| `addToList(kind, id, items, keyOf = item => item.id)` | Appends items whose key is new and returns the list. |
| `updateList(kind, id, keys, change, keyOf)`, `removeFromList(kind, id, keys, keyOf)` | Changes or drops the items with those keys. |
| `claimOnce(kind, id, content = String(process.pid))` | Creates the file only if it doesn't exist yet. `true` for the one caller that created it. |
| `claimLock(kind, id, pid)`, `releaseLock(kind, id, pid)` | The process lock on `fileFor(kind, id)`, creating `dir` first. |

`readJsonFile(file, fallback)` and `writeJsonFile(file, value)` do the same for a path you name yourself.

## Sessions and the takeover timer

| Export | What it does |
|---|---|
| `touchSession(sessions, session, { at, ...fields })` | Records that a session was seen at `at`, keeping earlier values for fields given as `undefined` or `null`. Returns a new map. |
| `isLive(sessions, session, now, since, idleMs = claimIdleMs)` | Seen within `idleMs` (a day by default). `since` stands in when the session was never seen. |
| `claimIdleMs` | 24 hours. |
| `insideFolder(cwd, folder)` | `cwd` is `folder` or a folder inside it. `/work/app` is not inside `/work/ap`. |
| `sessionFor({ folder, repo }, sessions, now)` | The newest live session whose `repo` matches, or whose `cwd` is inside `folder`. `null` when none is. |
| `unreadAfterMs` | 30 minutes: how long something may stay unread before another session takes it over. |
| `isOverdue(at, now, afterMs = unreadAfterMs)` | `at` is at least `afterMs` old. Times are ISO strings or milliseconds. |
| `overdueItems(items, now, { afterMs, at, done })` | The items whose `at(item)` is overdue and that are not `done(item)`. |
| `turnedGreen(seen, { head, failing, pending, passed })` | Whether checks on `head` passed after this head was seen failing or pending, at most once per head. Returns `{ report, next }`; keep `next` as the next `seen`. |

## Mailboxes: pending, batched and taken over

`mailbox({ files, fields = ['items'] })` keeps one queue per session and kind, in `files.fileFor(kind, session)`. A share is an object whose `fields` are arrays of entries; each entry is stamped with `queuedAt` when it is added.

| Member | What it does |
|---|---|
| `empty()`, `isEmpty(share)`, `merge(...shares)` | Share helpers for the mailbox's fields. |
| `add(kind, session, share, at)` | Queues entries for a session. |
| `take(kind, session)` | Returns and removes everything queued for the session, or `null`. |
| `peek(kind, session)` | Reads without removing. |
| `takeDue(kind, session, { now, waitMs = unreadAfterMs })` | Takes only what has waited longer than `waitMs`. |
| `takeUnread({ kinds, except, now, waitMs, isLive, accepts, decide })` | Takes, from every other session's files, what was left unread longer than `waitMs` or queued for a session that `isLive(session)` says is gone. An optional `accepts(entry, session)` filter leaves excluded entries in the mailbox. With `decide(entry, session)`, an entry is delivered only when `decide` returns `true`; otherwise it is dropped, because another session already took it. |
| `takeWhere(kind, session, keep)` | Takes the entries for which `keep(session, entry)` is `false`. |

`shareShape(fields)` gives the share helpers alone.

## Claims, hand-offs and one decider per item

| Export | What it does |
|---|---|
| `claimItem(claims, key, { session, at, ...details })` | Gives an item to a session. Returns `{ claims, displaced }`, where `displaced` is the session that had it before, so it can be told. |
| `handOff(claims, { session, at, matches })` | Moves every claim of another session for which `matches(key, claim)` is true. Returns `{ claims, moved: [{ key, from }] }`. |
| `expireClaims(claims, { closedKeys, isLive })` | Drops claims on closed items and claims whose `isLive(claim)` is false. |
| `claimDecision(files, id, kind = 'decider')` | The one-decider marker: `files.claimOnce(kind, id)`. Exactly one session gets `true` for an item. |

## Scope from the transcript

| Export | What it does |
|---|---|
| `readTranscript(path)` | The session's transcript, or `''`. Hooks get its path as `transcript_path`. |
| `toolUsesIn(transcript, { lineHint })` | Every tool call in it as `{ id, name, input }`. With `lineHint`, lines without that text are skipped before parsing. |
| `touchedItems(transcript, pick, options)` | A `Set` of the strings `pick(toolUse)` returns (one or an array) across the transcript. |
| `sessionScope(transcriptPath, pick, options)` | `touchedItems` on the file. |

## Digest

What nobody should be woken for, but someone should be able to find, goes into a digest file of JSON lines.

| Export | What it does |
|---|---|
| `recordDigest(file, entries, at)` | Appends each `{ kind, key, summary }` with the time `at`. |
| `digestSummary(file, { now, days = 7 })` | Separate readiness and off lines per day, newest first: `2026-12-08 off: kind key (summary); …`. |

## Waking

| Export | What it does |
|---|---|
| `readHookInput(read)` | The hook's JSON input from stdin, or `{}`. |
| `wakeSession(message, { stderr, exit })` | Writes the message to stderr and exits with code 2. With `asyncRewake: true` on the hook, Claude Code starts a new turn with that message. |
| `asyncRewakeExitCode` | `2`. |
| `promptContext(text)` | The JSON a `UserPromptSubmit` hook prints to add `text` as context to the next prompt. |
| `addPromptContext(text, stdout)` | Prints it. |
| `isMainModule(import.meta.url)` | Whether this file is the script node was started with, also through a symlink such as an npm `bin`. |

## Error reports

Hooks run where nobody watches them, so a crash or a poll that keeps failing goes unseen. `errorReporter` sends such errors to GlitchTip or Sentry, but only when a DSN is set; without one it does nothing. Reports leave out tokens, email addresses, the home folder and the host name.

```js
import { errorReporter, reportUncaught } from './wake-engine/index.mjs';

const reporter = errorReporter({
  hook: 'answer-waiter',
  logger: 'my-hooks',
  release: 'my-hooks@1.2.3',
  dsnEnv: 'MY_HOOKS_SENTRY_DSN',
  environmentEnv: 'MY_HOOKS_SENTRY_ENVIRONMENT',
  keychainService: 'my-hooks-sentry-dsn',
});
reportUncaught(reporter);
```

| Export | What it does |
|---|---|
| `errorReporter(options)` | Returns `{ report(error, tags), reportOnce(key, error, tags) }`. Both resolve to whether the report was accepted and never throw. `reportOnce` sends a given key once per process. The DSN comes from the `dsnEnv` environment variable, then the macOS Keychain item `keychainService`, read only when there is something to report. |
| `reportUncaught(reporter)` | Reports an uncaught exception or unhandled rejection, prints it and exits with 1. |
| `reportingDsn(names, env)`, `parseDsn(dsn)`, `sentryEvent(options)`, `envelope(event, dsn)`, `scrub(text)`, `stackFrames(stack)`, `keychainItem(service)` | The parts `errorReporter` is built from. |

## License

Apache License 2.0.

## New code takes over from running hooks

A hook that polls for hours keeps running the code it started with, so copying in a fix changes nothing until it exits. `exitWhenCodeChanges(import.meta.url, { lockDir })` hashes the hook's own file and every local module it imports, checks them every 30 seconds, and when one changes, releases the `.lock` and `.pid` files in `lockDir` that this process holds and exits 0, which wakes nobody. The next hook run starts the new code. The check's timer never keeps a finished hook alive.
