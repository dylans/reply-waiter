---
"@dylans/reply-waiter": patch
"@dylans/agent-wake-engine": patch
---

Fix the Claude Code thread matcher printed by the installer. If you copied the affected settings, replace the thread matcher with the one from `reply-waiter install --dry-run` and restart Claude Code.

Idle Claude hooks now respect changes to peer delivery settings. Codex defers batched messages until the next turn ends and keeps pending peer messages if the queue command throws. Folder routing now handles filesystem roots and parent segments.
