# reply-waiter

Hooks that bring a coding agent back when a person answers it, or when something it should act on happens: a reply in Linear, Notion, GitLab, Figma, Slack, Discord, Gmail, Google Calendar, Jira, Confluence, Microsoft Teams or Outlook, a Google Docs, Sheets, Slides or SharePoint comment, feedback on GitHub, a meeting note in Granola, a GlitchTip or Sentry issue in a project it works on, or a deploy it started finishing or failing.

## In action

When something the session waits on changes, the hook prints what happened and exits with code 2, which wakes the session with that text.

A Claude Code session finishes its turn and goes idle, with pull request #57 open and its review still to come:

![A Claude Code session idle after its turn](docs/screenshots/claude-code-idle.png)

Sam then requests changes and the checks turn green. The GitHub watcher wakes the session with this message, which Claude Code shows as "Stop hook feedback":

```text
GitHub: changes on your pull requests:
- #57 Add CSV export to the reports page (https://github.com/acme/web/pull/57/changes): all checks passed after a failing or pending run
GitHub: new feedback on your pull requests:
- #57 Add CSV export to the reports page (https://github.com/acme/web/pull/57/changes): sam: changes requested, 2 inline at 3f9c2a7b1d ("Two small things: put the date in the file name, and test the empty report.")
Fix what needs attention, answer the feedback on your pull requests, review the new ones and update the state of anything that closed, as your instructions say.
```

Claude picks it up without being asked again, and makes the changes:

![The wake arrives and Claude starts on the review](docs/screenshots/claude-code-wake.png)

Both images are a real Claude Code session in a terminal, woken by the watcher's own message code fed from local fixture data. `docs/screenshots/captures/` keeps the terminal captures, and `node docs/screenshots/render.mjs` redraws the images from them.

| Package | Folder | What it is |
|---|---|---|
| [`@dylans/reply-waiter`](packages/reply-waiter/README.md) | `packages/reply-waiter` | The Claude Code and Codex hooks, the `reply-waiter install` command, and a copy of the engine. Start here. |
| [`@dylans/agent-wake-engine`](packages/reply-waiter/wake-engine/README.md) | `packages/reply-waiter/wake-engine` | The zero-dependency engine the hooks share, for other hook kits to import. |

The engine sits inside the hooks' folder on purpose: every hook imports `./wake-engine/index.mjs`, so the hooks run from a plain copy of that folder.

```bash
npx @dylans/reply-waiter@0.1.0 install
```

## Developing

```bash
npm install
npm test
```

`npm test` runs every test in both packages. They use fake APIs and no network.

## Releasing

Releases go through [changesets](https://github.com/changesets/changesets), and CI publishes them.

1. With a change that users should hear about, run `npx changeset`, pick the packages it touches and the bump, and write one or two sentences. Commit the file it adds under `.changeset/` with the change. A change under `packages/reply-waiter/wake-engine` ships in both packages, because `@dylans/reply-waiter` carries a copy of the engine, so pick both.
2. On every push to `master`, `.github/workflows/release.yml` runs the tests, then opens or updates a "Version Packages" pull request that bumps the versions and writes each package's `CHANGELOG.md`.
3. Merging that pull request publishes every package whose version changed, through npm trusted publishing (OIDC, so no npm token is stored anywhere) with provenance, then pushes a tag such as `@dylans/agent-wake-engine@0.1.0` and creates a GitHub release from the changelog section.

The workflow has no permissions by default and write access only on the release job, keeps no checkout credentials, pins an exact npm version, and runs the tests before anything publishes.

## License

Apache License 2.0. See [LICENSE](LICENSE).
