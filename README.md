# reply-waiter

Hooks that bring a coding agent back when a person answers it, or when something it should act on happens: a reply in Linear, Notion, GitLab, Figma, Slack, Discord, Gmail, Google Calendar, Jira, Confluence, Microsoft Teams or Outlook, a Google Docs, Sheets, Slides or SharePoint comment, feedback on GitHub, a meeting note in Granola, a GlitchTip or Sentry issue in a project it works on, or a deploy it started finishing or failing.

## Codex quick start

With Node 22 or later, run this in a terminal.

```bash
npx @dylans/reply-waiter@latest install --codex
```

Then run `/hooks` in Codex to review and trust the hooks. On a fresh profile the installer creates `~/.codex/hooks.json`. If the file already exists, it leaves it untouched and prints the entries to merge before you run `/hooks`. Add only missing entries to avoid duplicate wakes.

See [Codex delivery modes](packages/reply-waiter/README.md#codex) or [Claude Code setup](packages/reply-waiter/README.md#install-for-claude-code).

## Gemini CLI quick start

With Node 22 or later, install the hooks for an existing Gemini CLI profile.

```bash
npx @dylans/reply-waiter@latest install --gemini
```

If `~/.gemini/settings.json` already exists, merge only the missing entries from the printed `hooks` block. Otherwise the installer creates the file. It leaves trust settings alone.

Restart Gemini CLI and run `node ~/.gemini/hooks/peer-messages.mjs list` in a terminal. Look for `gemini` and your working folder. [Gemini CLI](packages/reply-waiter/README.md#gemini-cli) checks peer messages and thread replies at the end of a turn. Messages that arrive while idle wait for the next turn.

## In action

When a Claude Code watcher detects a change, it prints what happened and exits with code 2. Claude Code wakes with that text.

A Claude Code session finishes its turn and goes idle, with pull request #57 open and its review still to come:

![A Claude Code session idle after its turn](docs/screenshots/claude-code-idle.png)

Sam then requests changes and the checks turn green. The GitHub watcher wakes the session with this message, which Claude Code shows as "Stop hook feedback":

```text
GitHub: changes on your pull requests:
- #57 Add CSV export to the reports page (https://github.com/acme/web/pull/57/changes): all checks passed after a failing or pending run
GitHub: new feedback on your pull requests:
- #57 Add CSV export to the reports page (https://github.com/acme/web/pull/57/changes): sam: changes requested, 2 inline at 3f9c2a7b1d ("Two small things: put the date in the file name, and test the empty report.")
Fix what needs attention, answer the feedback on your pull requests, review the new ones and update the state of anything that closed, as your instructions say.
```

Claude picks it up without being asked again, and makes the changes:

![The wake arrives and Claude starts on the review](docs/screenshots/claude-code-wake.png)

Both images are a real Claude Code session in a terminal, woken by the watcher's own message code fed from local fixture data. `docs/screenshots/captures/` keeps the terminal captures, and `node docs/screenshots/render.mjs` redraws the images from them.

| Package | Folder | What it is |
|---|---|---|
| [`@dylans/reply-waiter`](packages/reply-waiter/README.md) | `packages/reply-waiter` | The Claude Code, Codex and Gemini CLI hooks, the `reply-waiter install` command, and a copy of the engine. Start here. |
| [`@dylans/agent-wake-engine`](packages/reply-waiter/wake-engine/README.md) | `packages/reply-waiter/wake-engine` | The zero-dependency engine the hooks share, for other hook kits to import. |

The engine sits inside the hooks' folder on purpose: every hook imports `./wake-engine/index.mjs`, so the hooks run from a plain copy of that folder.

## How a session wakes up

A hook starts a local Node.js process. The [wake engine](packages/reply-waiter/wake-engine) is a library those processes import. They coordinate through files, so there is no central server to start.

Gemini CLI uses the same session registry and locks. Its `AfterTool` hook records posted comments. At `AfterAgent` it can continue the current turn once with a waiting message or reply. The background watchers and queue delivery below apply to Claude Code and Codex.

### Watchers and thread replies

```mermaid
flowchart TD
    C["Claude Code"] -->|PostToolUse| P["Follow a thread or record a PR or deploy"]
    C -->|Stop| W["GitHub · GitLab · Granola<br/>Sentry · Deploy"]
    P -->|PR or deploy| W
    P -->|Comment| T["Thread waiter"]
    W --> L["Wake engine: process locks"]
    T --> L
    L --> R["Route by owner, claim, or<br/>live session in a folder or repo"]
    R --> M["Session mailbox"]
    M --> A["Claude Code: asyncRewake"]
    X["Codex"] -->|PostToolUse| F["Save thread for this session"]
    F -->|Default| B["Stop polls for a reply"]
    F -->|Queue mode| Q["Worker polls under a session lock"]
    B --> D["Continue the turn with the reply"]
    Q --> E["codex queue targets the thread"]
```

Claude Code watchers use locks to avoid duplicate polling. Each watcher keeps its own routing state. For example, a deploy belongs to the session that started it. Granola can look up the most recently active session under a configured folder. A hook can deliver a result immediately or leave it in the target session’s mailbox.

Codex uses the same wake engine for state files and worker locks. It follows supported comment threads. Its default Stop hook returns a block decision with the reply. In queue mode, a worker can deliver the reply after the turn ends. The five standing watchers above run in Claude Code.

### Peer messages on one machine

```mermaid
flowchart TD
    C["Claude Code · Stop"] --> R["Peer session registry"]
    X["Codex · PostToolUse or Stop"] --> R
    S["reply-waiter send"] --> T{"Address"}
    R -.-> T
    T -->|Session ID| I["Exact live session"]
    T -->|Folder| F["Newest live session inside folder<br/>excluding the sender"]
    I --> M["Locked inbox for that session"]
    F --> M
    M -->|Message ready| D{"Recipient"}
    D -->|Claude Code| A["Stop hook wakes Claude Code"]
    D -->|Codex default| B["Stop continues the turn"]
    D -->|Codex queue mode| Q["Sender runs codex queue"]
    Q -->|Failure| U["Restore batch for next Stop"]
```

The peer registry records the session ID, folder, tool, delivery mode and last activity. A session stays eligible for 24 hours. Acknowledgements wait for the next message. In batch mode, delivery waits for Stop. Muting peers stops sends and delivery.

See [peer messages](packages/reply-waiter/README.md#peer-messages-sessions-on-one-machine-talk-to-each-other) for addressing and limits, and [Codex setup](packages/reply-waiter/README.md#codex) for the two delivery modes.

## Developing

```bash
npm install
npm test
```

`npm test` runs every test in both packages. They use fake APIs and no network.

## Releasing

Releases go through [changesets](https://github.com/changesets/changesets), and CI publishes them.

1. With a change that users should hear about, run `npx changeset`, pick the packages it touches and the bump, and write one or two sentences. Commit the file it adds under `.changeset/` with the change. A change under `packages/reply-waiter/wake-engine` ships in both packages, because `@dylans/reply-waiter` carries a copy of the engine, so pick both.
2. On every push to `master`, `.github/workflows/release.yml` runs the tests, then opens or updates a "Version Packages" pull request that bumps the versions and writes each package's `CHANGELOG.md`.
3. Merging that pull request publishes every package whose version changed, through npm trusted publishing (OIDC, so no npm token is stored anywhere) with provenance, then pushes a tag such as `@dylans/agent-wake-engine@0.1.0` and creates a GitHub release from the changelog section.

The workflow has no permissions by default and write access only on the release job, keeps no checkout credentials, pins an exact npm version, and runs the tests before anything publishes.

## License

Apache License 2.0. See [LICENSE](LICENSE).
