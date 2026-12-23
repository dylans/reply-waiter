---
'@dylans/reply-waiter': patch
---

The deploy watcher misses fewer deploys and gives fewer wrong results.

- `git push origin HEAD`, an earlier `cd` in the same command, and tools started with `npx -y`, `wrangler@4`, `pnpm`, `yarn` or `timeout` are now read correctly.
- `git stash push`, a push with nothing to send, `gh pr merge --disable-auto` and a refused merge no longer start a watch.
- GitHub Actions uses the newest run of each workflow and reports a skipped deploy as skipped. Without `workflow` in `deploy.json`, only a workflow with "deploy" or "CD" in its name counts as the deploy, and the session is told once when there is none.
- A replaced GitHub deployment counts as finished. A removed Railway deployment is no longer called a failure.
- A deploy command that runs for more than a minute no longer loses its deploy.
- Flux HelmReleases report success. A Kustomization that already moved on to a newer commit finishes, and so does one that was ready before the first check.
- The 2-hour limit starts again when a merge lands.
- A signed-out `gh` is reported. When a provider or cluster can't be read 5 times in a row, the session is told once and the watch keeps trying, so one `kubectl` timeout no longer ends it.
- The result for a session that has ended goes to the next Claude Code session after 30 minutes.
- Vercel deploys are found for repositories on GitLab and Bitbucket too.
