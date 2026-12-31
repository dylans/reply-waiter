# @dylans/reply-waiter

## 0.23.1

### Patch Changes

- f96d449: - With `autoRerun` on, a GitHub job is no longer rerun while another run of the same workflow is live on that commit. In a shared concurrency group with `cancel-in-progress`, the rerun canceled the live run. The rerun waits, without using up an attempt, until the live run ends.

## 0.23.0

### Minor Changes

- 00c5d08: - `reply-waiter install --opencode` adds opencode as a third agent beside Claude Code and Codex. It needs opencode version 2 (`@opencode/cli`).
  - Replies, reviews, checks, deploys, issues, meeting notes and peer messages wake the opencode session that started the work. Routing, snooze and role presets cover all three agents, and `--only` picks providers without editing `opencode.json`.
  - `doctor` checks the opencode plugin, its provider list and the opencode version. An installed copy no longer reports hook files it doesn't have itself as different.

## 0.22.0

### Minor Changes

- 9ddeda3: - `reply-waiter snooze 2h --except deploy` holds every other wake on this machine, for Claude Code and Codex, and delivers what it held as one wake when it ends. `--until 16:30`, `snooze status` and `snooze off` work too, for up to 7 days.
  - Checks and waits go on during a snooze, held updates stay with their session, and `doctor` shows when the snooze ends and what gets through.
  - The example settings give waiting hooks a `timeout` of 691200 seconds (8 days). Raise it in your own settings if you snooze for a day or more, or an idle session gets held updates only at its next turn.

### Patch Changes

- 2b21062: - A GitHub check that is rerun on the same commit and fails again now gives a second alert, even if it was green in between. After upgrading, a pull request that is already failing may be reported once more.
  - With `holdReviewRequests` on, a GitHub review request sent to you by name arrives while another reviewer is asking for changes. Only reminders are held, as GitLab already did.

## 0.21.1

### Patch Changes

- e3e8e7a: Amadan waits fit teams that answer over days:

  - Discussions and branches are watched for 14 days, in Claude Code and Codex. Other services keep 24 hours.
  - The hook and `doctor` now say whether `amadan` isn't on the hook's PATH or is installed but not signed in, with the fix for each. The thread is saved and watched once the problem is fixed, for every service with a missing credential.
  - Signing out, or a hub that can't be reached, no longer ends or skips a wait.
  - Different watched branches in one repo share one list call per check.
  - When a session ends, its waiter stops and leaves the reply for the session to hear when it resumes.

- 426f863: The deploy watcher misses fewer deploys and gives fewer wrong results.

  - `git push origin HEAD`, an earlier `cd` in the same command, and tools started with `npx -y`, `wrangler@4`, `pnpm`, `yarn` or `timeout` are now read correctly.
  - `git stash push`, a push with nothing to send, `gh pr merge --disable-auto` and a refused merge no longer start a watch.
  - GitHub Actions uses the newest run of each workflow and reports a skipped deploy as skipped. Without `workflow` in `deploy.json`, only a workflow with "deploy" or "CD" in its name counts as the deploy, and the session is told once when there is none.
  - A replaced GitHub deployment counts as finished. A removed Railway deployment is no longer called a failure.
  - A deploy command that runs for more than a minute no longer loses its deploy.
  - Flux HelmReleases report success. A Kustomization that already moved on to a newer commit finishes, and so does one that was ready before the first check.
  - The 2-hour limit starts again when a merge lands.
  - A signed-out `gh` is reported. When a provider or cluster can't be read 5 times in a row, the session is told once and the watch keeps trying, so one `kubectl` timeout no longer ends it.
  - The result for a session that has ended goes to the next Claude Code session after 30 minutes.
  - Vercel deploys are found for repositories on GitLab and Bitbucket too.

