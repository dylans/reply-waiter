---
"@dylans/reply-waiter": minor
"@dylans/agent-wake-engine": minor
---

Peer messages: a Claude Code or Codex session can send a short message to another session on the same machine, by session id or folder. Claude Code wakes through a new `Stop` hook; Codex continues the turn, or gets `codex queue` in queue mode. Messages are framed as information from another agent with no user authority, capped per pair (6 an hour, 24 a day) and at 4 KB, acknowledgements never wake, and forwarding to a third session is refused. `mute peer` switches them off. The wake engine now exports `insideFolder` and `sessionFor`.
