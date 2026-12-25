# reply-waiter

Hooks that wake Claude Code, Codex or opencode when someone replies or another session sends a message.

All three agents:

- **Replies in conversations**: [Amadan discussions](packages/reply-waiter/README.md#amadan), [Linear, Notion, GitLab, Figma, Slack, Discord, Gmail, Google Calendar, Jira, Confluence, Microsoft Teams and Outlook](packages/reply-waiter/README.md#tokens), plus comments in [Google Docs, Sheets and Slides](packages/reply-waiter/README.md#google-docs-sheets-and-slides) and [SharePoint](packages/reply-waiter/README.md#microsoft-teams-outlook-and-sharepoint)
- **Other sessions**: [peer messages](packages/reply-waiter/README.md#peer-messages-sessions-on-one-machine-talk-to-each-other) between sessions on one machine
- **Living Spec** (Claude Code and Codex): [answers to agent questions](packages/reply-waiter/README.md#living-spec-waiters), through its separate write-back kit

The agents share [watcher routing](packages/reply-waiter/README.md#watcher-routing). The session that started the work gets its updates. New work goes to the agent that most recently handled that kind of event for the provider.

- **Reviews**: [GitHub](packages/reply-waiter/README.md#github-feedback-on-your-prs-and-prs-to-review) and [GitLab](packages/reply-waiter/README.md#gitlab-merge-requests-issues-and-pipelines-in-projects-you-work-on) feedback, PRs to review and CI
- **Requests**: your own messages in chosen [Slack channels](packages/reply-waiter/README.md#optional-slack-owner-requests), and [Amadan](packages/reply-waiter/README.md#amadan) branches and assignments
- **Errors and deploys**: [GlitchTip and Sentry issues](packages/reply-waiter/README.md#glitchtip-and-sentry-errors-in-projects-you-work-on) and [deploy status](packages/reply-waiter/README.md#deploy-status-deploys-a-session-started)
- **Meetings**: [Granola notes](packages/reply-waiter/README.md#granola-meeting-notes-that-match-your-filters)

## Optional credential proxy

On macOS, the [local proxy](packages/reply-waiter/README.md#local-credential-proxy) can read Keychain credentials and authenticate requests for every agent. It is off by default. Start it with `npx @dylans/reply-waiter@latest proxy start`, remove provider tokens from the agent environment, then set `REPLY_WAITER_PROXY=1` for the hooks. See the supported services and limits before enabling it.

## Claude Code quick start

With Node 22 or later, run this in a terminal.

```bash
npx @dylans/reply-waiter@latest install
```

The default install copies the hooks to `~/.claude/hooks/` and prints a JSON block. It leaves `~/.claude/settings.json` untouched.

1. If the settings file is missing, save the entire printed JSON block there. If the file exists, add the printed `hooks` key alongside your other settings. If you already have a `hooks` key, add missing events and append only missing entries to each existing event array.
2. Restart Claude Code and run `/hooks`. Check for `reply-waiter.mjs` under `PostToolUse` and `Stop`, and `peer-messages.mjs` under `UserPromptSubmit`. Press Enter on an entry to see its full command.

See [Claude Code install options](packages/reply-waiter/README.md#install-for-claude-code).

## Codex quick start

Codex defaults to queue mode. A background worker delivers replies through `codex queue` so the session can go idle. Upgrades keep an explicit `REPLY_WAITER_CODEX_MODE`. If your CLI lacks `codex queue` or you want the same turn to wait for a reply, start Codex with `REPLY_WAITER_CODEX_MODE=stop codex`.

With Node 22 or later, run this in a terminal.

```bash
npx @dylans/reply-waiter@latest install --codex
```

Then run `/hooks` in Codex to review and trust the hooks. By default, a fresh install creates `~/.codex/hooks.json`. If the file already exists, it leaves it untouched and prints the entries to merge before you run `/hooks`. Add only missing entries to avoid duplicate wakes.

Run `npx @dylans/reply-waiter@latest routing` to see which agent gets each kind of work, why, and which sessions are live. See [Codex delivery modes](packages/reply-waiter/README.md#codex).

## opencode quick start

The plugin needs [opencode](https://opencode.ai) version 2, the `@opencode/cli` package. Version 1 can't run it. With Node 22 or later, run this in a terminal.

```bash
npx @dylans/reply-waiter@latest install --opencode
opencode service restart
```

The files go in `~/.config/opencode/plugins/reply-waiter/`, where opencode loads them on its own. See [opencode](packages/reply-waiter/README.md#opencode) for provider choices, removal and limits, and [what still needs a live check](packages/reply-waiter/README.md#not-checked-yet).

## Install selected features

Use `--only` for a comma-separated mix of groups and provider names, or `--profile` to start with a role. Combine them to add extra providers. Preview the change with `--dry-run`, then repeat the command without it.

```bash
npx @dylans/reply-waiter@latest install --only reviews,peers,slack --dry-run
npx @dylans/reply-waiter@latest install --codex --profile product --only ops --dry-run
```

<!-- install-options -->
| Provider | What wakes a session | Claude Code | Codex | opencode |
| --- | --- | --- | --- | --- |
| `github` | Pull requests, checks and review threads | Yes | Yes | Yes |
| `gitlab` | Merge requests, issues, pipelines and thread replies | Yes | Yes | Yes |
| `slack` | Thread replies and owner requests | Yes | Yes | Yes |
| `amadan` | Discussion replies, branches and assignments | Yes | Yes | Yes |
| `linear` | Issue comment replies | Yes | Yes | Yes |
| `notion` | Discussion replies | Yes | Yes | Yes |
| `figma` | File comment replies | Yes | Yes | Yes |
| `atlassian` | Jira and Confluence comment replies | Yes | Yes | Yes |
| `discord` | Message replies | Yes | Yes | Yes |
| `google` | Gmail replies, Calendar responses and Docs, Sheets and Slides comments | Yes | Yes | Yes |
| `microsoft` | Teams, Outlook and SharePoint replies | Yes | Yes | Yes |
| `granola` | Meeting notes | Yes | Yes | Yes |
| `sentry` | Sentry and GlitchTip issues | Yes | Yes | Yes |
| `deploys` | Deploy results | Yes | Yes | Yes |
| `peers` | Messages from other local sessions | Yes | Yes | Yes |

| Install option | Providers |
| --- | --- |
| `--only replies` | `gitlab`, `slack`, `amadan`, `linear`, `notion`, `figma`, `atlassian`, `discord`, `google`, `microsoft` |
| `--only reviews` | `github`, `gitlab` |
| `--only requests` | `slack`, `amadan` |
| `--only ops` | `sentry`, `deploys` |
| `--only errors` | `sentry` |
| `--only meetings` | `granola` |
| `--only all` | `github`, `gitlab`, `slack`, `amadan`, `linear`, `notion`, `figma`, `atlassian`, `discord`, `google`, `microsoft`, `granola`, `sentry`, `deploys`, `peers` |
| `--profile engineer` | `github`, `gitlab`, `slack`, `amadan`, `linear`, `notion`, `figma`, `atlassian`, `discord`, `google`, `microsoft`, `sentry`, `deploys`, `peers` |
| `--profile product` | `github`, `gitlab`, `slack`, `amadan`, `linear`, `notion`, `figma`, `atlassian`, `discord`, `google`, `microsoft`, `granola`, `peers` |
| `--profile designer` | `github`, `gitlab`, `slack`, `amadan`, `linear`, `notion`, `figma`, `atlassian`, `discord`, `google`, `microsoft`, `peers` |
| `--profile infra` | `github`, `gitlab`, `slack`, `amadan`, `linear`, `notion`, `figma`, `atlassian`, `discord`, `google`, `microsoft`, `sentry`, `deploys`, `peers` |
<!-- /install-options -->

Each provider includes all its sources. For example, `--only slack` follows Slack threads and enables owner requests in configured channels. Groups expand to whole providers, so `--only replies` also includes the GitLab, Slack and Amadan watchers. For a smaller install, name just the providers you use. The shared reply hook skips other services and their credential lookups, including for saved waits.

Each [role preset](packages/reply-waiter/README.md#role-presets) selects providers with at least one event set to `wake` or `batch`. It saves the preset in the shared `profile.json` and keeps your overrides. All current profiles include replies. Use `--only` alone to limit replies to specific providers.

The installer copies all files and merges the selected hooks into the tool's settings. For opencode it saves the list in the plugin folder. Repeating a selection adds no duplicates. On a fresh install, the tool you install for a provider gets its unowned work until the hooks observe activity. Ties, a provider also installed on Claude Code without activity, and upgrades without history default to Claude Code. Existing `agents` settings take precedence.

Restart Claude Code or review and trust the Codex commands in `/hooks`. opencode needs no restart for a changed provider list. See [feature names and removal](packages/reply-waiter/README.md#install-selected-features) to turn a feature off.

## In action

GitHub [quiet alerts](packages/reply-waiter/README.md#quiet-alerts) group notices into Needs action, FYI and Closed by default. Run `npx @dylans/reply-waiter@latest quiet-report` to see the last day’s counts.

When something the session waits on changes, the hook prints what happened and exits with code 2, which wakes the session with that text.

A Claude Code session finishes its turn and goes idle, with pull request #57 open and its review still to come:

![A Claude Code session idle after its turn](docs/screenshots/claude-code-idle.png)

Sam then requests changes and the checks turn green. With `quiet.digest` disabled, Claude Code shows the following message as "Stop hook feedback".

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
| [`@dylans/reply-waiter`](packages/reply-waiter/README.md) | `packages/reply-waiter` | The Claude Code and Codex hooks, the opencode plugin, the `reply-waiter install` command, and a copy of the engine. Start here. |
| [`@dylans/agent-wake-engine`](packages/reply-waiter/wake-engine/README.md) | `packages/reply-waiter/wake-engine` | The zero-dependency engine the hooks share, for other hook kits to import. |

The engine sits inside the hooks' folder on purpose: every hook imports `./wake-engine/index.mjs`, so the hooks run from a plain copy of that folder.

## How a session wakes up

A hook starts a local Node.js process. The [wake engine](packages/reply-waiter/wake-engine) is a library those processes import. They coordinate through files, so there is no central server to start.

### Watchers and thread replies

```mermaid
flowchart TD
    C["Claude Code"] -->|PostToolUse| T["Threads, Amadan branches<br/>PR and deploy ownership"]
    C -->|Stop| W["GitHub, GitLab, Slack<br/>GlitchTip or Sentry<br/>Granola and deploys<br/>Optional Amadan inbox"]
    T --> L["Wake engine locks and claims"]
    W --> L
    L --> R["Owner or recent activity<br/>One matching session"]
    R -->|Now| A["Claude Code asyncRewake"]
    R -->|Pending or batched| M["Session mailbox"]
    M --> A
    X["Codex"] -->|PostToolUse| T
    X -->|Stop or queue| W
    M -->|Codex Stop| B["Continue the turn"]
    M -->|Codex queue| Q["Queue a message for the owner"]
    O["opencode plugin"] -->|Tool call ends| T
    O -->|Turn ends| W
    M -->|opencode api| Q
```

All three agents follow replies to Amadan discussions. The [Amadan watcher](packages/reply-waiter/README.md#amadan) adds branch activity and an optional assignment inbox.

Watchers share locks and cursors on one machine. Updates go to the session that opened a pull or merge request, pushed a watched branch or started a deploy. For example, after Codex reviews a GitHub PR, new review requests go to one matching Codex session for up to 14 days. A later Claude Code review switches the destination. If no matching session is live, work waits unless you set `fallbackToOtherAgent` to `true`. Folder filters still apply.

A push can hand work to another session of the same tool. A push from a different tool leaves a live owner in place. To redirect a PR or MR immediately, run `npx @dylans/reply-waiter@latest follow <url> [--session <id>]`. See [moving a PR or MR](packages/reply-waiter/README.md#moving-a-pr-or-mr).

Codex uses [queue mode](packages/reply-waiter/README.md#queue-mode) by default. Stop mode keeps the current turn open. opencode always uses a background worker, which sends through `opencode api`.

### How a review poll works

Each host adapter declares the capabilities it can provide. The [feature registry](packages/reply-waiter/review-features.mjs) selects handlers whose requirements the adapter meets and whose settings allow them to run.

```mermaid
flowchart TD
    G["GitHub and GitLab adapters<br/>API capabilities"] --> C["Per-poll read cache by URL"]
    G -->|Fresh head read| B["Bypass the cached result"]
    A["Amadan adapter<br/>CLI and Git capabilities"] --> R["Feature registry"]
    C --> R
    B --> R
    R --> S["GitHub and GitLab<br/>Review CI and holds<br/>Cancellations<br/>Optional auto-rerun<br/>Commit summaries<br/>Readiness notices"]
    R --> H["Host-only features<br/>GitHub review tabs, threads<br/>and merge queue timeline<br/>GitLab issues<br/>Amadan assignments, handoffs,<br/>landings and dependencies"]
    S --> W["Update watcher state<br/>and route notices"]
    H --> W
    W -->|Current session| D["Wake now"]
    W -->|Pending or batched| M["Session mailbox"]
```

Two features can share one GitHub or GitLab read in a poll. For example, review CI and cancellation alerts can use the same check runs. Before retrying a job, the watcher requests the current head with `{ fresh: true }`. That read replaces the cached result. [Automatic retries](packages/reply-waiter/README.md#retry-jobs-automatically) are off by default.

### Peer messages on one machine

```mermaid
flowchart TD
    R["Peer registry<br/>register and list"] --> S["send --to<br/>Name, session ID or folder"]
    S --> G{"Loop guard"}
    G -->|Paused| P["Needs a human turn"]
    G -->|Allowed| M["Recipient mailbox"]
    M --> D["Claude Code or Codex Stop<br/>or immediate codex queue<br/>or opencode api"]
    M -->|--file| F["Local copy and SHA-256<br/>open verifies the hash"]
    M -->|--expect-reply| E["Track the deadline"]
    E -->|send --re| C["Close the request"]
    E -->|Overdue| N["Remind the sender once"]
```

Claude Code registers at `Stop`. Codex registers at `PostToolUse` and `Stop`, and opencode when a tool call or a turn ends. Run `reply-waiter register build` to name a session and `reply-waiter list` to see the bindings. A name follows the latest registration. A folder selects the most recently active session inside it, excluding the sender. Sessions stay eligible for 24 hours after their last hook call.

The sender can attach a file and request a reply in the same message. The recipient gets a preview and can run `reply-waiter open` with the message ID to check the copy. If the deadline passes, the sender's next poll delivers one reminder. A late reply still closes the request.

The loop guard refuses new sends between two sessions that keep replying rapidly. Only a human turn in either session lifts the pause.

Acknowledgements wait for the next message. In batch mode, delivery waits for `Stop`. If `codex queue` or `opencode api` fails, the message returns to the mailbox for the next turn end. Muting peers stops sends and delivery.

See [peer messages](packages/reply-waiter/README.md#peer-messages-sessions-on-one-machine-talk-to-each-other) for addressing and limits, and [Codex setup](packages/reply-waiter/README.md#codex) for its two delivery modes.

## Developing

```bash
npm install
npm test
```

`npm test` runs every test in both packages. They use fake APIs and no network.

### Public API

See the [supported ESM imports](packages/reply-waiter/README.md#public-api) for comparing GitHub review threads, checking the entry point and writing JSON.

### Adding a feature

Work in `packages/reply-waiter`. [Review CI](packages/reply-waiter/review-ci.mjs) is an example of a feature shared by GitHub and GitLab.

1. Expose the required reads in each supported host adapter and declare them in `capabilities`. A missing capability skips the feature. An empty result means the read succeeded.
2. Put `poll(ctx)` in a feature module. Declare `requires` and any `setting` or `enabled` condition. Register it in `review-features.mjs` and have the watcher call it and apply its result.
3. Include the module in `cli.mjs` and the `files` list in `package.json` so the installer copies it from the published package.
4. For GitHub and GitLab settings, edit `scripts/watcher-schema.mjs`. For install groups and role presets, edit `presets.mjs`. Run `node scripts/watcher-config.mjs` to regenerate the defaults, examples and tables in both READMEs. Amadan selects agents in `amadan.json` and uses environment variables for its other options.
5. Add a fixture in `test/poll-parity.test.mjs` for each affected host. Check the notices, saved state and API calls across polls and a restart. Run `npm test` from the repository root. It also checks generated settings and unused exports.

## Releasing

Releases go through [changesets](https://github.com/changesets/changesets), and CI publishes them.

1. With a change that users should hear about, run `npx changeset`, pick the packages it touches and the bump, and write one or two sentences. Commit the file it adds under `.changeset/` with the change. A change under `packages/reply-waiter/wake-engine` ships in both packages, because `@dylans/reply-waiter` carries a copy of the engine, so pick both.
2. On every push to `master`, `.github/workflows/release.yml` runs the tests, then opens or updates a "Version Packages" pull request that bumps the versions and writes each package's `CHANGELOG.md`.
3. Merging that pull request publishes every package whose version changed, through npm trusted publishing (OIDC, so no npm token is stored anywhere) with provenance, then pushes a tag such as `@dylans/agent-wake-engine@0.1.0` and creates a GitHub release from the changelog section.

The workflow has no permissions by default and write access only on the release job, keeps no checkout credentials, pins an exact npm version, and runs the tests before anything publishes.

## License

Apache License 2.0. See [LICENSE](LICENSE).
