---
'@dylans/reply-waiter': patch
---

The GitHub and GitLab watchers miss fewer notices.

- A command runner passed to `makeGh` or `makeGhJson` is always used, even with the credential proxy on, so the test suite never reaches a live account.
