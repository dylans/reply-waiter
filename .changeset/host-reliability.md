---
'@dylans/reply-waiter': patch
---

The GitHub and GitLab watchers miss fewer notices.

- A command runner passed to `makeGh` or `makeGhJson` is always used, even with the credential proxy on, so the test suite never reaches a live account.
- When the session that polls GitHub, GitLab, GlitchTip, Sentry or Granola wakes or ends, one waiting session takes over polling.
- A failed first GitHub check is retried instead of ending the watcher. When `gh` is missing or signed out, the watcher says so once and stops.