- fb3019f: The GitHub and GitLab watchers miss fewer notices.

  - A command runner passed to `makeGh` or `makeGhJson` is always used, even with the credential proxy on, so the test suite never reaches a live account.
  - When the session that polls GitHub, GitLab, GlitchTip, Sentry or Granola wakes or ends, one waiting session takes over polling.
  - A failed first GitHub check is retried instead of ending the watcher. When `gh` is missing or signed out, the watcher says so once and stops.
  - "All checks passed" on your own GitHub pull requests now needs every check to end as success, neutral or skipped, and every commit status to succeed. A cancelled or stale run stops counting once a newer run of the same check from the same app exists on that commit. Failing commit statuses and startup failures are reported as failing checks.
  - GitLab reads each merge request's notes from the newest back to the last one it saw, so comments past the first 100 notes arrive.
  - One pull request or merge request that fails to load no longer hides the others. It keeps its place, catches up when it loads again, and is reported after three failures in a row.
  - GitHub feedback that lands while a poll is reading reviews and comments is no longer lost.
  - Feedback posted just before one of your pull requests merges or closes arrives with that notice.
  - Reading or searching for something named "publish" no longer moves the pull requests it prints to that session.
  - `review check` leaves out the author's own 👀.
  - A queued review stays queued when GitHub cannot be read, instead of disappearing.
  - The GitLab watcher says so once when three checks of a project in a row fail, or when it has no token for it.
  - Two timeline events on one GitHub pull request in the same second are both reported.
  - A claim or bound pull request matches the configured repository name in any letter case.
  - Saved GitHub state drops closed pull requests and stores a hash of each description instead of its text.

- fb3019f: A lock released while another process is claiming it can no longer end up with two owners.
- a24bf62: Waits on other services lose fewer replies and say when a sign-in has expired.

  - An expired sign-in is named once a day per service in each session, now including Slack, Google, Microsoft, GlitchTip, Sentry and Granola. The wait is kept and carries on once the sign-in is renewed. Only a thread the service refuses ends a wait.
  - An expired Microsoft sign-in on SharePoint is no longer reported as missing permission, and the credential proxy passes an expired Google or Microsoft sign-in on as such.
  - GlitchTip and Sentry projects with more than 100 open issues no longer report issues as coming back when only their order changed. A new issue that is already assigned to you is one line instead of two.
  - One Granola note that can't be read no longer holds back the others, and a note that matches only after it is renamed is reported.
  - Every Amadan discussion with a new reply is read, still at most ten per check. A review opened and decided between two checks is reported.
  - A Discord reply in a busy channel is found even when every check runs in a new process.
  - Teams no longer wakes a session on your own messages.
  - An edit to an old Confluence reply no longer counts as a new reply, and a failed lookup of people is tried again.
  - The Google and Microsoft sign-ins are saved to Keychain without putting the token on the command line.

## 0.21.0

### Minor Changes

- d5165f8: Watch CARLOS deploys, on hosted and self-hosted consoles. A `carlos deploy` that returns before its rollout ends wakes the session when the build is live, failed, replaced or can't be followed, read with `carlos rollout status`.
- b473b91: Add `reply-waiter doctor`, a read-only check of the installed hooks, credentials, config files, last polls, leftover locks and credential proxy. It says how to fix each problem and exits 1 when something is broken. Use `--online` to test the credentials and `--json` for scripts. The watchers now record their last good poll and last error in the state directory.

### Patch Changes

- d5165f8: An Amadan branch landed with `amadan branch merge -squash` and then deleted is reported as merged. It was reported as closed or abandoned.
- 7142634: Replies are harder to miss:

  - A second reply sent while the agent is working now arrives, in Claude Code and Codex.
  - One brief refusal or rate limit no longer ends a wait. The hook says so when it stops watching a thread, and at most once a day per service in each session when checks keep failing.
  - Codex restarts its background worker at the end of a turn when replies are still pending, and a running worker notices sources you turn on later.
  - Hooks that run at the same time no longer overwrite each other's lists of comments and threads.
  - A reply handed between sessions more than once still reaches the next one, or the digest.
  - When a Wake server is unavailable, the hook checks the thread itself.

  Reply text now arrives quoted line by line. Google sign-in uses `state` and PKCE and ignores unrelated requests. State files are readable only by you, and a lock left by a process that has ended is freed even if its process ID is in use again.

