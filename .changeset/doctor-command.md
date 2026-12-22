---
'@dylans/reply-waiter': minor
---

Add `reply-waiter doctor`, a read-only check of the installed hooks, credentials, config files, last polls, leftover locks and credential proxy. It says how to fix each problem and exits 1 when something is broken. Use `--online` to test the credentials and `--json` for scripts. The watchers now record their last good poll and last error in the state directory.
