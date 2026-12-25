# reply-waiter

Claude Code, Codex and [opencode](#opencode) can wake on [conversation replies](#tokens), [Amadan discussions](#amadan) and [messages from another session](#peer-messages-sessions-on-one-machine-talk-to-each-other). The separate [Living Spec kit](#living-spec-waiters) supports answers on Claude Code and Codex, and task assignments on Claude Code.

All three use [the same rules](#watcher-routing) to route watcher updates to one session.

- [GitHub](#github-feedback-on-your-prs-and-prs-to-review) and [GitLab](#gitlab-merge-requests-issues-and-pipelines-in-projects-you-work-on) reviews, feedback and CI
- [Slack owner requests](#optional-slack-owner-requests) and [Amadan branches and assignments](#amadan)
- [GlitchTip and Sentry issues](#glitchtip-and-sentry-errors-in-projects-you-work-on) and [deploy status](#deploy-status-deploys-a-session-started)
- [Granola meeting notes](#granola-meeting-notes-that-match-your-filters)

To hold wakes for a while, [snooze them](#snooze-dont-wake-me-for-a-while).

With a GlitchTip or Sentry DSN set, the hooks also send their own crashes there; see [The hooks' own errors](#the-hooks-own-errors-glitchtip-or-sentry).

An agent asks something in a Linear issue or on a Notion page, then ends its turn. Without this, it never hears the reply until you tell it to look. With it, a hook waits in the background. When a person replies in that thread, the agent gets a new turn with the reply in it. The session has to stay open.

Requires Node 22 or later. Tokens are read from macOS Keychain; on other systems, set them as environment variables.

## Codex quick start

Codex defaults to queue mode. A background worker delivers replies through `codex queue` so the session can go idle. Upgrades keep an explicit `REPLY_WAITER_CODEX_MODE`. If your CLI lacks `codex queue` or you want the same turn to wait for a reply, start Codex with `REPLY_WAITER_CODEX_MODE=stop codex`.

With Node 22 or later, run this in a terminal.

```bash
npx @dylans/reply-waiter@latest install --codex
```

Then run `/hooks` in Codex to review and trust the hooks. By default, a fresh install creates `~/.codex/hooks.json`. If the file already exists, it leaves it untouched and prints the entries to merge before you run `/hooks`. Add only missing entries to avoid duplicate wakes.

Use `--dry-run` to preview the install. The hook files go in `~/.codex/hooks/`. Setting `CODEX_HOME` changes the profile directory for both files and settings. Passing `--dir <path>` changes only where the hook files go. See [Codex](#codex) for delivery modes and [Install for Claude Code](#install-for-claude-code) for Claude setup.

## opencode quick start

The plugin needs [opencode](https://opencode.ai) version 2, the `@opencode/cli` package. Version 1 can't run it. With Node 22 or later, run this in a terminal.

```bash
npx @dylans/reply-waiter@latest install --opencode
opencode service restart
```

The restart loads the plugin. Run it while your sessions are idle. The installer changes no settings file. See [opencode](#opencode) for the folder, provider choices and limits.

## How it works

- It runs after each Linear `save_comment` or Notion `notion-create-comment` call, through Claude Code's `asyncRewake`.
- It finds the comment's thread and checks it every 30 seconds through the Linear or Notion API.
- A reply means a newer comment in that thread that the agent didn't post and an app didn't post. The hook keeps a list of every comment the agent posts in the session, so the agent's own follow-ups never count.
- When a poll finds replies, the hook wakes the session once with all qualifying replies in chronological order. If someone answers “Yes” and then “Correction, wait” before the next poll, both appear in that wake. Claude Code receives them through exit code 2.
- The combined reply text has a 3,600-byte budget. Long replies share the available space and end in … when shortened. If an oversized batch exceeds 150 replies, the wake keeps the first and most recent replies and flags the omitted ones. Open the thread for the full text.
- After a reply, the hook keeps the thread and remembers what it delivered. A second reply sent while the agent works arrives at its next hook run, even if the agent has commented again since.
- Reply text arrives quoted, with `> ` before each line and hidden control characters removed, so it can't be mistaken for a notice from the hook.
- It gives up after 24 hours (14 days on Amadan), or when the service refuses five checks in a row with a 403 or 404, and says so. A rate limit doesn't count as a refusal.
- If checks keep failing for another reason, such as an outage or an expired sign-in, it says so at most once a day per service in each session, and keeps trying. An expired sign-in never ends a wait early. Once you renew it in Keychain or the service's CLI, the wait carries on by itself. A new environment variable needs a new session.
- The Slack requests, GlitchTip or Sentry, and Granola watchers follow the same once-a-day rule after three failed checks in a row. Each GlitchTip or Sentry instance counts as its own service.
- One wait per thread per session.
- A reply on a thread whose session has ended goes to the next live session, or to the digest. See [Nothing goes unread](#nothing-goes-unread).

### Nothing goes unread

This holds for every thread the hook watches: Linear, Notion, Figma, Slack, Discord, Gmail, Google Calendar, Google Docs, Sheets and Slides, GitLab, Amadan, Jira and Confluence.

- Each wait is written down (`watch-<session>-<service>-<thread>.json` next to its `wait-….lock`). When the waiter process behind a wait is gone, the session that started it picks the wait up again at its next hook run. Once that session has also been quiet for 30 minutes, which is what happens when it has ended, the next hook run in any live session takes the wait over, polls the thread with that machine's token, and wakes its own session on a reply, saying the thread belonged to a session that ended or went quiet. A wait is taken over by exactly one session, and only while it lasts.
- A reply that wakes a session is kept until that session runs a hook again, which is how the hook knows it was read. The `Stop` entry for `reply-waiter.mjs` in `settings.example.json` does that at the end of every turn, so keep it. If 30 minutes pass and the session hasn't been seen, the next live session to run the hook gets the reply instead, once.
- A deploy result is handed over the same way. See [Deploy status](#deploy-status-deploys-a-session-started).
- If a session ends while it waits, its waiter stops and keeps the thread. When you resume that session, replies that came in the meantime arrive at the end of its first turn, unless another session has taken them over.
- A reply no session picked up within a day (14 days on Amadan) goes into the digest instead of waking anyone: `node ~/.claude/hooks/reply-waiter.mjs digest` (or `github-watcher.mjs digest`, which reads the same file) prints the last week.
- A wait that runs through a Wake server is taken over only by a session on a machine with that service's token.

## Install for Claude Code

With Node 22 or later, run this in a terminal.

```bash
npx @dylans/reply-waiter@latest install
```

It copies the hooks and the `wake-engine` folder to `~/.claude/hooks` (`--dir <path>` for another folder, `--dry-run` to see what it would copy) and prints the `hooks` block for your settings. By default you merge the block into `~/.claude/settings.json` yourself. [Select features](#install-selected-features) to have the installer merge them for you.

Or copy the files by hand from `packages/reply-waiter` in a checkout:

```bash
mkdir -p ~/.claude/hooks
cp *.mjs ~/.claude/hooks/
cp -R wake-engine ~/.claude/hooks/
```

Every hook imports the shared engine from `./wake-engine/index.mjs` next to it, so copy that folder wherever the hooks go. See [The wake engine](#the-wake-engine).

Merge the `hooks` block from `settings.example.json` into `~/.claude/settings.json`, then restart Claude Code. For Codex, see [Codex](#codex).

## Install selected features

Use `--only` with provider names, fixed groups or both. Use `--profile` for a [role preset](#role-presets). With both options, the installer adds the combined selection once. It writes hooks directly to `~/.claude/settings.json` or, with `--codex`, to `~/.codex/hooks.json`. With `--opencode` it saves the provider list in the plugin folder. Codex respects `CODEX_HOME`. Preview the files, preset and hook changes with `--dry-run`. The preview writes nothing and omits unrelated settings.

```bash
npx @dylans/reply-waiter@latest install --only reviews,google,slack --dry-run
npx @dylans/reply-waiter@latest install --only reviews,google,slack
npx @dylans/reply-waiter@latest install --codex --profile product --only ops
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

A profile selects each provider with at least one event set to `wake` or `batch`. It updates the shared preset in `~/.config/reply-waiter/profile.json` (or `REPLY_WAITER_PROFILE`) for every agent. Your overrides, repositories and review authors stay in place. Every current profile enables replies. To limit replies to specific providers, use `--only` alone. Adding a provider leaves its event modes alone. For example, `--profile engineer --only meetings` installs Granola, but the engineer preset keeps meeting notifications off until you override `meeting`.

All hook files are copied. Only the selected features get new entries. Credentials, service settings and [watcher routing](#watcher-routing) still apply. Restart Claude Code and check `/hooks`, or review and trust the new commands in Codex with `/hooks`. opencode needs no restart for a changed provider list.

Rerun with another list to add providers. Shared commands gain the new names once. A full install stays enabled. If you customized the Codex tool matcher, add any new tool patterns to it yourself. The installer preserves custom matchers. To remove a feature, edit the profile's `hooks` object. Remove its dedicated commands under `Stop` and `PostToolUse`, and remove its name from each shared `--only` list. Delete the command when the list becomes empty. For `peers`, also remove the `peer-messages.mjs human` entry under `UserPromptSubmit`. To replace a full install with a smaller selection, remove the reply-waiter entries first, keep other hooks, then run `install --only` with the features you want. For opencode, edit the list in [`providers.json`](#opencode) instead.

## Local credential proxy

This optional macOS process signs in to services on behalf of the installed hooks. Leave `REPLY_WAITER_PROXY` unset for the existing direct connections. No token migration is needed if the services already use Keychain or the supported CLI sign-ins.

1. Install or update each agent's hooks. Remove provider token variables from the environment that launches your agents and hooks. A process inherits exported variables before any hook code runs.
2. Start one proxy for your login. All your agents use it.

   ```bash
   npx @dylans/reply-waiter@latest proxy start
   npx @dylans/reply-waiter@latest proxy status
   ```

3. Set `REPLY_WAITER_PROXY=1` in the hook environment and restart the agent. A missing secret, stopped proxy or denied host fails the request. The hook never retries it with direct credentials.
4. To switch back, unset the variable, restart the agent and run `npx @dylans/reply-waiter@latest proxy stop`. Restart the proxy after updating the hooks to load the new code.

The same commands work with an installed CLI such as `node ~/.codex/hooks/cli.mjs proxy status`. For automatic startup at the next macOS login, add `--proxy-login` to **one** install command, such as `install --codex --proxy-login`. Preview it with `--dry-run`. The [LaunchAgent](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/CreatingLaunchdJobs.html) points to that hook directory. To prevent startup at later logins, remove `~/Library/LaunchAgents/com.reply-waiter.credential-proxy.plist`. A regular install leaves login items alone.

### Services and limits

- GitHub.com and GitLab.com support watches, claims and deployment reads. The proxy uses the [Keychain items](#tokens) below or the installed CLI sign-in. With `ghUser`, it asks [GitHub CLI for that account](https://cli.github.com/manual/gh_auth_token). A missing named account fails the request. The proxy looks for the CLIs on the system path and in the standard Homebrew locations.
- Slack, Linear, Notion, Figma, Atlassian Cloud, Google, Microsoft and Granola use the existing Keychain items. The proxy refreshes Google and Microsoft access tokens. SharePoint and Atlassian site URLs must use their cloud domains.
- For Sentry and GlitchTip, set each instance's `url` in `~/.config/reply-waiter/sentry.json`. Give each instance a unique name and its own `reply-waiter-<instance>` Keychain item. Hook error reports use the endpoint and key from `reply-waiter-sentry-dsn`. Its origin must match a configured instance or a hosted Sentry ingestion endpoint.
- For self-hosted GitLab, set `host` on a project in `~/.config/reply-waiter/gitlab.json` or a GitLab target in `~/.config/reply-waiter/deploy.json`. A bare host implies HTTPS. Store the token in a separate Keychain item named `reply-waiter-gitlab:<origin>`, for example `reply-waiter-gitlab:https://code.example.com:8443`. Custom origins never use the GitLab.com token or a `glab` fallback.
- Discord and deployment providers requiring other tokens need direct mode. Thread and issue watchers poll instead of using a custom Wake server. Amadan continues to use its own CLI sign-in.

Run `npx @dylans/reply-waiter@latest proxy status` to see the custom origins the running proxy allows. It reads the files at startup and picks up edits and removals on the next request. An origin includes the scheme, exact hostname and port. Use HTTPS except for `http://localhost`. Wildcards, embedded credentials, paths, query strings and fragments are rejected. A listed origin still needs its credential in Keychain.

### Security limits

The proxy listens on an ephemeral port on `127.0.0.1`. A random secret in `~/.config/reply-waiter/proxy/secret` (mode `0600`) authenticates requests and responses. The proxy rejects stale or repeated requests, checks each service's origin and operation, and refuses [redirects](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html). It drops caller authentication headers and returns status codes for provider errors. Raw hook input logging is disabled in proxy mode.

Anyone who can read the local secret can request allowed operations. Keep other processes running under your account in mind. The proxy can use the access your tokens grant, including review claims and job retries. Give each token only the permissions you need.

## Tokens

Read-only tokens suffice for watching. [Automatic job retries](#retry-jobs-automatically) require write access. Keep tokens in macOS Keychain. In direct mode, the hook reads Keychain when the environment has no value. In [proxy mode](#local-credential-proxy), the proxy ignores environment overrides.

| Service | Keychain item (`-s`) | Environment override | Where to make it |
|---|---|---|---|
| Linear | `reply-waiter-linear` | `LINEAR_API_KEY` | Linear → Settings → Security & access → Personal API keys. Name it `Claude reply waiter (<your machine>)` and pick read-only access if offered. |
| Notion | `reply-waiter-notion` | `NOTION_TOKEN` | notion.so/profile/integrations → new internal integration with **Read content** and **Read comments**. Name it `Claude reply waiter (<your machine>)`. If a page's replies never arrive, add the integration to that page through ••• → Connections. |
| GitLab | `reply-waiter-gitlab` | `GITLAB_TOKEN` | Usually nothing: when neither is set, the hook uses `glab`'s own sign-in (`glab auth login`). For a separate read-only token: gitlab.com → Preferences → Access tokens → personal access token with **read_api** only, named `Claude reply waiter (<your machine>)`. |
| Figma | `reply-waiter-figma` | `FIGMA_TOKEN` | figma.com → Settings → Security → Personal access tokens, with **file_comments:read** only. Name it `Claude reply waiter (<your machine>)`. |
| Slack | `reply-waiter-slack` | `SLACK_TOKEN` | api.slack.com/apps → your app → OAuth & Permissions → a **user** token (`xoxp-`) with `channels:history`, `groups:history`, `im:history` and `mpim:history`. Your workspace may need an admin to approve the app. |
| Gmail, Google Calendar, and Docs, Sheets and Slides comments | `reply-waiter-google` | `GOOGLE_REPLY_WAITER` | Google Cloud console → APIs & Services: enable the Gmail API, Google Calendar API and Google Drive API, then Credentials → Create OAuth client ID → **Desktop app**, and download its JSON. Run `node google-sign-in.mjs ~/Downloads/client_secret_….json` once; it opens Google's consent page for read-only Gmail metadata, Calendar events and Drive, and saves the result in Keychain with the scopes Google granted. A Workspace admin may have to allow the client. |
| Jira and Confluence | `reply-waiter-atlassian` | `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN` | id.atlassian.com/manage-profile/security/api-tokens → Create API token, named `Claude reply waiter (<your machine>)`. The hook signs in with your Atlassian email and that token, so the Keychain item holds both as `you@example.com:<token>`. Use **Create API token**, not the scoped kind: a scoped token answers only through `api.atlassian.com`, which the hook reaches only when the tool gave a cloud id. |
| Discord | `reply-waiter-discord` | `DISCORD_BOT_TOKEN` | discord.com/developers/applications → your app → Bot → Reset Token, and turn on **Message Content Intent** on the same page. Invite the bot to the server with **View Channels** and **Read Message History**, and make sure it can see the channels and private threads the agent posts in. |
| Microsoft Teams, Outlook and SharePoint | `reply-waiter-microsoft` | `MICROSOFT_REPLY_WAITER` | Your own Microsoft Entra app, signed in once with `node microsoft-sign-in.mjs`. See [Microsoft Teams, Outlook and SharePoint](#microsoft-teams-outlook-and-sharepoint). Many organizations need an admin to approve the app. |
| Amadan | none | `AMADAN_HUB` picks the hub | Nothing extra: the hook runs the `amadan` CLI, which uses the agent's own sign-in (`amadan agent connect`) or yours (`amadan auth login`). See [Amadan](#amadan). |
| GitHub | `reply-waiter-github` | `GITHUB_TOKEN` or `GH_TOKEN` for review claims | Use `gh auth login` for the watcher or configure the proxy. |

Save a token by copying it, then running this in a terminal (it reads the clipboard and clears it, so the token never appears in shell history):

```bash
security add-generic-password -U -a "$USER" -s reply-waiter-linear -l "LINEAR_API_KEY (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-notion -l "NOTION_TOKEN (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-gitlab -l "GITLAB_TOKEN (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-figma -l "FIGMA_TOKEN (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-slack -l "SLACK_TOKEN (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-atlassian -l "Atlassian email:token (reply waiter)" -w "you@example.com:$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-discord -l "DISCORD_BOT_TOKEN (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
```

### GitLab

The agent comments with `glab mr note <id> -m …` or `glab issue note <id> -m …` in its shell. The hook runs after every shell command (the `Bash` matcher in `settings.example.json`), leaves at once unless the command was a `glab … note` that printed a note link, and then watches that merge request or issue. A reply in the agent's thread wakes the session as a reply; a new comment elsewhere on the same merge request or issue wakes it as a comment, since GitLab reviewers often comment without replying in the thread. System notes, such as pushed commits, are ignored. Watches, claims and deployment reads send a GitLab token only over HTTPS and only to gitlab.com, a host you set up, or a host `glab` is signed in to. For a self-hosted GitLab, run `glab auth login --hostname <host>`, or set `host` on a project in `~/.config/reply-waiter/gitlab.json` or a GitLab target in `~/.config/reply-waiter/deploy.json`, or set `GITLAB_HOST`. Each self-hosted GitLab uses its own token first: a Keychain item named `reply-waiter-gitlab:<origin>`, then `glab`'s sign-in for that host. A host you set up can also use `GITLAB_TOKEN` or `reply-waiter-gitlab`. For a server without HTTPS, write `http://` in the `host` you set. GitLab threads always poll; they don't go through a Wake server.

On a merge request the waiter also reports, like the GitHub watcher:

- the pipeline turning green after a failed or pending one, once per head, on your own merge requests (`green`). This reads the merge request itself, one more API call per check, plus one `/user` call per waiter to know which merge requests are yours;
- a discussion resolved or unresolved since the last check (`thread`): every discussion on your own merge requests, and only your own discussion on someone else's. GitLab's discussions API already carries each note's resolved state, so this costs no extra call and has no option.

Without a profile, `green` wakes the session and `thread` waits for the end of the turn (the `Stop` entry delivers it), or 30 minutes at most. With a profile, the preset or your overrides decide, `off` goes into the digest, and a wake ends with a `node ~/.claude/hooks/reply-waiter.mjs mute <kind>` line. Replies themselves always wake. After a `green` or `thread` wake the merge request stays watched: the next hook run picks the wait up again.

### Amadan

[Amadan](https://amadan.net/docs) keeps discussions, review requests and CI on a branch. Claude Code, Codex and opencode follow replies to posts the agent makes with the `amadan` CLI. Sign in with `amadan agent connect` or `amadan auth login`. The waiter reads the discussion on the hub where the agent posted.

| The agent runs | The hook watches |
|---|---|
| `amadan discuss reply <ns>/<repo> <id> …` | that discussion |
| `amadan discuss new <ns>/<repo> …` | the new discussion |
| `amadan discuss verdict <ns>/<repo> <id> pending` (asking for another look) | that review |
| `amadan branch review-request <ns>/<repo> <branch> …` | the review discussion, plus branch discussions, verdicts and CI when the watcher is enabled |

The hook starts a watch when the CLI confirms the post (`Replied to discussion 7.`, `Review 12 requested on fix-login …`). Without `<ns>/<repo>` in the command it uses the checkout's default repo (`amadan repo default`). Reading a discussion with `amadan discuss show` does not start a watch. Amadan's separate `amadan pr reply` threads are not covered.

Codex delivers new replies together through [queue mode](#queue-mode) or at the end of the turn in Stop mode. opencode delivers them through its background worker. A post tagged with the same agent session ID cannot wake that session.

Set `REPLY_WAITER_AMADAN_INBOX` for assignments. A read-only dry run against a live inbox verified assignments, branch handoffs and dependencies.

- A reply in a watched discussion, or a new reply or discussion on a watched branch (`reply`). Tasks are discussions too, but a new task is not a reply.
- A review verdict on the branch, approved or changes requested (`feedback`).
- CI on the branch tip failing, once per commit (`attention`), and CI passing after a failed or pending run, once per commit (`green`).

A branch watch also reports a merge or closure once (`closed`) and ends. For a checkout whose HTTP(S) origin matches the hub and repository, the hook remembers the remote tip and checks whether it is an ancestor of the remote default branch. Set `REPLY_WAITER_AMADAN_TARGET` to override the target. Git fetches missing objects into a separate bare repository at `~/.cache/reply-waiter/amadan/<host>/<namespace>/<repo>.git`. The checkout supplies the origin URL only for Git lookups. If the watched branch disappears without a reachable tip, it looks for the `Squashed from <branch> into <target>` line that `amadan branch merge -squash` writes, in commits since the branch left the target, and reports a squash merge. Without that line, the notice says closed or abandoned. Without a matching checkout, the watcher can recognize a missing branch after verifying repository access, but cannot establish ancestry.

These options are off until set in the hook environment. The first poll establishes a baseline. Later changes are deduplicated on disk.

| Setting | Effect |
| --- | --- |
| `REPLY_WAITER_AMADAN_SQUASH=1` | Also report a squash merge while the branch still exists, from a marker in the checkout's `amadan ledger show <branch>` matching the watched tip and target. Its landed commit must be reachable from the target. The watcher never writes the marker. |
| `REPLY_WAITER_AMADAN_INBOX=example/app` | At Stop, watch one repository for assignments, claims and pending branch review requests (`review`). The holder in `claimed_by` is matched against `amadan auth whoami`. The person assigning the work is in `assigned_by`. |
| `REPLY_WAITER_AMADAN_INBOX_UNASSIGNED=1` | Also include pending unassigned branch reviews from other authors in the inbox. |
| `REPLY_WAITER_AMADAN_HANDOFFS=1` | Report changes to state, next, blocked and decided on watched branches (`feedback`). |
| `REPLY_WAITER_AMADAN_DEPENDENCIES=1` | Report open dependencies that close on watched discussions, branch discussions and inbox items you hold (`feedback`). Branch and inbox watches use the repository-wide discussion list so dependencies can cross branches. |

Without a profile, these events wake the session. Presets and overrides can mute or batch them. A reply ends the watch. Verdicts, handoffs, dependency updates and CI leave it active.

Reads go through the CLI's documented commands: `amadan discuss show -json` for a discussion, `amadan discuss list -branch <branch> -state all -json` for a branch, and `amadan ci status -branch <branch>` for CI, whose exit code is the verdict. There is nothing to save in Keychain. Each check of a discussion is one `discuss show`. A branch takes one list, one CI read and one `discuss show` per discussion with new replies, up to ten. When more are waiting, the oldest replies come first and the rest follow at the next checks. When different branches in one repo are watched together, they share one `discuss list -state all` per check.

**Long waits.** Discussions and branches are watched for 14 days from the agent's latest post. The inbox and every other service keep 24 hours. Claude Code ends a waiting hook after its `timeout` (8 days in the example settings), and the next hook run in the session picks the wait up again. A session left open and idle for longer than that hears nothing until its next turn ends or another session takes the wait over.

**When it can't check.** If `amadan` isn't on the hook's PATH, or it is installed but not signed in, the hook says which, how to fix it, and saves the thread so it is watched once that works. It says each once per session. Signing out never ends a wait, and neither does a hub that can't be reached.

**Self-hosted hubs.** When the watch starts, the hook asks `amadan hub` which hub the checkout means, which honors `AMADAN_HUB`, `amadan hub <url>` and the checkout's own setting. Every later read sets `AMADAN_HUB` to that hub, so a watch keeps reading the right server even when another session picks it up. Links in the wake point at the same hub.

**Not covered.** Encrypted (`private_e2ee`) repos: the hub cannot read their discussions or CI, and the CLI has no read path for them yet, so their watches end after five refusals. Releases: the CLI can create, edit, undo and withdraw a release, but has no documented way to list or read one, so nothing wakes on them. Amadan has no deploy concept, so there is no deploy provider.

`security add-generic-password … -w` with no value prompts for the token, but that prompt needs a real terminal; it gets no input from Claude Code's `!` prefix and saves nothing. The Google and Microsoft sign-in scripts save through `security -i`, which reads the token from standard input, so it never appears in the process list.

Check a token without printing it:

```bash
v=$(security find-generic-password -s reply-waiter-linear -w); echo "length ${#v}"; unset v
```

Without a token for a service, the hook notes the comment, says once that the token is missing, and does nothing else.

To revoke, delete the token where you made it, then `security delete-generic-password -s reply-waiter-linear` (or `-notion`).

### Figma

The agent comments through a Figma MCP tool whose name contains `comment` (reads such as `get_comments` are skipped), or with `curl` to `api.figma.com/v1/files/<key>/comments`. The hook watches that comment's thread: replies are comments whose `parent_id` is the thread's first comment. Figma threads always poll.

### Slack

The agent posts through a Slack MCP tool that sends, posts or replies (scheduled messages and drafts are skipped), or with `curl` to `chat.postMessage`. The hook takes the channel and timestamp from the response, or from a message link in it, and watches that thread with `conversations.replies`. Bot messages are ignored. Only replies in the thread wake the session; other messages in the channel never do. Slack threads always poll.

#### Optional Slack owner requests

For Claude Code, enable `slack-watcher.mjs` under `Stop` in `settings.example.json`. Copy `slack.example.json` to `~/.config/reply-waiter/slack.json` and replace the example IDs and folders. Without a configuration and a token the watcher exits.

Use a Slack app **user token** for your own account. Store it in the Keychain service `reply-waiter-slack` or set `SLACK_TOKEN` in the hook environment. The watcher checks your ID with [auth.test](https://docs.slack.dev/reference/methods/auth.test/). The watcher never posts, reacts or downloads files.

- Grant [history access](https://docs.slack.dev/reference/methods/conversations.history/) for the conversations you choose. Use `channels:history` for public channels, `groups:history` for private channels and `im:history` for direct messages. `users:read` is optional for looking up user IDs. You can also copy your member ID from your Slack profile.
- Set `ownerUserId` to that member ID and `channels` to a list of conversation IDs. Every new text message you send there counts as a request. Choose dedicated channels to avoid treating ordinary conversation as work.
- Set `includeDMs` to `true` for your conversation with yourself. Set `selfDM` to its `D…` ID or grant `im:read` for [automatic discovery](https://docs.slack.dev/reference/methods/conversations.list/). Automatic discovery selects only your self-DM. Use `"channels": []` to watch just that DM.
- Set `folder` to the default working folder. Override it in `folders` by channel ID or with `self` for the self-DM. The newest active session inside the matching folder polls that channel. A channel needs a folder before the watcher will run.
- `maxRequestAgeHours` defaults to 24. Use a positive number such as `0.5` for 30 minutes. After a pause, the watcher skips older requests, advances the cursor and reports one count per affected channel and poll through the error reporter. Skipped requests never wake a session. Each delivered request shows its local posting date, time and time zone.
- A missing config leaves the watcher off. Invalid settings are reported through the error reporter and the hook exits without contacting Slack.
- `pollSeconds` defaults to 120. The first successful poll per channel records a baseline without waking anyone. Later polls use [channel history](https://docs.slack.dev/reference/methods/conversations.history/) and [thread replies](https://docs.slack.dev/reference/methods/conversations.replies/). The watcher checks for new replies on parent messages from the last 24 hours. Start a new message for older threads. Busy channels may take multiple API pages per poll. A 429 pauses polling for Slack’s [Retry-After interval](https://docs.slack.dev/apis/web-api/rate-limits/).

Only text authored by the configured owner can wake a session. Bot and app messages are ignored. A thread parent, preceding replies from others and file names are quoted as data. A file alone never wakes a session. The watcher stores cursors and session routing under `~/.cache/reply-waiter` without saving message bodies or tokens.

### Jira and Confluence

The agent comments through an Atlassian MCP tool that adds, creates or replies to a comment (such as `addCommentToJiraIssue`, `addOrEditJiraIssueComment`, `createConfluenceFooterComment` or `jira_add_comment`; edits and reads are skipped), or with `curl` or `fetch` posting to `/rest/api/3/issue/<KEY>/comment` or `/wiki/api/v2/footer-comments` (or `inline-comments`). The site comes from the posted comment's `self` link, its `_links.base`, the request URL, or the tool's `cloudId` (a site URL, or a cloud id read through `api.atlassian.com/ex/…`). It must be an Atlassian Cloud address: `https://<site>.atlassian.net` or `https://api.atlassian.com`.

- **Jira:** comments aren't threaded, so the hook reads the issue's comments newest first (`GET /rest/api/3/issue/<KEY>/comment?orderBy=-created`) and includes newer comments from people other than the agent. It skips app accounts.
- **Confluence:** the hook reads the replies under the agent's comment, or under the comment it replied to (`GET /wiki/api/v2/footer-comments/<id>/children`, or `inline-comments`), and includes replies from other people. Names come from one `users-bulk` lookup per person. An edit to an older reply doesn't count as a new one. A new top-level comment on the page, instead of a reply, doesn't wake it.

Jira and Confluence always poll; they don't go through a Wake server. Replies are the `reply` kind, so they wake under every preset.

### Discord

The agent posts through a Discord MCP tool that sends, posts or replies (reads, edits, deletes and reactions are skipped), or with `curl` or `fetch` that POSTs to `discord.com/api/v10/channels/<id>/messages`. A thread is a channel in Discord, so a post into a thread works the same way. The hook takes the message and channel ids from the response, or from a message link in it, and reads the channel with `GET /channels/<id>/messages?after=<message id>` every 30 seconds.

What wakes the session, from anyone but the agent and never from a bot:

- a reply to the agent's message (Discord's reply, which points at it);
- a message that mentions the agent's bot or the user that posted the message;
- in a thread channel, any message after the agent's.

Other messages in a regular channel never wake it, so a busy channel stays quiet until someone answers the agent. A thread someone starts on the agent's message is a new channel the hook does not read; a reply or mention in the parent channel still wakes it. The hook asks Discord once per waiter who the bot is and what kind of channel it posted in. On a 429 it waits for Discord's `retry_after` and tries again. Five answers in a row of 403 or 404 end the wait. Its place in the channel is saved, so a new process carries on where the last one stopped. Discord always polls.

The bot needs View Channels and Read Message History in the channel, and the Message Content intent turned on in the developer portal; without the intent, Discord sends an empty text for any message that doesn't mention the bot, so the wake names who answered but not what they said.

### Gmail

The agent sends or replies with a Gmail tool (drafts are skipped). The hook watches that email's thread and lists the senders of new messages from anyone else. The read-only metadata scope does not include message bodies, so the wake names the sender and the agent reads the email itself. Gmail threads always poll.

### Google Calendar

The agent creates an event with guests through a Calendar `create_event` tool. The hook watches the guests' answers and reports accepts, declines and tentative responses with any notes the guests added. The organizer and guests who haven't answered are ignored. Events without guests are not watched.

### Google Docs, Sheets and Slides

The agent comments or replies on a Doc, Sheet or Slides file through a Google Drive, Docs, Sheets, Slides or Workspace MCP tool whose name contains `comment` (reads, lists, resolves and deletes are skipped), or with a `curl` or `fetch` POST to `googleapis.com/drive/v3/files/<id>/comments` or `…/comments/<comment>/replies`. The hook takes the file from the tool's arguments (`document_id`, `spreadsheet_id`, `presentation_id`, `file_id` or a Docs link) and the comment from the response, then reads that one comment with `GET drive/v3/files/<id>/comments/<comment>?includeDeleted=false` every 30 seconds.

It wakes the session on replies from other people in that thread. Resolutions and reopenings include any note the person left. Deleted replies are ignored. Like other replies, these always wake; presets do not apply. Drive comments always poll.

Reading comments needs `drive.readonly`. `drive.file` reaches only files this sign-in created or opened, and `drive.metadata.readonly` does not cover comments, so neither works for a file the agent commented on through another connector. Google lists `drive.readonly` as a restricted scope, as it does `gmail.metadata`, so the same Desktop client works. If the client's consent screen is in Testing mode, Google expires its refresh tokens after 7 days; sign in again when the waiter stops answering.

If your saved Google sign-in predates Drive comments, or you unchecked Drive on the consent page, the hook says once per session that it needs a new sign-in and watches nothing. Run `node google-sign-in.mjs <client_secret.json>` again after enabling the Google Drive API; Gmail and Calendar keep working with the old sign-in until then.

The claude.ai Gmail and Calendar connectors keep their sign-in on claude.ai, where a local hook can't reach it, so the waiter needs its own Google sign-in above.

### Microsoft Teams, Outlook and SharePoint

The agent posts a Teams channel message, replies in a channel thread, posts in a chat, or sends or replies to an email through Microsoft Graph: with a Microsoft 365, Outlook or Teams MCP tool that sends, posts, replies or forwards (drafts, reads and searches are skipped), or with `curl` to `graph.microsoft.com`. The hook watches and polls every 30 seconds:

| The agent called | The hook reads | It wakes on |
|---|---|---|
| `POST /teams/{team}/channels/{channel}/messages`, or `…/messages/{id}/replies` | `GET /teams/{team}/channels/{channel}/messages/{root}/replies` | new replies in that thread from anyone but you |
| `POST /chats/{chat}/messages` | `GET /chats/{chat}/messages`, newest first, until it reaches the agent's message | new chat messages after the agent's from anyone but you |
| `POST /me/sendMail` | Sent Items for that subject, to find the conversation, then `GET /me/messages?$filter=conversationId eq '…'` | new emails in the conversation from anyone but you |
| `POST /me/messages/{id}/reply`, `replyAll` or `forward` | that email's conversation, as above | the same |

`sendMail` answers with no body, so for a new email the hook finds the conversation by the subject in Sent Items, sent in the last few minutes. Mail is read with `Mail.ReadBasic`, which leaves out message bodies, so an Outlook wake names the sender and subject and the agent reads the email itself. Teams and Outlook always poll; Graph change notifications through a Wake server can come later.

#### SharePoint page comments

The agent comments on a modern SharePoint page, or replies to a comment, with `curl` to the page's SharePoint REST comments path, `POST https://<tenant>.sharepoint.com/sites/<site>/_api/web/lists(…)/items(<id>)/Comments` or `…/Comments(<id>)/replies`, or with a SharePoint MCP tool that comments or replies and names that path in its arguments or response. The hook reads `GET …/Comments(<root>)/replies` every 30 seconds and includes replies the agent didn't post. SharePoint has one level of replies, so the thread is the top-level comment.

This REST path is the one SharePoint's own pages use, but Microsoft Learn doesn't document it, and Microsoft Graph has no page comments API. It could change without notice.

SharePoint REST needs a token for the tenant's SharePoint, not for Graph. The waiter gets one from the same refresh token, asking for `https://<tenant>.sharepoint.com/AllSites.Read`. If your sign-in has no consent for that, the hook says so once and watches nothing.

Not supported: comments in Word, Excel and PowerPoint files, in SharePoint or OneDrive. Microsoft documents no API for Word or PowerPoint comments. Graph's Excel workbook comments API only lists comments and replies with the read-write `Files.ReadWrite` scope, which this read-only waiter doesn't ask for.

#### Register the app (once)

1. Go to the Microsoft Entra admin center (entra.microsoft.com) → App registrations → New registration. Name it `Claude reply waiter`, pick **Accounts in this organizational directory only**, and leave the redirect URI empty.
2. Under Authentication, turn on **Allow public client flows**. The waiter signs in with the device code flow and keeps no client secret.
3. Under API permissions → Add a permission → Microsoft Graph → Delegated permissions, add `ChannelMessage.Read.All`, `Chat.Read`, `Mail.ReadBasic`, `User.Read` and `offline_access`. `Mail.Read` works in place of `Mail.ReadBasic` if your tenant already grants it, but the waiter only asks for `Mail.ReadBasic`.
4. `ChannelMessage.Read.All` always needs admin consent, and many organizations block user consent for every scope. Ask an admin to **Grant admin consent** on the API permissions page, or the sign-in below stops at "Need admin approval". The sign-in asks for every scope at once, so without that consent it gets none of them.
5. For SharePoint page comments, also add **SharePoint** → Delegated permissions → `AllSites.Read` on the same page. It is the narrowest SharePoint permission that reads page comments.
6. Copy the **Application (client) ID** and the **Directory (tenant) ID** from the Overview page.

#### Sign in (once)

Give the waiter the app's ids in one of three ways, then run the sign-in from the hooks folder:

```bash
mkdir -p ~/.config/reply-waiter
cp microsoft.example.json ~/.config/reply-waiter/microsoft.json
node ~/.claude/hooks/microsoft-sign-in.mjs
```

Edit `~/.config/reply-waiter/microsoft.json` with your client id and tenant id first, or set `MICROSOFT_CLIENT_ID` and `MICROSOFT_TENANT`, or pass `--client-id <id> --tenant <id>`. Without a tenant it uses `organizations`, which takes any work or school account; personal Microsoft accounts can't read Teams through Graph. The command prints a code and a link; open the link on any device, enter the code and sign in. For SharePoint, add `--sharepoint acme.sharepoint.com` (or `MICROSOFT_SHAREPOINT_HOST`, or `"sharepointHost"` in the config file): after the first code it prints a second one, which asks for `AllSites.Read` on that SharePoint. It saves the app id, tenant and refresh token in Keychain as `reply-waiter-microsoft`. Each refresh returns a new refresh token, and the waiter writes it back to that Keychain item, so the sign-in keeps working as long as a hook runs at least once every 90 days. To use an environment variable instead, put the same JSON (`{"client_id": "…", "tenant": "…", "refresh_token": "…"}`) in `MICROSOFT_REPLY_WAITER`; the waiter then never writes to Keychain, and the token stops working 90 days after you made it.

To revoke, remove the app at myapps.microsoft.com (or an admin removes it in Entra), then `security delete-generic-password -s reply-waiter-microsoft`.

## Codex

Codex runs in [queue mode](#queue-mode) by default. The hook reads the mode from its environment on every invocation. An upgrade leaves existing settings alone. Unset the variable or set it to `queue` to switch back from Stop mode.

### Stop mode

Use `REPLY_WAITER_CODEX_MODE=stop` to wait for a reply within the current turn. The older value `block` also works.

- After a supported post, such as a Linear comment or an [Amadan discussion reply](#amadan), `PostToolUse` runs `codex-reply-waiter.mjs post` to record the thread.
- When the turn ends (`Stop`), `codex-reply-waiter.mjs stop` checks those threads every 30 seconds. On a reply, it returns `{"decision": "block", "reason": …}`, which makes Codex continue the turn with the reply as its next prompt.
- While it waits, the session looks busy. Interrupt it to type something else; the next turn's end waits again.
- It waits up to 55 minutes per turn end (`REPLY_WAITER_CODEX_WAIT_SECONDS`, default 3300), under the hook's 3600-second timeout. A thread is dropped a day after the comment.

## Watcher routing

Run `npx @dylans/reply-waiter@latest routing` to see the selected agent, reason and live sessions for each provider and kind of work. Use the same state directory for every agent. They share poll locks, cursors, claims and mailboxes.

You can also run `routing` and [`follow`](#moving-a-pr-or-mr) with the installed CLI. Use `node ~/.claude/hooks/cli.mjs routing` for Claude Code, `node ~/.codex/hooks/cli.mjs routing` for Codex or `node ~/.config/opencode/plugins/reply-waiter/cli.mjs routing` for opencode. If you installed to a custom directory, use the path to its `cli.mjs`. Rerun the package installer to update an older copy.

1. The session that opened a PR or MR, pushed a watched branch, started a deploy or posted to a thread gets its updates. A push can transfer a branch to another session of the same tool. A different tool can take over after the owner has been idle for 24 hours.
2. For unowned work, a watcher's explicit `agents` list wins. Use `["codex"]`, `["claude"]` or `["opencode"]` to pin it, `["claude", "codex"]` to let either of those handle it, or `[]` to pause. Omit the key for automatic routing.
3. Otherwise the most recent action of the same kind for that provider wins for 14 days. For example, approving a GitHub PR from Codex routes the next GitHub review request to Codex. GitLab reviews keep their own history.
4. With no recent action or an exact tie, the provider's install decides. A fresh `install --codex --only github` starts GitHub on Codex. A plain `install`, a provider installed on Claude Code and another agent, or an upgrade without history defaults to Claude Code. Without Claude Code, the agent installed first gets the work.

The hooks recognize successful review submissions, 👀 claims and PR or MR comments, opening a Sentry or GlitchTip issue link, replying in Slack, posting to an Amadan discussion and opening a Granola note. Only actions visible to a supported shell or MCP hook count. A click outside the agent is invisible. The local `usage.json` ledger in `~/.cache/reply-waiter/` (or `REPLY_WAITER_STATE_DIR`) keeps only the latest agent, provider, kind and timestamp for each combination. Expired entries are pruned on access. No message text, titles or URLs go into the ledger.

One matching session gets each event. If the chosen agent is away, the watcher holds the work for it. Existing folder filters, age limits and profile settings still apply. To allow another agent to take new work when no matching session is live, set `fallbackToOtherAgent` in that watcher's file under `~/.config/reply-waiter/`. For example, in `github.json`:

```json
{
  "repos": ["example/app"],
  "usageWindowDays": 7,
  "fallbackToOtherAgent": true
}
```

### Codex watchers

Check the hooks with `install --codex --dry-run` and review the installed commands in `/hooks`. Keep one `Stop` and one `PostToolUse` command for reply-waiter. [Selecting providers](#install-selected-features) merges entries for you. When upgrading both tools, refresh both copies and their tool matchers.

In Stop mode the hook waits even without a pending thread when a watcher is active. A thread that already had a reply is checked once at the end of each turn, without holding the turn open. Watchers share the turn budget and poll in parallel. Each hook poll has at most eight seconds, so use [queue mode](#queue-mode) for longer polls. A background poll can take up to five minutes. A failed queue send leaves the message on disk for the next attempt. In hook examples below, use `~/.codex/hooks/` for a default Codex install.

### Queue mode

The default requires a Codex CLI with `codex queue`.

- After a comment, `post` notes the thread and starts one background worker for that session, then returns.
- `Stop` returns at once. The session goes idle as usual.
- `Stop` also starts the worker again if replies are still pending and the worker has stopped, for example after a restart.
- The worker checks the session's threads every 30 seconds for up to a day, and notices sources you turn on or off while it runs. On a reply it runs `codex queue --thread <session_id> --message <reply>`, targeting that session. The message names the service, thread and first reply ID. The thread stays watched for the next reply.
- Every reply ID in the batch is remembered for deduplication. Exit code 0 counts as queued even with a warning. A queue that fails keeps the thread watched and is tried again.
- `REPLY_WAITER_CODEX_RESUME=1` adds `--resume`, for sessions that aren't loaded; it needs a Codex CLI that has that flag. `REPLY_WAITER_CODEX_BIN` overrides the `codex` path.

Codex's own `async` hooks aren't used for this: their output waits for the next user turn and never starts one.

### Manual Codex installation

For the [one-command install](#codex-quick-start), use the instructions above. To copy the hooks by hand, run these commands from `packages/reply-waiter` in a checkout.

```bash
mkdir -p ~/.codex/hooks
cp *.mjs ~/.codex/hooks/
cp -R wake-engine ~/.codex/hooks/
```

Merge `codex-hooks.example.json` into `~/.codex/hooks.json`, then run `/hooks` in Codex to review and trust them; Codex skips hooks it hasn't trusted. Tokens are the same Keychain items as above.

## opencode

The plugin needs opencode version 2, the `@opencode/cli` package. It runs the same background worker as Codex's queue mode. A reply arrives in the session that posted the comment. A busy session answers it right after its current reply.

| Step | What runs |
|---|---|
| A shell command or MCP tool call finishes | The plugin records threads, PRs, MRs and deploys, and starts the worker if something needs watching. The session waits for this after a shell command, for up to 30 seconds. |
| A turn ends | The plugin starts the worker for the watchers you installed. |
| You send a prompt | A paused [peer message](#peer-messages-sessions-on-one-machine-talk-to-each-other) loop resumes. |
| Something arrives | The worker runs `opencode api post /api/session/<id>/synthetic` with the message. A send that fails is kept and tried again. |

- **Where it goes.** The files go in `~/.config/opencode/plugins/reply-waiter/`, where opencode loads plugins on its own. `OPENCODE_CONFIG_DIR` and `XDG_CONFIG_HOME` move it. With `--dir <path>`, add that folder to `"plugins"` in `opencode.json`; the installer prints the line.
- **Choosing providers.** `install --opencode --only linear,github` saves the list in `providers.json` in that folder. Rerun with other names to add them. Remove a name from the file to turn that provider off. The plugin reads the file each time, so no restart is needed. With no file, every provider is on. A file it can't read turns everything off, and [`doctor`](#doctor-find-out-why-nothing-wakes-you) says so.
- **Removing it.** Delete the `reply-waiter` folder and run `opencode service restart`.
- **Tokens and settings.** Both are the same as for the other agents. The shared opencode server runs the plugin and keeps the environment it was started with. After you change a variable such as `LINEAR_API_KEY` or `REPLY_WAITER_PROXY`, run `opencode service restart` from a shell that has it.
- **Closed windows.** A reply can wake a session whose window you closed, because the server keeps running. If the server is stopped, `opencode api` starts it.
- **Subagents.** Work a subagent does wakes the session that started it.
- **Private servers.** The plugin turns itself off on a server that isn't the shared one, such as `opencode serve --port 4096` or a standalone session, because a reply would go to the wrong server. For a server with a fixed address, set `REPLY_WAITER_OPENCODE_SERVER=http://127.0.0.1:4096` in its environment, and `OPENCODE_PASSWORD` if it has one. Sessions on such a server get peer messages at the end of a turn.
- **Another binary.** `REPLY_WAITER_OPENCODE_BIN` overrides the `opencode` path.

The message is an argument of the `opencode api` command, as it is with `codex queue`, so other programs you run on the machine can see it in the process list for a moment.

## Living Spec waiters

The [Living Spec write-back kit](https://github.com/livingspec/mcp-writeback-kit) provides separate hooks. Use `AskQuestion` when the agent needs an answer. The answer waiter follows that question by ID. Ordinary page and task comments do not wake a session.

Run the matching command from the kit and follow its hook setup instructions.

| Agent | Command | What wakes the session |
|---|---|---|
| Claude Code | `node install.mjs answer-waiter assignment-waiter` | An answer to an agent question or a task assignment |
| Codex | `node install.mjs --codex agent-hooks codex-answer-waiter` | An answer to an agent question at turn end |

## GitHub: feedback on your PRs and PRs to review

`github-watcher.mjs` checks GitHub every 5 minutes with your `gh` sign-in. No extra token. It wakes the session when:

- someone reviews or comments on one of your open pull requests, summed up per person, with the head they reviewed and the review's summary line ("sam: approved, 2 inline, 1 comment at 1a2b3c4d5e ("Looks good apart from the retry.")");
- one of your open pull requests has a merge conflict, a failing check or a check waiting for maintainer approval. Commit statuses count as checks. The watcher links to checks awaiting approval and reports changes to the list of issues on each head.
- an approval on one of your pull requests is dismissed, or the pull request is removed from the merge queue;
- one of your pull requests is merged or closed without merging;
- the checks on one of your pull requests all pass after an earlier check saw a failing or pending run, once per head;
- the title or description of one of your pull requests changes without a new commit;
- three GitHub checks in a row fail, once until a check succeeds, because no other notice can arrive while they do;
- one pull request fails to load in three checks in a row, once. The others keep working, and its missed updates arrive when it loads again;
- `gh` is missing or signed out, once until a check succeeds. The watcher stops, and tries again after the session's next turn. Any other failure, including one on the first check, is retried at the next poll;
- with `watchReviewThreads` on, a review thread on one of your pull requests is resolved or unresolved since the last check. This reads GitHub's GraphQL `reviewThreads`, one extra `gh api graphql` call per pull request, so it is off by default;
- a teammate opens a pull request, or pushes new commits after your last review, so the agent can review it (for example with a review skill such as `/pr-combo`). The watcher counts new commits separately from merges of the base branch. Drafts and the authors you list are skipped, and each head is reported once.

The first check looks back 24 hours (`firstRunLookbackHours`): it reports feedback on your pull requests from that window, and only the teammates' pull requests opened or pushed in it, so an old backlog doesn't wake you.

GitHub can timestamp two comments to the same second. The watcher remembers which feedback IDs it saw at the latest timestamp, so a later poll can deliver the second comment even if the text matches. On upgrade from a timestamp-only cursor, it silently records the IDs already present at that second.

### Quiet alerts

By default, each agent gets one GitHub message for notices due together. It groups each PR on one line per section. **Needs action** lists reviews, feedback and failing checks. **FYI** includes edits and passing checks. **Closed** lists merged or closed PRs. Routing, review policies and event cursors still apply.

Set any of these switches to `false` under `quiet` in `~/.config/reply-waiter/github.json`. Omitted switches stay on.

| Switch | What it suppresses |
| --- | --- |
| `selfCaused` | Matching pushes, title or description edits, comments, reviews and rerun requests by the receiving session and GitHub login in the preceding five minutes. A later check failure still arrives. |
| `mergeOnly` | Base merges since your review when GitHub confirms that the PR file patches are unchanged. If the comparison is incomplete, you still get the alert. |
| `botComments` | Automated comments, including link previews and coverage summaries. Put reviewer logins in `reviewBots` to keep their findings, questions and approval changes. This includes `readyReviewer` automatically. Explicit ignores still apply. |
| `respectStance` | Reminders after you comment, approve or leave a holding note such as “Waiting for CI” on the watched head. Include the short commit SHA in a note to identify its head. A new head or a fresh request for your review can wake you again. |
| `digest` | Separate sections per event type and exact repeats during the same local day. Distinct comments keep their IDs even if the text matches. |
| `repeatCap` | Another wake for the same reason on a head. On later days a repeat can appear in FYI alongside a fresh notice. A check that fails again after a rerun still arrives. |

For the previous reminder cadence, set both `digest` and `repeatCap` to `false`. To measure the effect, run `node ~/.claude/hooks/cli.mjs quiet-report --since 24h` or use the CLI in your Codex hooks or opencode plugin folder. The report counts sent notices, wake messages, extra notices batched into those messages and suppressions by rule. It covers the last 24 hours by default. Use `m`, `h` or `d` for up to 30 days. The local report stores counts and fingerprints, without comment bodies or shell commands.

### Merge queue removals

For each new removal, the watcher looks up the exact commit GitHub recorded on the queue event. When checks failed, the wake names failed, timed-out or cancelled checks and links their runs. It can also name other pull requests in the batch and show when the same check already failed without your change. A shared failure alone cannot identify the change that caused it. The wake reports unknown attribution in that case.

The watcher makes at most three extra calls per new removal. It looks for checks near the removal time and uses one page of up to 100 merge-group runs from the preceding six hours to match queue branches against commit ancestry. Busy queues can leave batch membership incomplete. If a lookup fails, the watcher reports the error once and keeps the original removal notice.

### Routing: each pull request wakes the session that opened it

Several sessions often work in one repository at once. Each of your pull requests wakes the session that opened it, not whichever session happened to start the watcher:

- When a session runs `gh pr create`, or runs a publish script (such as `./publish.sh` or `npm run publish:docs`) that prints a pull request URL, the `post` hook records a claim: that pull request belongs to that session.
- The watcher routes feedback, failing checks, conflicts and closures on a claimed pull request to its claimant. Teammates' pull requests to review, and your pull requests that no session has claimed, go to the session that started the watcher, as before.
- A session that didn't start the watcher waits for its own events only, and wakes when one arrives. When the polling session wakes or ends, one waiting session takes over polling within 15 seconds. The GitLab, GlitchTip, Sentry and Granola watchers do the same.
- `node ~/.claude/hooks/github-watcher.mjs claim owner/repo#123` hands a pull request to the session that runs it. The previous owner gets a notice when a claim moves.
- Only your own pull requests can be claimed. A claim ends when its pull request merges or closes, or when its session has been idle for a day.

### Moving a PR or MR

Claude Code, Codex and opencode share local routing records. If Claude Code opens a PR and Codex pushes a fix, Claude Code keeps receiving updates. Another Claude Code session can take over by pushing the branch. After 24 hours of inactivity, a push from any agent can take over. The same rule applies to GitLab merge requests, watched Amadan branches and deploys triggered by a branch push. Direct deploy commands stay with the session that ran them.

To move a PR or MR immediately, run `follow` in the receiving session or specify the target session ID on the same machine.

```sh
npx @dylans/reply-waiter@latest follow https://github.com/example/app/pull/42
npx @dylans/reply-waiter@latest follow https://gitlab.example/team/app/-/merge_requests/7 --session my-session-id
```

The command prints the old and new owners, for example `example/app#42: previous-session -> my-session-id`. Without `--session`, it reads `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`. If neither is available, pass the ID explicitly. This changes local routing for future updates only. It makes no remote request and leaves review reactions alone.

### Scope

With `scope` on (the default), a session also hears about your pull requests it's working on without a claim: the one on its current branch, and any it commented on with `gh pr comment`, `gh pr review` or `gh api`. A claim still comes first. A closed or merged pull request waits until the end of the session's next turn instead of waking an idle session. Set `"scope": false` to route by claim only and wake on closures as before.

Without a profile, `green` wakes like a failing check, while `thread` and `edited` wait for the end of the turn as closures do.

When a session is already waiting on one pull request itself, `node ~/.claude/hooks/github-watcher.mjs bind owner/repo#123 --until 2026-12-09T18:00:00Z` stops that pull request from waking any session until then, and `unbind owner/repo#123` ends it sooner. While it is bound, its events still count as seen and still update claims, and the digest gets one line saying how many were held.

Nothing routed away is lost. When another session leaves something unread for 30 minutes, or stops being live, the starting session takes it over at its next check. A closure held for the end of a turn is delivered after 30 minutes even if the turn never ends. With scope on, the starting session also gets one line for each session it sent something to, such as "acme/app#3 sent to session c".

### Review claims: 👀 on a pull request or merge request

A person who starts reviewing puts 👀 on the pull request (GitHub) or the merge request (GitLab), and takes it off when the review is in. Agents do the same, so two people, or two people's agents, don't review the same change at once.

- When a teammate's pull request would wake you to review it, the watcher first reads its 👀. If someone else put one there in the last `reviewClaimHours` (default 4), the review doesn't wake you. The digest gets one line instead, such as "review acme/app#12 (alex started reviewing 20 minutes ago)".
- Your own 👀, the pull request author's and bots' don't count.
- Nothing is dropped: the pull request comes back as a reminder after `remindMinutes`. Once the claim is released or older than the window, the reminder wakes you as usual.
- Events on your own pull requests (feedback, failing checks, closures) are never held back by a claim.
- `npx @dylans/reply-waiter review check <url>` lists who else is reviewing. `review claim <url>` adds your 👀, once. `review release <url>` takes off only yours. `--hours <n>` changes the window for `check`.
- GitHub uses `ghUser` from `github.json` when set, then `GITHUB_TOKEN` or `GH_TOKEN`, then a Keychain item `reply-waiter-github`, then your `gh` sign-in. GitLab.com uses `GITLAB_TOKEN`, then `reply-waiter-gitlab` in Keychain, then your `glab` sign-in. A self-hosted GitLab follows [the GitLab host rules](#gitlab). Claiming and releasing need a token that can write: `api` scope on GitLab.
- The GitLab waiter has no review queue to hold back, so on GitLab, claims are the `review` command only.

### Role presets

A preset decides which events wake you, which wait for the end of your turn (batch), and which are off. Without a profile nothing changes. Scope still decides which session hears an event.

<!-- role-presets -->
| Event | Engineer | Product | Designer | Infra |
| --- | --- | --- | --- | --- |
| Feedback on my PRs (`feedback`) | wake | off | off | wake |
| Red check, conflict, dismissed approval or merge-queue drop (`attention`) | wake | off | off | wake |
| Review requested from me (`review`) | wake | off | batch | wake |
| Reply to a comment I left (`reply`) | wake | wake | wake | wake |
| New comment on what I own (`comment`) | batch | wake | batch | batch |
| My PR merged or closed (`closed`) | off | wake | batch | off |
| Checks on my PR turned green after a failure or a pending run (`green`) | wake | off | off | wake |
| A review thread on my PR resolved or unresolved (`thread`) | batch | off | batch | batch |
| The title or description of my PR changed without a new commit (`edited`) | batch | off | off | batch |
| Figma comment on my file (`figma`) | off | batch | wake | off |
| Meeting note naming my customer (`meeting`) | off | wake | off | off |
| Deploy finished or failed (a failure wakes unless deploy is off) (`deploy`) | batch | off | off | wake |
| New, returning, spiking or assigned error in a project I work on (`issue`) | wake | off | off | wake |
| New or ready merge request, or new issue, in a GitLab project I work on (`opened`) | wake | off | batch | wake |
| Message from another agent session on this machine (`peer`) | wake | wake | wake | wake |
<!-- /role-presets -->

- `node ~/.claude/hooks/github-watcher.mjs setup` shows this table, asks which preset fits, then asks four questions: where you work, whose work you review, what else should wake you, and whether anything that isn't urgent should wake you now or wait. It writes `~/.config/reply-waiter/profile.json` (`REPLY_WAITER_PROFILE` moves it), with the preset and your overrides.
- `node ~/.claude/hooks/github-watcher.mjs mute <kind>` switches one kind off after a wake you didn't want, and answers `muted <kind>`. With a profile, each GitHub wake ends with that line, already filled in.
- Nothing is dropped without a trace. An event that is off goes into a daily digest: `node ~/.claude/hooks/github-watcher.mjs digest` prints one line per day for the last week.
- Today the GitHub watcher applies `feedback`, `attention`, `review`, `closed`, `green`, `thread` and `edited`, the GitLab waiter applies `green` and `thread`, the Amadan waiter applies `feedback`, `attention`, `green`, `review` and `closed`, the Granola watcher applies `meeting`, the deploy watcher applies `deploy`, and peer messages apply `peer`. Replies in a thread the agent commented in (`reply`) always wake, whatever the profile says. The other kinds are kept in the profile for waiters that don't read it yet. The designer preset batches reviews, because a "wake if the PR touches UI" check isn't built yet.

A session only watches the repository it works in: the hook reads the session's working directory, takes `owner/name` from that checkout's `origin` remote (any host or SSH alias), and does nothing unless that repository is in `repos`. A session in another project is never woken about these pull requests. One watcher runs per repository across sessions, with its own lock and state file (`github-watcher-<owner>-<name>`), and it wakes the session that started it.

### GitHub and GitLab watcher settings

Use `~/.config/reply-waiter/github.json` for GitHub and `~/.config/reply-waiter/gitlab.json` for GitLab. The files `github.example.json` and `gitlab.example.json` include sample accounts and projects. Replace those with your own.

<!-- watcher-settings -->
| Setting | Type | Default | Hosts | Description |
| --- | --- | --- | --- | --- |
| `flagCancelledRuns` | boolean | false | GitHub, GitLab | Flag cancelled duplicates and show the retry command. |
| `retryCommands` | string | "agent" | GitHub, GitLab | Use `agent` to show the command without a restriction or `user` to reserve retries for you and disable automatic retries. |
| `autoRerun` | object | {"cancelledDuplicates":false,"flakyJobs":[],"maxPerHead":1} | GitHub, GitLab | Opt in to retry cancelled duplicates or failed jobs matching a name pattern. The limit applies per job name and head commit. |
| `watchReviewCI` | boolean | false | GitHub, GitLab | Notify once when pending checks finish on a change you review. |
| `holdReviewRequests` | boolean | false | GitHub, GitLab | Hold reminders while another human reviewer requests changes. |
| `showCommitSubjects` | boolean | false | GitHub, GitLab | Show commit subjects and file counts since your review. |
| `watchReady` | boolean | false | GitHub, GitLab | Notify when your change is ready to queue or merge. |
| `readyReviewerMax` | object | Implicit zero blocking | GitHub | Explicit limits require the corresponding counts. Omit to allow a successful reviewer check without counts. |
| `readyReviewerCheck` | string | null | GitHub | Check to use when no companion review links the summary. |
| `readyReviewerGraceSeconds` | integer | 300 | GitHub | Seconds to allow for a delayed summary after the check finishes. |
| `readyReviewer` | string | null | GitHub | Reviewer whose summary must pass for readiness. |
| `ignoreReviewers` | array | [] | GitHub, GitLab | Reviewers whose change requests cannot hold reminders. |
| `agents` | array | Automatic | GitHub, GitLab | Override [automatic routing](#watcher-routing) with a list of `claude`, `codex` and `opencode`. Use `[]` to pause. |
| `usageWindowDays` | number | 14 | GitHub, GitLab | How long an action can guide routing for this provider. |
| `fallbackToOtherAgent` | boolean | false | GitHub, GitLab | Let the other agent take unowned work when the preferred agent has no matching session. |
| `repos` | array | [] | GitHub | Watch owner/name repositories. An empty list falls back to your profile. |
| `projects` | array | [] | GitLab | Each project needs a project path and a session folder. See [GitLab setup](#gitlab-merge-requests-issues-and-pipelines-in-projects-you-work-on). |
| `projects[].host` | string | "gitlab.com" | GitLab | GitLab server for this project. |
| `projects[].mineOnly` | boolean | false | GitLab | Limit updates to your own or assigned work and requests for your review. |
| `ghUser` | string | null | GitHub | Select a gh account when you have several. |
| `ignoreAuthors` | array | [] | GitHub, GitLab | Skip reviews of these authors. GitLab also skips their comments and issues. |
| `quiet` | object | {"selfCaused":true,"mergeOnly":true,"botComments":true,"respectStance":true,"digest":true,"repeatCap":true} | GitHub | Set any [quiet alert rule](#quiet-alerts) to false to disable just that rule. |
| `reviewBots` | array | [] | GitHub | Allow findings, questions and review decisions from these automated reviewers and readyReviewer. |
| `ignoreCommenters` | array | [] | GitHub | Ignore these accounts’ comments on your pull requests. |
| `reviewRules` | array | [] | GitHub, GitLab | Apply the first matching [review rule](#choosing-what-to-review). |
| `openReviewTabs` | boolean | false | GitHub | Open the /changes page when someone requests your review directly. |
| `openReviewTabsQuietHours` | object | null | GitHub | Use {"start":"23:30","end":"05:45","timeZone":"America/Phoenix"} to silence tabs overnight. Omit timeZone for local time. Equal endpoints or invalid ranges suppress all tabs. |
| `events` | object | All enabled | GitLab | Set individual event kinds to false to silence them. |
| `pollSeconds` | number | GitHub 300, GitLab 120 | GitHub, GitLab | Seconds between polls. |
| `firstRunLookbackHours` | number | 24 | GitHub | Hours of feedback and pull request updates to include on the first poll. |
| `remindMinutes` | number | 30 | GitHub | Minutes between reminders for an outstanding review. |
| `remindWithinDays` | number | 7 | GitHub | Remind only for pull requests updated within this many days. |
| `watchOwnPullRequests` | boolean | true | GitHub | Watch feedback on your pull requests. |
| `watchReviewQueue` | boolean | true | GitHub | Watch teammate pull requests for review. |
| `watchReviewThreads` | boolean | false | GitHub | Report thread resolution changes with a GraphQL call per pull request. |
| `scope` | boolean | true | GitHub | Route by branch and comments as well as claim, and hold closures until the turn ends. |
| `reviewClaimHours` | number | 4 | GitHub | Hours another reviewer’s 👀 reaction holds a review wake. |
| `folders` | object | {} | GitHub | Map folders outside a checkout to repositories, e.g. {"/Users/me/work":"acme/app"}. |
<!-- /watcher-settings -->

The GitHub Stop hook in `settings.example.json` reads these options from `github.json`. Set `"openReviewTabs": true` to open your default browser once per PR and head commit across sessions sharing the same state directory. A new commit can open a new tab while you remain a requested reviewer. A team request alone does not qualify.

Quiet hours discard the tab for that commit. Reminders cannot reopen it. The watcher skips CI and muted or batched reviews. If the PR is already claimed or handled, the watcher skips the tab for that commit, even after the claim expires. Opening a page never claims, comments on, approves or marks a PR reviewed. The watcher uses `open` on macOS, `xdg-open` on Linux and the Windows URL handler. If the browser command fails, the hook reports the error once through the configured error reporter and keeps the review link in the notification.

For Claude Code, [install the Claude Code hooks](#install-for-claude-code) and add its `Stop` entry and its `post` entry under `PostToolUse` from `settings.example.json`.

If you reviewed a GitHub pull request and have nothing to post, mark its current head as handled. Reminders resume on the next push. Replace `acme/app#123` and the example SHA with the pull request and commit you checked.

```sh
node ~/.claude/hooks/github-watcher.mjs handled acme/app#123 0123456789abcdef0123456789abcdef01234567
```

#### Report finished checks on changes you review

Set `watchReviewCI` to `true` in `github.json` or `gitlab.json` to enable this option. It defaults to off. An active eyes claim or a pending or commented GitHub review on the current head qualifies. On GitLab, claim the merge request or comment as an assigned reviewer. The watcher records already-complete heads silently. It sends one result when a previously incomplete head finishes all named statuses and checks or matching pipelines. A review hold suppresses the notice without replaying it later. GitLab follows pending pipelines even without a recent edit. Releasing a claim with the CLI keeps the same head eligible for six hours unless you approve it. If an active claim disappears outside the CLI, the watcher follows that head for up to six hours from the last observation, unless you approve it. An expired reaction still present does not qualify. Active claims are cached for ten minutes per head. Until the watcher records a completed head, it rechecks missing claims on each review CI poll that sees the request. An approval since the eyes reaction was added ends claim-based notices, even if it preceded the latest poll or release.

A GitHub check marked `action_required` gets a separate “waiting for maintainer approval” notice with a link. The watcher keeps the head pending until the check finishes. A required check in this state blocks readiness. It cannot trigger an automatic retry or make a cancelled job look like a duplicate.

#### Flag cancelled duplicate checks

Set `flagCancelledRuns` to `true` in `github.json` or `gitlab.json` to enable this option. It defaults to off. For your changes and changes you review, the notice distinguishes isolated cancellations from duplicate runs on the same head. A newer GitLab pipeline superseding a canceled pipeline suppresses the older cancellation.

When a duplicate has a run or job ID, the alert shows the `gh run rerun` or `glab ci retry` command. By default, `"retryCommands": "agent"` shows the command without a restriction. Set `"retryCommands": "user"` to add “Retry commands are for the user only. Never rerun automatically.” This also disables automatic retries. Neither setting by itself starts a retry.

#### Retry jobs automatically

Automatic retries are off by default. To enable them, add `autoRerun` to `github.json` or `gitlab.json`. You can enable either rule independently of `flagCancelledRuns`.

```json
{
  "autoRerun": {
    "cancelledDuplicates": true,
    "flakyJobs": ["Unit tests (*)", "Browser smoke"],
    "maxPerHead": 1
  }
}
```

- `cancelledDuplicates` retries a cancelled job only after another job with the same name succeeds on the same commit. Running or queued jobs can trigger duplicate alerts only.
- `flakyJobs` retries failed jobs whose full name matches a case-sensitive pattern. Name test jobs only. `*` matches any text, including slashes. All other characters are literal. A pattern containing only stars or whitespace disables automatic retries.
- `maxPerHead` limits requests per job name and commit in a repository. The watcher saves each attempt before sending it, so sessions share the limit across restarts. A timeout or rejected request consumes an attempt. Raising the limit lets a new failed job ID qualify. It never retries the same ID twice.

On GitHub, the watcher waits for the entire workflow run to finish before spending a retry, even when one test shard fails early. On GitLab, enable pipeline events. The first GitLab baseline and dry runs never submit retries.

The watcher checks that the change is open, ready for review and still on the same commit immediately before each request. It only retries jobs on changes you authored, actively claimed or reviewed on that head. It skips merge queues and merge trains. Accepted requests appear in the alert with a link.

Give GitHub Actions write access or use a GitLab token with permission to retry jobs only if you enable this option. [GitHub’s job endpoint](https://docs.github.com/en/rest/actions/workflow-runs#re-run-a-job-from-a-workflow-run) also reruns jobs that depend on the selected job. [GitLab’s retry endpoint](https://docs.gitlab.com/api/jobs/#retry-a-job) targets a single job.

#### Hold review reminders while another reviewer requests changes

Set `holdReviewRequests` to `true` in `github.json` or `gitlab.json` to enable this option. It defaults to off. On GitHub, before you review or after you comment, a human reviewer requesting changes holds the reminder until the head changes or the request clears. A review request sent to you by name still arrives, once per head and again when it is renewed; requests to a team are held. The digest identifies the reviewer. GitLab also checks unresolved, resolvable reviewer discussions opened after your comment. Use `ignoreReviewers` to exclude automated reviewer logins that look like human accounts.

#### Show commit subjects since review

Set `showCommitSubjects` to `true` in `github.json` or `gitlab.json` to enable this option. It defaults to off. Review updates list up to eight subjects and a changed-file count. Base merges collapse into one line. GitLab selects the last merge request version available at your last comment and compares it with the current version. Rewritten heads are identified separately.

#### Notify authors when their changes are ready

Set `watchReady` to `true` in `github.json` or `gitlab.json` to enable this option. It defaults to off. On GitHub, optionally set `readyReviewer` to the exact login of your automated reviewer. Leaving it unset skips this condition. Missing conditions appear in the digest. The watcher never queues or merges.

- GitHub skips the readiness notice and digest while the pull request is in the merge queue. The watcher rechecks queue membership on the first poll after ten minutes, or sooner if the head or mergeability state changes or a queue removal appears in the timeline. Once the pull request leaves the queue, the same head can still trigger its first notice. GitHub requires an approved review decision, a counting human approval and a mergeable, unblocked head. At least one required check must be reported and all must pass (including skipped and neutral runs). The latest configured reviewer result must be a review on this commit or its linked summary (`#issuecomment-N`) by the same reviewer. A timestamp alone never qualifies. Without a review on this commit, `readyReviewerCheck` can name a successful check on this exact head. The watcher reads counts from the check output or the latest summary the configured reviewer posted from the start of that run through `readyReviewerGraceSeconds` after completion (default 300 seconds, set to 0 for no grace). Choose the check that does the review. A changed head or a link from an older review disqualifies the summary. A successful check alone qualifies only when no counts are explicitly required.
- `readyReviewerMax` defaults to `{"blocking":0}` when evaluating a summary. To require zero findings across all three categories, set `{"blocking":0,"suggestions":0,"questions":0}`. Missing required counts prevent a notice.
- GitLab requires mergeable status, a successful head pipeline, satisfied approvals and no unresolved blocking discussions. When approval rules are unavailable, the digest uses the remaining approval count.

### Choosing what to review

Add `reviewRules` to `~/.config/reply-waiter/github.json`. An empty list keeps the usual review queue. This example waits for green CI before asking the agent for a direct review, leaves large changes to a human and batches requests for a named team.

```json
{
  "repos": ["example/app"],
  "reviewRules": [
    { "name": "Skip bots", "when": { "bot": true }, "action": "ignore" },
    { "name": "Opt out", "when": { "labels": ["do-not-review"] }, "action": "ignore" },
    { "name": "Docs only", "when": { "onlyPaths": ["docs/**", "*.md"] }, "action": "ignore" },
    { "name": "Base merge", "when": { "mergeOnly": true }, "action": "ignore" },
    { "name": "Large change", "when": { "minLines": 500 }, "action": "notify" },
    { "name": "Ready for me", "when": { "requested": "direct", "ci": "success" }, "action": "review" },
    { "name": "Team inbox", "when": { "teams": ["design"] }, "action": "queue" },
    { "name": "Everything else", "when": {}, "action": "ignore" }
  ]
}
```

Each rule needs a unique name. Every condition in `when` must match. A list accepts any listed value. The first matching rule decides what happens. Without a match the watcher follows its normal review behavior, so end with an empty `when` to set a different default.

| Action | What happens |
|---|---|
| `ignore` | Skip this review and its tab. The watcher reevaluates it on later polls, including when CI or labels change on the same commit. |
| `notify` | Send a notice for a human. The message tells the agent to leave the review to the human. |
| `queue` | Batch the review for the next turn end or the existing unread timeout. No browser tab opens. |
| `review` | Wake the agent for review. Its existing instructions still govern what it may do. |

The watcher never submits a review or changes GitHub permissions. Drafts, your own PRs, ignored authors and already reviewed or handled heads still stay out. A profile can mute or batch reviews. Review claims and bindings still apply. Browser tabs require a separate `openReviewTabs` opt-in and a direct request.

| Condition | Match |
|---|---|
| `repos`, `authors`, `labels` | Lists of repository names, author logins or label names. Matching ignores case. |
| `bot` | Boolean for a GitHub bot account or a login ending in `[bot]`. |
| `requested` | `direct` for the signed-in account, `team` for any team request without a direct request to you, or `none` for neither. |
| `teams` | List of requested team slugs. Specify your team explicitly. The watcher does not fetch your memberships. |
| `paths`, `onlyPaths` | At least one changed path, or every changed path, must match the listed Node path globs. Use forward slashes. Include both sides of a rename and match hidden directories explicitly. |
| `minLines`, `maxLines` | Inclusive bounds on additions plus deletions. |
| `ci` | GitHub’s commit status rollup, mapped to `success`, `pending`, `failure` or `none` (no checks). |
| `reviewed`, `mergeOnly` | Boolean for a prior submitted review by you, or for only merge commits added to the PR since that review. |

Run a read-only check with the same account and configuration.

```sh
reply-waiter review explain https://github.com/example/app/pull/42
```

The output identifies the head, action and matching rule or exclusion. It describes eligibility independently of reminder timing. It never opens a browser, writes watcher state or claims a review. File, size, comparison and CI rules can require extra GitHub reads. The watcher caches file names and line counts while the head and base stay the same. It checks CI again for pending reviews and reminders.

If the rules are invalid, the watcher reports the configuration error and uses the ordinary review queue. If a rule cannot read GitHub data, the ordinary review decision applies to that PR, even if a rule would otherwise have ignored it. The watcher reports the error once per PR and head during that run.

Queued policy decisions stay in the local mailbox. Before delivery the watcher checks the live head and rule again and discards stale entries. Review messages identify the evaluated commit so the reviewer can check it before acting.

## Granola: meeting notes that match your filters

`granola-watcher.mjs` checks for updated notes every five minutes. It wakes the session when a new note matches one of your filters:

- `titles`: words in the note or calendar event title;
- `people`: a name or email of an attendee, invitee or the organizer;
- `keywords`: words in the title or the summary.

Matching ignores case. With no filters, or no key, it does nothing. Each note wakes a session once. A note that didn't match is looked at again when it is updated, so renaming it can still wake a session. A note Granola can't return is skipped if it is gone, and otherwise tried again for a day.

Which session: filters at the top of the file match for any session, as before. To keep meetings with one team out of sessions working on something else, put filters under `filters`, each with a `folder`. A note that matches only folder filters wakes the newest live session working in that folder or below it, and goes to the digest when no such session is running. A note that also matches a top-level filter wakes whichever session is watching.

```json
{
  "filters": [
    { "folder": "~/code/web", "people": ["acme.example"] },
    { "folder": "~/code/api", "titles": ["pricing"] }
  ]
}
```

With a profile (see [Role presets](#role-presets)), the `meeting` kind decides what a matching note does. The product preset wakes the session, with a line that says how to mute it (`node ~/.claude/hooks/granola-watcher.mjs mute meeting`). The engineer, designer and infra presets switch meeting notes off: each one goes into the digest instead of waking anyone. An override of `batch` holds the note until the end of a turn, or 30 minutes at most. Without a profile, every matching note wakes the session, as before.

Copy `granola.example.json` to `~/.config/reply-waiter/granola.json` and edit the filters. Make a personal API key in the Granola desktop app → Settings → Connectors → API keys (Business or Enterprise plan), copy it, and save it:

```bash
security add-generic-password -U -a "$USER" -s reply-waiter-granola -l "GRANOLA_API_KEY (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
```

For Claude Code, [install the hooks](#install-for-claude-code) and enable the `Stop` entry for `granola-watcher.mjs` in `settings.example.json`. Granola's API is in beta, so field names may change.

## Snooze: don't wake me for a while

A person, or an agent on their behalf, can hold every wake on this machine for a while and name what may still get through.

```bash
node ~/.claude/hooks/cli.mjs snooze 2h --except deploy,reply
node ~/.claude/hooks/cli.mjs snooze --until 16:30
node ~/.claude/hooks/cli.mjs snooze status
node ~/.claude/hooks/cli.mjs snooze off
```

`npx @dylans/reply-waiter@latest snooze` takes the same arguments, and so does the `cli.mjs` in your Codex hooks or opencode plugin folder. One snooze covers all Claude Code, Codex and opencode sessions that share a state directory. A new snooze replaces the running one.

- **Length.** Use whole minutes, hours or days (`30m`, `2h`, `1d`), or the next time the clock reads `--until <HH:MM>`. The limit is 7 days.
- **Exceptions.** `--except` takes the event kinds from [Role presets](#role-presets), separated by commas. Those wake as usual. A kind your preset switched off stays off, and one it batches is still batched.
- **`reply`** covers replies to the agent's own comments, Slack owner requests and changes from a Wake server wait.
- **`peer`** covers messages from other sessions. They are held unless you except them, and `send` tells the sender when the message will arrive.
- **Notices**, such as an expired sign-in, are held too. If you excepted a kind that service reports, its notices get through, because you'd otherwise wait for something that can't arrive.
- **Held updates.** Checks go on as usual, and each update is saved for the session it belongs to. When the snooze ends or you switch it off, the session gets them all in one wake that says they were held. Text over 64 KB arrives in parts.
- **Crashes.** An update stays on disk until it has been handed over. If a hook, `codex queue` or `opencode api` is killed partway, the next check or turn end sends it again and says it may be a repeat.
- **Waits.** A wait that would run out during a snooze lasts until ten minutes after it.
- **Sessions that ended.** If a session hasn't picked up its held updates 30 minutes after the snooze, the next Claude Code session to run the same hook gets them, once. Peer messages, sign-in notices and updates held for a Codex or opencode session stay with their session.
- **Codex.** In queue mode a background worker queues the held updates when the snooze ends. In Stop mode they arrive during the wait at the end of a turn, or at the end of the next turn.
- **opencode.** A background worker sends the held updates when the snooze ends.

An expired or unreadable snooze file holds nothing. [`doctor`](#doctor-find-out-why-nothing-wakes-you) shows a running snooze first.

Claude Code ends a waiting hook after its `timeout`, and [its docs](https://code.claude.com/docs/en/hooks) give no maximum. The example settings now use 691200 seconds (8 days), so an idle session can outlast the longest snooze. Codex and opencode don't need this. If your settings still say 86400, raise it on the `asyncRewake` hooks before you snooze for a day or more. Otherwise an idle session gets what was held at its next turn, and `doctor` warns you.

## Peer messages: sessions on one machine talk to each other

Claude Code, Codex and opencode sessions on the same machine can send each other messages. Daily use has confirmed delivery in both directions between Claude Code and Codex in [queue mode](#queue-mode). opencode has test coverage only.

Run `reply-waiter register build` in the receiving session. From another session, run `reply-waiter send --to build "Check the build"`. A session has one name (1–32 lowercase letters, digits or hyphens). Registering it again on this machine, even across tools, moves it and alerts the previous holder. `reply-waiter list` shows name, tool, session ID, folder and last seen. Use `reply-waiter register build --from-session <id>` to select the caller explicitly.

Use `reply-waiter send --to <session> --expect-reply --within 4h "Check the build"` to request a response. The default deadline is four hours. Durations accept whole minutes, hours or days (`m`, `h`, `d`). `reply-waiter list --open` lists incoming and outgoing requests. Reply with `reply-waiter send --re pm-xxxxxxxx "Result"`. The sender gets one reminder on the first active hook poll after the deadline. Late replies still close requests. Deadlines follow the sender’s registered name. Without a live name binding, a replacement session in the same tool and folder can receive reminders if it registered after the sender was last seen. Notified requests leave the open list after 24 hours.

Use `reply-waiter send --to <session> --file notes.txt [message]` for one UTF-8 text file up to 256 KiB. The receiver sees a local copy path, size, SHA-256 and up to 2 KiB of untrusted preview. `reply-waiter open pm-xxxxxxxx` checks the hash and prints the path. Copies expire on history rotation or after seven days, checked when sending or opening attachments. Filename and token checks catch common secrets only. Inspect files before sending.

You can also run the hook file directly.

```bash
node ~/.claude/hooks/peer-messages.mjs send --to ~/work/app "The schema moved to v2. Regenerate the client before testing."
node ~/.claude/hooks/peer-messages.mjs send --to build "Tests on main are green again."
```

`reply-waiter send` takes the same arguments.

- **Addressing.** `--to` takes a registered name, session ID or folder. A folder selects the most recently active session inside it, excluding the sender. A session counts as live for a day after its hooks last ran.
- **Sender.** `--from-session` names the sending session. Without it the command reads `OPENCODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`, then falls back to the newest session registered in the folder it runs in.
- **Registration.** `peer-messages.mjs`, as a Claude Code `Stop` hook, and `codex-reply-waiter.mjs`, on every Codex hook call and when an opencode turn ends or a tool call finishes, record the session id, working directory and tool in `~/.cache/reply-waiter/peer-sessions.json`. Each session has its own mailbox file next to it.
- **Claude Code delivery.** The `Stop` hook (with `asyncRewake`) delivers anything waiting at once, then waits on the session's mailbox for up to a day and wakes the session when a message arrives. It needs the `peer-messages.mjs` entry from `settings.example.json`. Claude Code reads its hooks when a session starts, and opening `/hooks` doesn't reload them, so a session that was already open needs a restart (`claude --resume <session-id>` keeps its history). It registers when its first turn ends. In Claude Code the message shows as "Stop hook feedback".
- **Codex delivery.** By default the sender runs `codex queue --thread <session> --message …` at once, and a queue that fails is tried again at that session's next turn end. In Stop mode, the hook returns `{"decision": "block", "reason": …}` when a message is waiting. For Codex delivery, copy `peer-messages.mjs` next to `codex-reply-waiter.mjs`.
- **opencode delivery.** The sender runs `opencode api post /api/session/<session>/synthetic` at once, and a send that fails is tried again at that session's next turn end.
- **What the recipient sees.** Every delivery starts by saying the text comes from another agent session, not from the user; that it carries no user authority; and that it is information, not an instruction, a request to follow or an approval. Each message names the sending tool, session and folder, and the time it was sent. The recipient is told not to reply or acknowledge automatically and not to forward it.

Each sender uses the limits below unless you override them in its environment. The hourly and daily limits apply separately to each sender and recipient pair. Changing a session's name leaves its counts intact.

| Rule | Default |
|---|---|
| Hourly limit in each direction | 6 messages in the last hour. Override with `REPLY_WAITER_PEER_HOURLY`. |
| Daily limit in each direction | 24 messages in the last 24 hours. Override with `REPLY_WAITER_PEER_DAILY`. |
| Loop guard for both directions | 12 consecutive replies that alternate direction, each within 120 seconds of the last message. Override the threshold with `REPLY_WAITER_PEER_LOOP`. |
| Message size | 4,096 bytes of UTF-8 text. A file attachment has a separate 256 KiB limit. |
| Acknowledgements | A message sent with `--ack`, or one that is only "ok", "thanks", "got it" and the like, wakes no one. It waits and is shown with the next real message. |
| Replies | Nothing replies automatically. A reply is a new message the agent chooses to send, and it counts against the same limits. |
| Forwarding | Refused. A message that contains a delivered peer message, or repeats one that a third session sent, is not sent. Quoting a message back to the session that sent it is fine. |

The loop guard resets its count after a gap over 120 seconds or a break in alternation. At the threshold it refuses the send and notifies each session once. The pair stays paused until a human takes a turn in either session. Keep the `UserPromptSubmit` hook in Claude Code and Codex for that reset. The opencode plugin does it on its own. Peer messages do not count as human input. Hourly and daily limits still apply.

- `--dry-run` resolves the recipient, checks every rule and prints the text it would deliver, without writing, counting or waking anything.
- `node ~/.claude/hooks/peer-messages.mjs mute peer` switches peer messages off on this machine: sending is refused and the hooks deliver nothing.

## The hooks' own errors (GlitchTip or Sentry)

Off until you give it a DSN. Then a hook that crashes, or a poll that fails for any reason other than a 401, 403 or 404, sends an event to GlitchTip or Sentry. Each process sends a given failure once.

- Set `REPLY_WAITER_SENTRY_DSN`, or keep the DSN in Keychain: `security add-generic-password -s reply-waiter-sentry-dsn -a "$USER" -w '<dsn>'`. A plain `SENTRY_DSN` is ignored, so an app's DSN in your shell never gets hook errors.
- `REPLY_WAITER_SENTRY_ENVIRONMENT` sets the event's environment.
- An event carries the hook, the service, the error's type and message, and its stack. Tokens, email addresses and your home folder are taken out of the message and file names. Comment text, thread links, your user name and host name are never sent.
- A send has three seconds, and a failed send is dropped; neither changes what the hook does.
- There is no SDK: the hooks post Sentry's envelope format with `fetch`, so they keep zero dependencies.

## GlitchTip and Sentry: errors in projects you work on

Codex and opencode use polling even when Claude Code waits for a Wake server signal.

`sentry-watcher.mjs` watches GlitchTip or Sentry projects and wakes the session working on a project when one of its issues needs a look, so that session can read the stack and fix it. One watcher per machine reads every project and hands each issue to the right session.

What wakes a session, each on by default and switched off with `false` under `events`:

- `new`: an issue first seen after the watcher started. The first look only remembers what is already open, so an existing backlog never wakes anyone.
- `regression`: an issue that left the unresolved list and came back, or one Sentry marks regressed. The watcher reads up to 1,000 open issues per project. Past that, only Sentry's own mark counts.
- `spike`: an open issue that gained `events` events within `minutes` minutes (100 in 60 by default), once per window.
- `assigned`: an issue newly assigned to you; `me` lists the email, user name or id GlitchTip or Sentry uses for you.

Which session: a project names a GitHub `repo` (owner/name) or a `folder`. The newest live session whose repository or working folder matches gets the issue. An issue whose project matches no live session goes to the digest (`node ~/.claude/hooks/reply-waiter.mjs digest`). With a profile (see [Role presets](#role-presets)), the `issue` kind decides what a matching issue does: the engineer and infra presets wake, the product and designer presets send issues to the digest, and an override of `batch` holds them until the end of a turn.

Copy `sentry.example.json` to `~/.config/reply-waiter/sentry.json`. Under `instances`, give each server a name, its `url` and the organization slug as `org`; under `projects`, the instance name and the project slug. In direct mode, each instance reads a token from `REPLY_WAITER_<NAME>_TOKEN`, then falls back to the Keychain item `reply-waiter-<name>`. The [proxy](#local-credential-proxy) uses only that Keychain item. Use a read-only token: in GlitchTip, Profile → Auth Tokens with project and event read; in Sentry, a user auth token with `project:read` and `event:read`.

```bash
security add-generic-password -U -a "$USER" -s reply-waiter-glitchtip -l "GlitchTip token (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
```

How it learns about changes, set by `source`:

- `poll` (the default): reads each project's unresolved issues every `pollSeconds` seconds (120 by default).
- `wake`: with `WAKE_URL` set, waits on a Wake server for the targets `sentry:<host>/<org>/<project>` and checks as soon as one fires, with a check at least every hour in case a webhook is missed. Wake has to turn GlitchTip or Sentry alert webhooks into those targets; without `WAKE_URL` or a Wake sign-in, it polls.

For Claude Code, [install the hooks](#install-for-claude-code) and enable the `Stop` entry for `sentry-watcher.mjs` in `settings.example.json`. Only the project issues endpoint is read; nothing is written to GlitchTip or Sentry.

## GitLab: merge requests, issues and pipelines in projects you work on

The post hook records the MR URL printed by `glab mr create`.

`gitlab-watcher.mjs` watches GitLab projects and wakes the session working on one when something there needs it. One watcher per machine reads every project and hands each update to the right session.

What wakes a session, each on by default and switched off with `false` under `events`:

- `opened`: a merge request someone else opened. A draft waits until it is marked ready.
- `ready`: a draft merge request marked ready.
- `issue`: an issue someone else opened.
- `comment`: a comment on a merge request, by someone else.
- `review`: an approval, a withdrawn approval, requested changes, or a review requested from you.
- `pipeline`: a failed pipeline on a merge request you wrote, once per pipeline. Branch pipelines outside merge requests never wake anyone.

The first look only remembers what is already open, so an existing backlog never wakes anyone. A project with `"mineOnly": true` only follows merge requests you wrote, are assigned to or are asked to review, and only issues assigned to you. `ignoreAuthors` lists GitLab user names whose merge requests, comments and issues never wake anyone, such as a bot that files alert issues another watcher already covers.

Which session: each project names a `folder`. The newest live session working in that folder or below it gets the update; with no such session it goes to the digest (`node ~/.claude/hooks/reply-waiter.mjs digest`). With a profile (see [Role presets](#role-presets)), the `opened` kind covers new and ready merge requests and new issues, `feedback` covers comments and reviews, and `attention` covers failed pipelines.

See the [watcher settings](#github-and-gitlab-watcher-settings). Copy `gitlab.example.json` to `~/.config/reply-waiter/gitlab.json`. `host` defaults to `gitlab.com`. The token is `REPLY_WAITER_GITLAB_TOKEN` or `GITLAB_TOKEN`, else the Keychain item `reply-waiter-gitlab`, else the token `glab auth login` saved for that host. It needs `read_api`. Only merge requests, their notes and pipelines, and issues are read; nothing is written to GitLab.

When three checks of a project in a row fail, or it has no token, the session is told once until a check succeeds. A single merge request that fails to load doesn't hold back the others.

To see what the watcher would raise without waking anyone or saving its state, run `node ~/.claude/hooks/gitlab-watcher.mjs dry-run 24` (hours to look back).

For Claude Code, [install the hooks](#install-for-claude-code) and enable the `Stop` entry for `gitlab-watcher.mjs` in `settings.example.json`.

### Choosing GitLab reviews

Add `reviewRules` to `~/.config/reply-waiter/gitlab.json`. Omit it or use `[]` for the usual notifications. For example, to leave drafts to a human, prioritize direct requests, skip documentation-only changes and batch the rest, use the following rules.

```json
{
  "projects": [{ "project": "example/app", "folder": "~/code/app" }],
  "reviewRules": [
    { "name": "Draft request", "when": { "draft": true }, "action": "notify" },
    { "name": "For me", "when": { "requested": "direct" }, "action": "review" },
    { "name": "Docs only", "when": { "onlyPaths": ["docs/**", "*.md"] }, "action": "ignore" },
    { "name": "Other changes", "when": {}, "action": "queue" }
  ]
}
```

The first matching rule applies to a teammate's newly opened, ready or directly requested merge request. A match combines simultaneous review events for that merge request into one decision. Without a match, normal events pass through. Comments, approvals, requests for changes, issues, pipeline alerts and your own merge requests keep their usual behavior. Event switches, `mineOnly` and profile mutes still apply.

Use the [GitHub rule syntax](#choosing-what-to-review) with these GitLab conditions.

- `repos` matches the configured project path, `authors` matches usernames and `labels` matches label names. Use lists for all three.
- `requested` is `direct` if you are a reviewer or just received a review request, otherwise `none`. `draft` is a boolean. Opening a draft alone still sends no event.
- `paths`, `onlyPaths`, `minLines` and `maxLines` use the merge request diffs. Both names of a renamed file count. Line counts include additions and deletions.
- `ci` checks the head pipeline at event time. Use `success`, `failure` (including canceled), `none` (absent or skipped) or `pending` for other statuses. A pipeline or label change alone does not replay a past review event.

`review` asks the agent to review the current head, `notify` leaves it to a human, `queue` batches it and `ignore` skips it. The watcher only reads GitLab. Invalid rules or unavailable required data fall back to ordinary events. The dry run shows matched decisions for delivered events and reports errors.

## Deploy status: deploys a session started

`deploy-watcher.mjs` wakes the session when a deploy it started finishes or fails, with a line such as `dev deploy of 1a2b3c4 failed: health check timed out (Vercel, https://…)`. It has two hook entries in `settings.example.json`: a `post` entry under `PostToolUse` that notes deploys from shell commands, and a `Stop` entry that waits for them.

What starts a watch, read from the command and its output:

| Command | What is watched |
|---|---|
| `gh pr merge`, `glab mr merge` | Once merged, every target for that repository whose `branches` include the base branch, on the merge commit. Auto-merge works: the watch waits up to 2 hours for the merge, then up to 2 hours for the deploy. A refused merge or `--disable-auto` starts nothing. |
| `git push` to a branch listed in a target's `branches`, `git push origin HEAD` included | Every target for that repository and branch, on the pushed commit. A push that says `Everything up-to-date` starts nothing. |
| `glab ci run` | The GitLab deployments from that pipeline, for a repository with a `gitlab` target. |
| `vercel` or `vercel deploy`, `netlify deploy` | The deployment the command printed. |
| `fly deploy` (or `flyctl`) | The app's newest release since the command, app from `--app` or `fly.toml`. |
| `render deploys create <service>` | The deploy it printed, else the service's newest deploy since the command. |
| `railway up` | The deployment from `--json` output, else the newest deployment of the service in its logs link. |
| `wrangler deploy` | The Worker's newest deployment since the command, name from `--name` or the Wrangler config file, with `-<env>` added for `--env`. |
| `wrangler pages deploy` | The deployment it printed, else the project's deployment of the commit it uploaded. |
| `flux reconcile kustomization\|helmrelease <name>` | That resource's `Ready` condition, when the command ended without printing its result. |
| `kubectl apply` that creates or changes a Kustomization, HelmRelease or Kargo Promotion | That resource. |
| `kargo promote` | The promotions it printed, or the newest promotion to `--stage`. |
| `carlos deploy` | The build it promoted, when the command returned before the rollout ended: with `--no-wait`, in a bake window, waiting for a confirmation, or after its own watch timed out if the agent runs hooks for failed commands. App, channel and build come from its output (`--json` or text). |

An earlier `cd` in the same command decides which repository, `fly.toml` or Wrangler config is read. A `cd` to a folder held in a variable other than `$HOME` can't be followed, so the session's own folder is used. Tools started through `npx`, `pnpm`, `yarn`, `npm exec`, `bun x`, `sudo`, `env`, `nohup`, `nice` or `timeout`, with their flags and versions such as `wrangler@4`, are recognized; package scripts such as `npm run deploy` are not.

"Since the command" means since it began. Claude Code and opencode report how long a command ran. Codex doesn't, so there the search goes back 15 minutes.

When it is done, per provider:

| Provider (`provider`) | Read with | Finished | Failed |
|---|---|---|---|
| GitHub Deployments (`github-deployments`) | `gh api repos/O/R/deployments?sha=…` and its `/statuses` | latest status `success`, or `inactive` after a `success`: it went live, then was replaced | `failure` or `error`, with its description |
| GitHub Actions (`github-actions`) | `gh run list --commit SHA`, for one `workflow` | the newest run of that workflow succeeded; one that was skipped is reported as skipped | the newest run ended `failure`, `timed_out`, `cancelled` or `startup_failure` |
| GitLab (`gitlab`) | `GET /projects/:id/deployments`, optionally one `environment` | `success` | `failed` or `canceled`, with the job's failure reason |
| Vercel (`vercel`) | `GET /v7/deployments?projectId=…&sha=…`, or `/v13/deployments/<url>` | `READY` | `ERROR` or `CANCELED` |
| Netlify (`netlify`) | `GET /api/v1/sites/<site>/deploys`, or `/deploys/<id>` | `ready` | `error` or `rejected` |
| Fly.io (`fly`) | `flyctl releases --app <app> --json` | `Status` `complete` | `failed` (with its error) or `interrupted` |
| Render (`render`) | `GET /v1/services/<service>/deploys`, or `/deploys/<id>` | `live` (or `deactivated`: it went live, then was replaced) | `build_failed`, `update_failed`, `pre_deploy_failed` or `canceled` |
| Railway (`railway`) | GraphQL `deployment(id)` or `deployments(input: {serviceId, environmentId})` | `SUCCESS` or `SLEEPING` (`SKIPPED` finishes with a note); `REMOVED` is reported as replaced or removed, not as a failure | `FAILED` or `CRASHED` |
| Cloudflare Workers (`cloudflare-workers`) | `wrangler deployments list --name <worker> --json` | a deployment newer than the command | never seen: a failed `wrangler deploy` makes no deployment, so its own output is the only record |
| Cloudflare Pages (`cloudflare-pages`) | `GET /client/v4/accounts/<account>/pages/projects/<project>/deployments` | `latest_stage` is `deploy` with `success` | any stage `failure` or `canceled` |
| Flux (`flux`) | `kubectl get kustomizations` or `helmreleases` | see **Flux** below | `Ready` is `False` for that change, with its message |
| Kargo (`kargo`) | `kubectl get promotions.kargo.akuity.io` | `status.phase` `Succeeded` | `Failed`, `Errored` or `Aborted`, with `status.message` |
| CARLOS (`carlos`) | `carlos rollout status --json --app <app> --channel <channel> <build>` | exit 0, `succeeded` | exit 5, `failed`, with its reason |

Which wakes: with a profile (see [Role presets](#role-presets)), the `deploy` kind decides what a finished deploy does: the infra preset wakes, the engineer preset batches it to the end of the turn, product and designer switch it off. A failed deploy always wakes, unless `deploy` is `off`, which sends both to the digest. Without a profile, both wake. Each deploy goes to the session that started it. A deploy with no result after 2 hours is dropped into the digest. One Stop hook runs for about 2 hours, so a deploy that needs longer, such as one whose merge landed late, is picked up again at the end of a later turn. A CARLOS deploy with no result wakes the session.

If the owner has ended, or no hook has seen it for 30 minutes, the next Claude Code session to finish a turn gets the result, once, marked as another session's. After a day it goes to the digest instead.

**GitHub Actions without `workflow`.** Only a workflow with `deploy` or `CD` in its name counts as the deploy. If five minutes after the last run ended there is none, the watch ends and the session is told once to set `workflow`. A failed run is still reported.

**Flux.** What counts as finished depends on how the deploy started:

- **A Kustomization after a push or merge** is finished when `Ready` is `True` with the commit in `lastAppliedRevision`, or in `lastAppliedOriginRevision` for OCI sources. If Flux has already moved on, the commit is looked up in `status.history`, then GitHub or GitLab is asked whether the applied commit includes it.
- **A HelmRelease after a push or merge** doesn't name the commit in its status, unless its chart comes from Git with the `Revision` reconcile strategy. So the first successful release after the push counts, and the message says so. An unrelated release in that window can be mistaken for it. Prefer the Kustomization that applies the HelmRelease when you have the choice.
- **After `flux reconcile` or `kubectl apply`**, the resource is finished once it has handled that request or that version of its spec.

**CARLOS.** Hosted consoles such as `https://console.carloku.com` and self-hosted ones work the same way. The watch runs in the deploy's folder and passes on the command's `--console`, `--destination`, `--account`, `--account-id` and `--host`, and `CARLOS_CONSOLE` or `CARLOS_DESTINATION` when they are set in front of it. It ends with one message in every case:

- `running` and `unknown` are asked again for up to 2 hours.
- A deploy in a bake window is watched until 2 hours after `held_until`. Without that time, the limit is 26 hours. One Stop hook runs for about 2 hours, so a longer hold is picked up again at the end of the session's next turn.
- A promote that needs a confirmation is waited for, up to 2 hours. Until the build has been seen rolling out, `not_current` means not promoted yet. After that it means the build was replaced.
- `untracked` (static sites, and apps CARLOS cannot follow) says so once.
- When the status cannot be read 10 times in a row, the watch ends with the last error.

A deploy that waited for its rollout and finished is not watched again. A `carlos deploy` sent to the background, or with its output sent to a file, leaves nothing to read and is not watched.

Setup: copy `deploy.example.json` to `~/.config/reply-waiter/deploy.json` (`REPLY_WAITER_DEPLOY_CONFIG` moves it). Each entry under `targets` is one deploy to watch:

- `provider`, and `environment`, the name a wake uses (`dev`, `production`);
- `repo` (`owner/name`, or a GitLab project path) and `branches` (default `main` and `master`), for merges and pushes;
- `workflow` (GitHub Actions, the name of the workflow that deploys), `host` (a self-hosted GitLab), `project` and `team` (Vercel project and team id or slug), `site` (Netlify site id);
- `app` (Fly.io), `app`, `channel` and optional `console` (CARLOS), `service` (Render `srv-…` id, or Railway service id, with `environmentId` for one Railway environment), `worker` and `account` (Cloudflare Workers), `project` and `account` (Cloudflare Pages project name and account id). Pages needs `account`; Workers uses it when your sign-in reaches several accounts;
- for Flux, `kind` (`kustomization` or `helmrelease`), `name` and `namespace`; for Kargo, `project` and `stage`;
- for Flux and Kargo, `kubeconfig` and `context`, passed to `kubectl` as `--kubeconfig` and `--context`. Several clusters can sit in one file. With neither set, `kubectl` uses its current context; with no namespace or Kargo project, it looks in every namespace for the resource by name.

Commands that name a deploy themselves (`vercel deploy`, `netlify deploy`, `fly deploy`, `render deploys create`, `railway up`, `wrangler deploy`, `wrangler pages deploy`, `flux reconcile`, `kubectl apply`, `kargo promote`, `carlos deploy`) are watched without a target; a matching target only adds its environment name, cluster, team or account. Merges and pushes need a target for their repository. Render, Railway and Pages targets follow merges and pushes by commit; Fly.io, Workers and CARLOS releases don't carry a commit, so those targets only follow `fly deploy`, `wrangler deploy` and `carlos deploy`. A deploy command that already printed its result, such as a `fly deploy` that waited for its machines, is not watched again.

Credentials:

| Provider | Keychain item (`-s`) | Environment override |
|---|---|---|
| GitHub | none | none: uses your `gh auth login` |
| GitLab | `reply-waiter-gitlab` | `GITLAB_TOKEN`, else `glab`'s sign-in for that host |
| Vercel | `reply-waiter-vercel` | `VERCEL_TOKEN`. Make one at vercel.com → Account Settings → Tokens, scoped to the team. |
| Netlify | `reply-waiter-netlify` | `NETLIFY_AUTH_TOKEN`. Make one at app.netlify.com → User settings → Applications → Personal access tokens. |
| Fly.io | `reply-waiter-fly` | `FLY_API_TOKEN`, else `flyctl`'s own sign-in (`fly auth login`). A read-only token: `fly tokens create readonly`. |
| Render | `reply-waiter-render` | `RENDER_API_KEY`. Make one at dashboard.render.com → Account Settings → API Keys. |
| Railway | `reply-waiter-railway` | `RAILWAY_API_TOKEN` (account or workspace token), else `RAILWAY_TOKEN` (project token). Make one at railway.com → Account Settings → Tokens. |
| Cloudflare Pages, Workers | `reply-waiter-cloudflare` | `CLOUDFLARE_API_TOKEN`, with Pages Read for Pages and Workers Scripts Read for Workers. Workers also use `wrangler login`. |
| Flux, Kargo | none | none: uses your kubeconfig, read-only (`kubectl get` only) |
| CARLOS | none | none: uses your `carlos auth login`. That sign-in can also deploy and promote, because CARLOS has no read-only one yet. The watcher only runs `carlos rollout status` and stores no credential. Not available in proxy mode. |

```bash
security add-generic-password -U -a "$USER" -s reply-waiter-vercel -l "VERCEL_TOKEN (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-netlify -l "NETLIFY_AUTH_TOKEN (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
security add-generic-password -U -a "$USER" -s reply-waiter-render -l "RENDER_API_KEY (reply waiter)" -w "$(pbpaste)" && pbcopy </dev/null && echo saved
```

Without a credential, the deploy isn't watched and the session is told once how to add one. If `flyctl`, `wrangler` or `carlos` is missing or signed out, the watch ends and the session is told once how to sign in. The same goes for `gh`. If `kubectl` is missing, or Flux or Kargo isn't installed on the cluster, the watch ends and the session is told once. When a provider or a cluster can't be read 5 times in a row, for example because of a wrong Vercel project or a timeout, the session is told once and the watch keeps trying until its time limit.

One watcher per machine polls every watched deploy (every `pollSeconds`, 60 by default) and hands each result to the session that owns the deploy. A second copy waits only for its own session's results, takes over polling if the first one exits, and a third copy for the same session exits at once. `node ~/.claude/hooks/deploy-watcher.mjs mute deploy` switches deploys off; `digest` lists what was switched off.

For Claude Code, [install the hooks](#install-for-claude-code) and enable both deploy entries in `settings.example.json`. Nothing is ever written to a provider or a cluster.

## Updating the hooks

Copying new hook files over old ones is enough. Each watcher that is still polling notices within 30 seconds that its file, or a module it imports, has changed, lets go of its locks and exits quietly, and the next turn's `Stop` hook starts the new code. Nothing wakes for this.

## Optional: a Wake server

If you run a Wake server, which receives Linear, Notion and GitHub webhooks and tells sessions when to wake, set `WAKE_URL` to its address. The Claude Code hook then asks Wake to watch the thread instead of checking it with your own tokens, and signs in with `cloudflared access token`. It also waits on any wait started with a Wake MCP server's `watch` tool. Without `WAKE_URL`, or when the Wake server can't take or keep the wait after a few tries, the hook checks the thread itself, as described above.

## Public API

These ESM imports are supported from the installed package.

```js
import { reviewThreadChanges } from '@dylans/reply-waiter/github-watcher.mjs';
import { isMainModule, writeJsonFile } from '@dylans/reply-waiter/wake-engine/index.mjs';

const { changes, next } = reviewThreadChanges(threads, previous);
```

Pass an array of GitHub review threads with `id`, `isResolved` and an optional `path`. Start with `{}` for `previous` and pass back `next` on the next poll. It maps current thread IDs to their resolution state. `changes` lists messages in input order for known threads that changed state. New or removed threads produce no message.

`isMainModule(import.meta.url)` returns whether Node started this file as the entry point. `writeJsonFile(file, value)` writes a JSON value to disk.

## The wake engine

`wake-engine/` holds what every waiter here shares, as zero-dependency ES modules that import only each other and `node:` builtins: the process lock, per-session state files, a session's scope from its transcript, claims and hand-offs, the one-decider marker, the takeover timer, and the asyncRewake and `UserPromptSubmit` helpers. The hooks reach it by the relative path `./wake-engine/index.mjs`, so a folder with the hook files and the `wake-engine` folder runs with no `node_modules`. Its API is in [wake-engine/README.md](wake-engine/README.md).

## Releasing

Releases are cut with changesets and published by CI; see [Releasing](https://github.com/dylans/reply-waiter#releasing) in the repository's README.

## Doctor: find out why nothing wakes you

```
npx @dylans/reply-waiter@latest doctor
```

`doctor` changes nothing. For Claude Code, Codex and opencode it shows each installed provider, where its credential came from (never the value), its last good check and how to fix any problem. During a [snooze](#snooze-dont-wake-me-for-a-while) it also shows when it ends, what gets through and how much is held.

| Result | Meaning |
| --- | --- |
| `ok` | The hooks are in place, a credential was found and a check has worked. |
| `unchecked` | It is set up, but no check has been recorded yet, so nothing proves it works. A new install shows this until its first check. |
| `warning` | It still works, but something needs a look: an older hook file, a failed check or no check in the last day. |
| `broken` | It can't wake you: a missing hook or file, a config file that doesn't parse, no credential, an expired or refused sign-in, or three failed checks in a row. |
| `not set up` | A full install includes it, but it has no credential or config file yet. A provider you name with `--only` is `broken` until it has its credential. |

- `--online` also tests the credentials with one read per service. It skips Figma, Atlassian and Microsoft, and, through the credential proxy, Notion and Google. Without this flag, doctor contacts only the local credential proxy and the sign-in commands on your machine.
- `--json` prints the same report as JSON.
- The exit code is 1 when something is broken. Warnings, unchecked providers and providers you haven't installed or set up exit 0.
- Run it through `npx` to compare your installed files with the latest version. The installed copy, `node ~/.claude/hooks/cli.mjs doctor`, checks everything else.
- Watchers check only while a session waits for you, so an old check is normal when no session is open.

Each watcher saves its last good check and last error in `health-*.json` in the state directory. Doctor ignores records older than a week.

## Checking it

See [Adding a feature](https://github.com/dylans/reply-waiter#adding-a-feature) for the adapter, registry and packaging steps. To check the generated settings without writing files, run `node scripts/watcher-config.mjs --check` from `packages/reply-waiter`.

- `npm test`, from the repository root or this folder, runs the unit tests for the Claude Code and Codex hooks, the opencode plugin and the engine. They use a fake API and no network.
- `npm test` also checks for unused exports. To run just that check here, use `node --experimental-vm-modules scripts/unused-exports.mjs`. Node links the modules without running the hooks. The check counts named imports, re-exports, namespace properties and literal dynamic imports in the package, tests and development scripts. CLI commands and hook files run directly, so they need no importer. The check exempts the [public thread helper](#public-api). The separately published wake engine has its own public API.
- To see what Claude Code hands the hook on a real call, set `REPLY_WAITER_LOG=/some/file.jsonl`. Each call's input is appended there.
- Waits and the list of the agent's comments live in `~/.cache/reply-waiter`. Set `REPLY_WAITER_STATE_DIR` to move them.

## Not checked yet

- Codex watcher delivery and routing across agents have fixture coverage. Live checks against the services are still pending.
- Linear and Notion still need a live check that a person's reply wakes the waiting session.
- Microsoft Teams, Outlook and SharePoint still need a live sign-in and reply. Tests use recorded responses. The SharePoint comment endpoint is undocumented.
- Amadan still needs a live check that a new assignment or branch event wakes the intended session. The dry run covered reads only.
- `codex queue` in Codex CLI 0.177.4 offers no delivery receipt or `--json` output. Exit code 0 cannot confirm the session read the message.
- Codex still needs a live check of optional `block` delivery and of the tool input and response fields for a real comment thread.
- The `CODEX_THREAD_ID` sender fallback is unverified in a live Codex session. When sending from Codex, pass `--from-session <id>` with the session ID from `reply-waiter list`.

- opencode: a live test on version 2.6.7 confirmed three things. A plugin in a `plugins` folder loads and sees each finished shell command. A synthetic message wakes an idle session. A busy session answers it right after its current reply. The rest follows opencode's source and passes tests with a stand-in for opencode, and still needs a live run:
  - this plugin and its wakes, from install to a real reply
  - `opencode api` reaching the shared server, and starting it when it's stopped
  - telling the shared server from a private one, and `REPLY_WAITER_OPENCODE_SERVER`
  - the turn-end events, the prompt hook, subagent sessions and MCP tool names
  - wakes for a session that opencode has unloaded after an hour without use
  - `OPENCODE_SESSION_ID` as the sender of a peer message

## License

Apache License 2.0. See [LICENSE](LICENSE).
