---
'@dylans/reply-waiter': patch
---

- A GitHub check that is rerun on the same commit and fails again now gives a second alert, even if it was green in between. After upgrading, a pull request that is already failing may be reported once more.
- With `holdReviewRequests` on, a GitHub review request sent to you by name arrives while another reviewer is asking for changes. Only reminders are held, as GitLab already did.