- d5165f8: Deploy commands with shell redirects, such as `git push 2>&1 | tail`, start a deploy watch. The redirect was read as an argument before.

## 0.20.5

### Patch Changes

- 741e75a: GitLab tokens now go only over HTTPS and only to gitlab.com, a host you set up, or a host `glab` is signed in to. The check also covers waits saved by older versions, and each self-hosted GitLab uses its own token first. Atlassian credentials go only to Atlassian Cloud addresses.

  If you use a self-hosted GitLab with only `GITLAB_TOKEN`, sign in to that host with `glab`, or set its `host` in `~/.config/reply-waiter/gitlab.json`.

## 0.20.4

### Patch Changes

- fd47957: GitHub lists longer than 100 items load through the credential proxy again, so one pull request with more than 100 checks no longer stops every GitHub notice. When three checks in a row fail, the GitHub watcher says so once.

## 0.20.3

### Patch Changes

- bd02667: Restore the `reviewThreadChanges` export from `github-watcher.mjs` with the same inputs and result as 0.4.0.

## 0.20.2

### Patch Changes

- 095cd7a: Allow configured self-hosted GlitchTip, Sentry and GitLab origins in the credential proxy. Keep credentials separate, reload host changes, show custom origins in proxy status and send hook errors to the configured GlitchTip DSN.

## 0.20.1

### Patch Changes

- 585a536: Let Claude watchers run a single poll with `--once`. The shared delivery tests now wait for both polls to finish and check that a handoff wakes exactly one session.

## 0.20.0

### Minor Changes

- 9315722: Add an opt-in local credential proxy for Claude Code and Codex. Use `proxy start`, `proxy status` and `proxy stop` to manage it, or request startup at macOS login with `install --proxy-login`.

## 0.19.0

### Minor Changes

- acc4b2f: Use queue delivery by default for Codex installs and upgrades. Keep explicit mode settings and print how to return to Stop mode.

## 0.18.0

### Minor Changes

- 6be17e8: Group GitHub notices by pull request, skip repeated alerts and changes the receiving session made, and add `quiet-report` to show which rules reduced wakes.

## 0.17.3

### Patch Changes

- 92b151d: Install and refresh `cli.mjs` alongside Claude Code and Codex hooks so the local CLI runs and lists `routing` and `follow`.

## 0.17.2

### Patch Changes

- f4ebb59: Keep live PR, MR, Amadan branch and deploy owners when another agent pushes. Use `reply-waiter follow <url> [--session <id>]` to move a PR or MR to a different session.

## 0.17.1

### Patch Changes

- fc84520: Include the pull request number in GitHub review handoffs. When the polling session cannot take an unclaimed review, prefer the most recently active eligible session for that repository.

## 0.17.0

### Minor Changes

- 0b32b26: Route new work to the Claude Code or Codex agent that handled it most recently. Keep updates with the owning session, hold work when the selected agent is away, and inspect the decision with `reply-waiter routing`. The mailbox filter now receives the target session as its second argument.

## 0.16.1

### Patch Changes

- 35c66ea: Accept `install --only errors` as an alias for `sentry`. Existing Claude Code and Codex hooks that use `errors` or `replies` keep working after an upgrade.

## 0.16.0

### Minor Changes

- 1ec4ca9: Choose providers and groups with `install --only`, save a role preset with `--profile`, or combine both for Claude Code or Codex. Preview the changes with `--dry-run` and rerun to add features without duplicating hooks. The shared reply hook skips unselected services before looking up credentials. Mailboxes can leave unselected entries for another session.

## 0.15.0

### Minor Changes

- 20364b9: Enable individual watchers for Codex at turn end or through the queue. Claude Code remains the default. Both agents share ownership and polling state. The wake engine now serializes mailbox updates with a file lock.

## 0.14.3

### Patch Changes

- 5119d28: Deliver replies from the same poll together in chronological order. Keep distinct GitHub comments that share a timestamp and report checks waiting for maintainer approval separately from failures.

