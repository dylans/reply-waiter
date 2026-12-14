---
"@dylans/reply-waiter": minor
---

New deploy watcher: a merge, push or deploy command starts a watch on GitHub Deployments, GitHub Actions, GitLab, Vercel, Netlify, Flux or Kargo, and the session wakes when that deploy finishes or fails. A failed deploy wakes under every preset that does not switch deploys off.
