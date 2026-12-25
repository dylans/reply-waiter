---
'@dylans/reply-waiter': minor
---

- `reply-waiter install --opencode` adds opencode as a third agent beside Claude Code and Codex. It needs opencode version 2 (`@opencode/cli`).
- Replies, reviews, checks, deploys, issues, meeting notes and peer messages wake the opencode session that started the work. Routing, snooze and role presets cover all three agents, and `--only` picks providers without editing `opencode.json`.
- `doctor` checks the opencode plugin, its provider list and the opencode version. An installed copy no longer reports hook files it doesn't have itself as different.
