# reply-waiter

A Claude Code hook that wakes a session when someone replies to a comment the agent posted in Linear or Notion.

An agent asks something in a Linear issue or on a Notion page, then ends its turn. Without this, it never hears the reply until you tell it to look. With it, the hook waits in the background. When a person replies in that thread, Claude Code starts a new turn with the reply in it. The session has to stay open.

## How it works

- It runs after each Linear `save_comment` or Notion `notion-create-comment` call, through Claude Code's `asyncRewake`.
- It finds the comment's thread and checks it every 30 seconds through the Linear or Notion API.
- A reply means a newer comment in that thread that the agent didn't post and an app didn't post. The hook keeps a list of every comment the agent posts in the session, so the agent's own follow-ups never count.
- On a reply, the hook exits with code 2 and prints who replied and what they said, which wakes the session.
- It gives up after 24 hours, or when the key stops working.
- One wait per thread per session.

## Install

```bash
mkdir -p ~/.claude/hooks
cp reply-waiter.mjs ~/.claude/hooks/
```

Merge the `hooks` block from `settings.example.json` into `~/.claude/settings.json`, then restart Claude Code.

Set the keys in the environment Claude Code starts from:

| Variable | Where it comes from |
|---|---|
| `LINEAR_API_KEY` | Linear → Settings → Security & access → Personal API keys |
| `NOTION_TOKEN` | An internal integration at notion.so/profile/integrations with **Read comments** turned on, added to each page through the page's Connections menu |

Without a key, the hook only notes the comment and does nothing else.

## Checking it

- `npm test` runs the unit tests. They use a fake API and no network.
- To see what Claude Code hands the hook on a real call, set `REPLY_WAITER_LOG=/some/file.jsonl`. Each call's input is appended there.
- Waits and the list of the agent's comments live in `~/.cache/reply-waiter`. Set `REPLY_WAITER_STATE_DIR` to move them.

## Not checked yet

- The Linear and Notion MCP results it parses were written from their tool descriptions, not real calls. The first real call with `REPLY_WAITER_LOG` set will show whether the comment and thread are found.
- The Linear query (`comment(id) { children }`) follows the public schema, but hasn't been run against a real key yet.
