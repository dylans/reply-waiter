---
'@dylans/reply-waiter': patch
---

GitHub lists longer than 100 items load through the credential proxy again, so one pull request with more than 100 checks no longer stops every GitHub notice. When three checks in a row fail, the GitHub watcher says so once.
