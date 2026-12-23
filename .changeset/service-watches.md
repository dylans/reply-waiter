---
'@dylans/reply-waiter': patch
---

Waits on other services lose fewer replies and say when a sign-in has expired.

- An expired sign-in is named once a day per service in each session, now including Slack, Google, Microsoft, GlitchTip, Sentry and Granola. The wait is kept and carries on once the sign-in is renewed. Only a thread the service refuses ends a wait.
- An expired Microsoft sign-in on SharePoint is no longer reported as missing permission, and the credential proxy passes an expired Google or Microsoft sign-in on as such.
- GlitchTip and Sentry projects with more than 100 open issues no longer report issues as coming back when only their order changed. A new issue that is already assigned to you is one line instead of two.
- One Granola note that can't be read no longer holds back the others, and a note that matches only after it is renamed is reported.
- Every Amadan discussion with a new reply is read, still at most ten per check. A review opened and decided between two checks is reported.
- A Discord reply in a busy channel is found even when every check runs in a new process.
- Teams no longer wakes a session on your own messages.
- An edit to an old Confluence reply no longer counts as a new reply, and a failed lookup of people is tried again.
- The Google and Microsoft sign-ins are saved to Keychain without putting the token on the command line.