## 0.14.2

### Patch Changes

- d69d2ec: Deliver Amadan discussion replies to Codex through the Amadan CLI, including replies to branch review requests. Only send Notion lookups for Notion threads.

## 0.14.1

### Patch Changes

- 42ef069: GitHub and GitLab cancellation alerts show retry commands without a restriction by default. Set `retryCommands` to `"user"` to reserve retries for yourself. Opt in with `autoRerun` to retry cancelled duplicates or failed jobs matching a name pattern, once per job name and head by default.

## 0.14.0

### Minor Changes

- 365d29f: Run `reply-waiter install --codex` to copy the hooks and create a fresh Codex hook configuration. Existing settings are preserved.
- 5a60821: Register host-specific GitHub, GitLab and Amadan notifications alongside shared review features. Share hook input parsing and watcher setup while preserving notification order, saved state and API call counts.

  Some internal helpers are no longer exported. If you import helpers directly from individual hook modules, check those imports before upgrading. The documented CLI and hook commands are unchanged.

### Patch Changes

- 42393b4: Separate Amadan branch, discussion and CI reads from the thread hook's notification decisions.
- 499cd2a: Stop review CI notifications when you approved after claiming a GitHub pull request or GitLab merge request, including approvals before the next poll or release.

  Record already-complete heads silently and suppress completion notices during a review hold.

- c3eb96b: Move GitHub watcher reads into a repository-scoped adapter while preserving notification behavior and API request counts.
- ccb21e1: Route GitLab watcher reads through a project adapter and declare which reads GitHub and GitLab support.
- 61982cf: Share repeated GitHub and GitLab reads within a poll. Recheck the current head before sending a CI completion notice.
- e8b2798: Skip GitHub readiness notices while a pull request is already in the merge queue.
- 7147504: Skip repeat GitHub readiness queries for queued pull requests for up to ten minutes. Recheck sooner on a new head, a change in mergeability or a queue removal.
- 8d83001: Share cancellation notices and the final review CI head check across GitHub and GitLab. Keep GitLab's handling of superseded pipelines.
- abe143d: Use one rule for GitHub and GitLab review CI notifications. Keep the existing pending checks and delivery history across upgrades.
- 7147504: Share commit summaries across GitHub and GitLab and keep each review feature responsible for its saved state.
- e8b2798: Share review holds and claim checks across GitHub and GitLab. Keep existing review notifications and saved state compatible.
- d5613c1: Share readiness tracking across GitHub and GitLab while preserving notification timing, queue checks and saved state.
- 809fb01: Generate GitHub and GitLab watcher defaults, example settings and the README reference from one schema. Existing configurations keep their behavior.

## 0.13.0

### Minor Changes

- 005176e: Report merged and abandoned Amadan branches. Add optional review inbox, squash detection, handoff and dependency notifications.
- 88c0e85: Register and list local peer names and resolve them when sending.
- 21b489b: Request and link peer replies with persistent deadlines and one overdue reminder.
- 00e1fa2: Send a local text attachment and verify its stored copy by SHA-256.
- a13bc78: Pause rapid alternating peer replies until a human turn.
- 5a0e31a: Report finished checks on changes you review on GitHub and GitLab with the optional `watchReviewCI` setting.
- 6e4abec: Hold review reminders while another reviewer requests changes on GitHub and GitLab with the optional `holdReviewRequests` setting.
- 4a32e17: Flag cancelled duplicate checks on GitHub and GitLab with the optional `flagCancelledRuns` setting.
- f0b3c07: Show commit subjects since review on GitHub and GitLab with the optional `showCommitSubjects` setting.
- 42746bd: Notify authors when their changes are ready on GitHub and GitLab with the optional `watchReady` setting.

### Patch Changes

- 6b385fb: Follow checks after an external claim release on GitHub and GitLab and reuse GitHub check runs across notices.

## 0.12.0

### Minor Changes

- 0a80ab5: Show failing or cancelled checks and run links when GitHub removes a pull request from the merge queue. Include verified batch members and earlier failures when available.

