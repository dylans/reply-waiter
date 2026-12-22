---
'@dylans/reply-waiter': patch
---

The GitHub and GitLab watchers miss fewer notices.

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
