---
"@dylans/reply-waiter": minor
---

Hooks report crashes and failing polls to GlitchTip or Sentry when `REPLY_WAITER_SENTRY_DSN` or the `reply-waiter-sentry-dsn` Keychain item holds a DSN, and send nothing without one. Tokens, email addresses and the home folder are taken out of each report, and a failed send never changes what the hook does. `error-report.mjs` joins the installed hook files.
