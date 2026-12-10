---
"@dylans/agent-wake-engine": minor
"@dylans/reply-waiter": patch
---

The engine sends hook errors to GlitchTip or Sentry: `errorReporter` and `reportUncaught` moved into it from reply-waiter, with the environment variable, Keychain item, logger and release passed in, so other hook sets can report under their own names. reply-waiter reports exactly as before, through the engine.