## 0.11.0

### Minor Changes

- 15d3f70: Opt in to read-only Slack polling to send your own messages and thread replies to the session working in a configured folder. Other people’s messages and file names are quoted as context only.

## 0.10.0

### Minor Changes

- 1472dd4: Choose which GitLab merge requests to review, batch, ignore or flag for a human with optional ordered `reviewRules`. Feedback on your own work keeps its usual route.

## 0.9.0

### Minor Changes

- f5383c4: Use optional GitHub `reviewRules` to ignore, flag for a human, queue or request a review. Preview a decision with `reply-waiter review explain <PR URL>`.
- 65af6f8: Set `openReviewTabs` to `true` to open GitHub’s changes page once per commit when someone requests your review directly. Set `openReviewTabsQuietHours` to skip tabs during a time range in your chosen time zone.

### Patch Changes

- dfac9d3: The Sentry watcher asks for issues without a sort, so GlitchTip no longer refuses every poll with a 422.

## 0.8.2

### Patch Changes

- 6616e6c: Fix the Claude Code thread matcher printed by the installer. If you copied the affected settings, replace the thread matcher with the one from `reply-waiter install --dry-run` and restart Claude Code.

  Idle Claude hooks now respect changes to peer delivery settings. Codex defers batched messages until the next turn ends and keeps pending peer messages if the queue command throws. Folder routing now handles filesystem roots and parent segments.

## 0.8.1

### Patch Changes

- cf6c2be: README: an open Claude Code session needs a restart, not /hooks, to pick up the peer hook; peer messages have now made a real round trip each way.

## 0.8.0

### Minor Changes

- 5d4f73e: Peer messages: a Claude Code or Codex session can send a short message to another session on the same machine, by session id or folder. Claude Code wakes through a new `Stop` hook; Codex continues the turn, or gets `codex queue` in queue mode. Messages are framed as information from another agent with no user authority, capped per pair (6 an hour, 24 a day) and at 4 KB, acknowledgements never wake, and forwarding to a third session is refused. `mute peer` switches them off. The wake engine now exports `insideFolder` and `sessionFor`.

## 0.7.1

### Patch Changes

- 191ab5a: Long-running watchers exit quietly when their code changes. Each hook hashes its own file and the local modules it imports, and when an install replaces one, it releases its locks and exits 0 without waking anyone, so the next turn starts the new code instead of the old process holding the lock for up to a day.
- cf4194b: Every GitLab call now sends its token one way, through a shared helper: Bearer first, retried once as a private token on a 401. The deploy watcher's GitLab deployments and merge lookups and the 👀 review claim on merge requests now work with the token `glab auth login` saves.

## 0.7.0

### Minor Changes

- 9bcbc64: Granola filters can each name a folder, so a matching meeting note wakes only a session working there. A new GitLab watcher wakes the session working on a project for new and ready merge requests, new issues, comments and reviews on merge requests, and failed pipelines on your own merge requests, with an option to follow only the merge requests that involve you.

### Patch Changes

- 3b29479: Following a GitLab thread works with the token `glab auth login` saves: requests send it as a Bearer header, and a token GitLab refuses that way is retried once as a private token.

## 0.6.0

### Minor Changes

- ef6d4d4: Wake on Amadan: a reply in a discussion the agent posted in, a review verdict on its branch, and that branch's CI failing or turning green, read through the amadan CLI and its own sign-in, on amadan.net or a self-hosted hub.
- ea25905: The deploy watcher now follows Fly.io, Render, Railway, Cloudflare Workers and Cloudflare Pages deploys, started by `fly deploy`, `render deploys create`, `railway up`, `wrangler deploy`, `wrangler pages deploy`, or a merge or push for Render, Railway and Pages.

### Patch Changes

- f7ae387: Taking over a lock whose holder died could leave two owners: a claimant that renamed a live lock away to check it could put it back over a lock another process had just taken. Takeover now goes through a separate takeover lock and never moves a live lock.
- 53ad8f6: The npm package now ships drive-comments.mjs. 0.5.0 left it out, so an npm install of 0.5.0 fails to load reply-waiter.mjs.

