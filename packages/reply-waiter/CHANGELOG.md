# @dylans/reply-waiter

## 0.2.0

### Minor Changes

- b1ece3e: `sentry-watcher.mjs` wakes the session working on a GlitchTip or Sentry project when one of its issues is new, comes back, spikes or is assigned to you, each switchable in `sentry.json`. Issues go to the live session whose repository or folder matches the project, and anything unmatched goes to the digest. It polls by default, or waits on a Wake server for webhook-driven targets. A new `issue` preset kind wakes engineers and infra and sends issues to the digest for product and design.
- f139404: Hooks report crashes and failing polls to GlitchTip or Sentry when `REPLY_WAITER_SENTRY_DSN` or the `reply-waiter-sentry-dsn` Keychain item holds a DSN, and send nothing without one. Tokens, email addresses and the home folder are taken out of each report, and a failed send never changes what the hook does. `error-report.mjs` joins the installed hook files.

## 0.1.0

### Minor Changes

- a855ef3: First release on npm. `@dylans/agent-wake-engine` holds what the waiters share: the process lock, per-session state files with a caller-chosen directory and file-name pattern, mailboxes, claims and hand-offs, the one-decider marker, scope from the transcript, the takeover timer, the digest and the asyncRewake and `UserPromptSubmit` helpers. `@dylans/reply-waiter` carries a copy of the engine, installs with `npx @dylans/reply-waiter install`, sends a reply whose session ended to the next live session or the digest for every thread source, applies role presets to Granola meeting notes, and reports GitLab pipelines turning green and discussions being resolved.
