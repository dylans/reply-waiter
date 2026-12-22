---
'@dylans/reply-waiter': patch
---

GitLab tokens now go only over HTTPS and only to gitlab.com, a host you set up, or a host `glab` is signed in to. The check also covers waits saved by older versions, and each self-hosted GitLab uses its own token first. Atlassian credentials go only to Atlassian Cloud addresses.

If you use a self-hosted GitLab with only `GITLAB_TOKEN`, sign in to that host with `glab`, or set its `host` in `~/.config/reply-waiter/gitlab.json`.
