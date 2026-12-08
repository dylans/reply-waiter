# reply-waiter

Hooks that bring a coding agent back when a person answers it: a reply in Linear, Notion, GitLab, Figma, Slack, Gmail or Google Calendar, feedback on GitHub, or a meeting note in Granola.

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

### One-time setup on npmjs.com

npm only lets you add a trusted publisher to a package that already exists on the registry (the `npm trust` docs say so outright; the trusted publishers page is silent on it), so each package is published by hand once:

1. Sign in on npmjs.com with two-factor authentication on. The `@dylans` scope has to belong to that account or to an npm organization it owns; otherwise rename both packages first.
2. Before merging the first "Version Packages" pull request, publish the current `0.0.0` of each package from a clean checkout of `master`: `npm login`, then `npm publish --access public --workspace packages/reply-waiter` and `npm publish --access public --workspace packages/reply-waiter/wake-engine`. These placeholders carry no provenance.
3. For each package, open its page → Settings → Trusted Publisher → GitHub Actions, and enter the owner of this repository, the repository name `reply-waiter`, and the workflow file name `release.yml`; leave the environment empty. With npm 11.15 or later, `npm trust github <package> --repo <owner>/reply-waiter --file release.yml --allow-publish` does the same from a terminal. A new trusted publisher must complete its first publish within 2 days, so merge the "Version Packages" pull request soon after.
4. In each package's Settings → Publishing access, choose "Require two-factor authentication and disallow tokens". Trusted publishing keeps working, because it doesn't use a token.
5. `npm logout` on the machine used for the first publish.

The repository has to stay public for npm to attach provenance, and `repository.url` in each `package.json` has to keep matching it.

## License

Apache License 2.0. See [LICENSE](LICENSE).
