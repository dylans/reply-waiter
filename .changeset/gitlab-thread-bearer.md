---
"@dylans/reply-waiter": patch
---

Following a GitLab thread works with the token `glab auth login` saves: requests send it as a Bearer header, and a token GitLab refuses that way is retried once as a private token.