## 0.5.0

### Minor Changes

- 8a7d3eb: New deploy watcher: a merge, push or deploy command starts a watch on GitHub Deployments, GitHub Actions, GitLab, Vercel, Netlify, Flux or Kargo, and the session wakes when that deploy finishes or fails. A failed deploy wakes under every preset that does not switch deploys off.
- 07c4c7b: A message the agent posts in Discord now wakes the session when someone replies to it, mentions the agent, or writes in the same thread. It reads a bot token from DISCORD_BOT_TOKEN or the reply-waiter-discord Keychain item.
- 078004d: A reply to a comment the agent left in Google Docs, Sheets or Slides, or someone resolving or reopening it, wakes the session. The Google sign-in now asks for read-only Drive access, and a sign-in saved before this gets a one-time notice to sign in again.
- d7d029f: A reply to a comment the agent posted in Jira or Confluence now wakes the session. It reads an Atlassian email and API token from `ATLASSIAN_EMAIL` and `ATLASSIAN_API_TOKEN` or the Keychain item `reply-waiter-atlassian`.
- 64ec417: A reply in a Microsoft Teams thread or chat, a new email from someone else in an Outlook conversation, or a reply to a SharePoint page comment now wakes the session that posted it. Sign in once with `node microsoft-sign-in.mjs` using your own Entra app, adding `--sharepoint <host>` for SharePoint.

## 0.4.1

### Patch Changes

- f00a519: sentry-watcher keeps one waiting copy per session. Before, every turn started a copy that waited up to 24 hours, so a busy session piled up hundreds of them.

## 0.4.0

### Minor Changes

- d79195a: Review claims: someone else's 👀 on a teammate's pull request holds back its review wake for `reviewClaimHours` (default 4) and puts one line in the digest instead, and `reply-waiter review check|claim|release <url>` reads, adds or removes 👀 on GitHub pull requests and GitLab merge requests.

## 0.3.0

### Minor Changes

- 7dddfa5: Both packages now require Node 22 or later, since Node 18 and 20 are past end of life. Every pull request runs the tests on Node 22 and 24.

### Patch Changes

- 5cc650d: The engine sends hook errors to GlitchTip or Sentry: `errorReporter` and `reportUncaught` moved into it from reply-waiter, with the environment variable, Keychain item, logger and release passed in, so other hook sets can report under their own names. reply-waiter reports exactly as before, through the engine.

## 0.2.0

### Minor Changes

- b1ece3e: `sentry-watcher.mjs` wakes the session working on a GlitchTip or Sentry project when one of its issues is new, comes back, spikes or is assigned to you, each switchable in `sentry.json`. Issues go to the live session whose repository or folder matches the project, and anything unmatched goes to the digest. It polls by default, or waits on a Wake server for webhook-driven targets. A new `issue` preset kind wakes engineers and infra and sends issues to the digest for product and design.
- f139404: Hooks report crashes and failing polls to GlitchTip or Sentry when `REPLY_WAITER_SENTRY_DSN` or the `reply-waiter-sentry-dsn` Keychain item holds a DSN, and send nothing without one. Tokens, email addresses and the home folder are taken out of each report, and a failed send never changes what the hook does. `error-report.mjs` joins the installed hook files.

## 0.1.0

### Minor Changes

- a855ef3: First release on npm. `@dylans/agent-wake-engine` holds what the waiters share: the process lock, per-session state files with a caller-chosen directory and file-name pattern, mailboxes, claims and hand-offs, the one-decider marker, scope from the transcript, the takeover timer, the digest and the asyncRewake and `UserPromptSubmit` helpers. `@dylans/reply-waiter` carries a copy of the engine, installs with `npx @dylans/reply-waiter install`, sends a reply whose session ended to the next live session or the digest for every thread source, applies role presets to Granola meeting notes, and reports GitLab pipelines turning green and discussions being resolved.
