---
'@dylans/reply-waiter': patch
---

Deploy commands with shell redirects, such as `git push 2>&1 | tail`, start a deploy watch. The redirect was read as an argument before.
