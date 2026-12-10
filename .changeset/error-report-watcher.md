---
"@dylans/reply-waiter": minor
---

`sentry-watcher.mjs` wakes the session working on a GlitchTip or Sentry project when one of its issues is new, comes back, spikes or is assigned to you, each switchable in `sentry.json`. Issues go to the live session whose repository or folder matches the project, and anything unmatched goes to the digest. It polls by default, or waits on a Wake server for webhook-driven targets. A new `issue` preset kind wakes engineers and infra and sends issues to the digest for product and design.
