---
"@dylans/reply-waiter": patch
---

Every GitLab call now sends its token one way, through a shared helper: Bearer first, retried once as a private token on a 401. The deploy watcher's GitLab deployments and merge lookups and the 👀 review claim on merge requests now work with the token `glab auth login` saves.
