---
'@dylans/reply-waiter': minor
---

- `reply-waiter snooze 2h --except deploy` holds every other wake on this machine, for Claude Code and Codex, and delivers what it held as one wake when it ends. `--until 16:30`, `snooze status` and `snooze off` work too, for up to 7 days.
- Checks and waits go on during a snooze, held updates stay with their session, and `doctor` shows when the snooze ends and what gets through.
- The example settings give waiting hooks a `timeout` of 691200 seconds (8 days). Raise it in your own settings if you snooze for a day or more, or an idle session gets held updates only at its next turn.
