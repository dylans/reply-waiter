import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestLines } from '../presets.mjs';
import { deployRequests } from '../deploy-commands.mjs';
import { KubectlProblem, checkDeploy, fluxStatus, githubActionsStatus, githubDeploymentStatus, makeGhJson } from '../deploy-providers.mjs';
import { deployStore, pollWatches, runWatcher, wakeMessage, watchesFor, watchesFromInput } from '../deploy-watcher.mjs';

const sha = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
const newer = 'ffeeddccbbaa99887766554433221100ffeeddcc';
const older = '00112233445566778899aabbccddeeff00112233';
const now = '2026-12-10T06:10:00Z';
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-reliability-'));
process.env.REPLY_WAITER_STATE_DIR = scratch();

const repos = { '/work/web': 'acme/web', '/work/other': 'acme/other', '/work/web/docs': 'acme/docs', '/home/sam/site': 'acme/site' };
const git = {
  remote: cwd => (repos[cwd] ? { host: 'github.com', path: repos[cwd] } : null),
  branch: cwd => (cwd === '/work/other' ? 'release' : 'topic'),
  revParse: () => sha,
};
const requestsFor = (command, output = '', options = {}) =>
  deployRequests(command, { cwd: '/work/web', git, output, home: '/home/sam', exists: () => true, readText: () => null, ...options });
const pushesOf = (...args) => requestsFor(...args).map(({ repo, branch }) => `${repo} ${branch}`);

test('pushing HEAD watches the branch that is checked out', () => {
  for (const command of ['git push origin HEAD', 'git push -u origin HEAD', 'git push origin @', 'git push --force-with-lease origin +HEAD']) {
    assert.deepEqual(pushesOf(command), ['acme/web topic'], command);
  }
  assert.deepEqual(pushesOf('git push origin HEAD:refs/heads/main'), ['acme/web main']);
  assert.deepEqual(requestsFor('git push origin HEAD', '', { git: { ...git, branch: () => null } }), []);
});

test('a cd earlier in the command decides which repository was pushed', () => {
  for (const command of [
    'cd /work/other && git push',
    'cd "/work/other"; git add . && git push 2>&1 | tail -3',
    'cd ../other && git push',
    '(cd /work/other && git push)',
    'cd /tmp && cd /work && cd other && git push origin HEAD',
    '{ cd /work/other; git push; }',
  ]) {
    assert.deepEqual(pushesOf(command), ['acme/other release'], command);
  }
  assert.deepEqual(pushesOf('cd ~/site && git push'), ['acme/site topic']);
  assert.deepEqual(pushesOf('cd $HOME/site && git push'), ['acme/site topic']);
  assert.deepEqual(pushesOf('(cd /work/other && git push) && git push'), ['acme/other release', 'acme/web topic']);
  assert.deepEqual(pushesOf('cd /gone && git push'), []);
  assert.deepEqual(pushesOf('cd /srv/$APP && git push'), ['acme/web topic']);
  assert.deepEqual(pushesOf('git -C /work/other push'), ['acme/other release']);
  assert.equal(requestsFor('cd /work/other && gh pr merge 5')[0].repo, 'acme/other');
});

test('a relative cd is not applied twice when the hook already reports the new folder', () => {
  const inDocs = { cwd: '/work/web/docs', exists: folder => folder in repos };
  assert.deepEqual(pushesOf('cd docs && git push', '', inDocs), ['acme/docs topic']);
  assert.equal(requestsFor('cd docs && wrangler deploy --name api', '', inDocs)[0].cwd, '/work/web/docs');
  assert.deepEqual(pushesOf('cd .. && git push', '', { cwd: '/work/web', git: { ...git, remote: cwd => ({ host: 'github.com', path: repos[cwd] ?? 'acme/outer' }) } }), ['acme/web topic']);
});

test('launchers with flags, versions and subcommands still show the deploy tool', () => {
  const worker = [{ type: 'cloudflare-workers', worker: 'api', cwd: '/work/web' }];
  for (const command of [
    'npx -y wrangler deploy --name api',
    'npx wrangler@4 deploy --name api',
    'npx --yes --package wrangler@4 wrangler deploy --name api',
    'npm exec -- wrangler deploy --name api',
    'pnpm exec wrangler deploy --name api',
    'pnpm dlx wrangler@latest deploy --name api',
    'pnpm --filter web exec wrangler deploy --name api',
    'pnpm wrangler deploy --name api',
    'yarn wrangler deploy --name api',
    'yarn dlx -p wrangler wrangler deploy --name api',
    'bun x wrangler deploy --name api',
    'CI=1 sudo -u sam env -u HOME A=b nohup ./node_modules/.bin/wrangler deploy --name api',
  ]) {
    assert.deepEqual(requestsFor(command), worker, command);
  }
  for (const command of ['timeout 300 fly deploy -a shop', 'timeout -k 5 5m fly deploy -a shop', 'gtimeout --signal=INT 300 fly deploy -a shop', 'nice -n 5 fly deploy -a shop']) {
    assert.deepEqual(requestsFor(command), [{ type: 'fly', app: 'shop', cli: 'fly' }], command);
  }
  const up = '{"deploymentId":"dep-7","logsUrl":"https://railway.com/project/p/service/svc-1?id=dep-7"}';
  assert.equal(requestsFor('npx @railway/cli@latest up --detach --json', up)[0].deployment, 'dep-7');
  assert.equal(requestsFor('npx netlify-cli deploy', 'https://0123456789abcdef01234567--acme.netlify.app')[0].type, 'netlify');
  assert.deepEqual(requestsFor('npm wrangler deploy --name api'), []);
});

test('commands that deploy nothing start no watch', () => {
  assert.deepEqual(requestsFor('git stash push -m wip'), []);
  assert.deepEqual(requestsFor('git -c push.default=current stash push'), []);
  assert.deepEqual(pushesOf('git -c push.default=current push'), ['acme/web topic']);
  assert.deepEqual(requestsFor('git push', 'Everything up-to-date'), []);
  assert.deepEqual(pushesOf('git push origin a && git push origin b', 'Everything up-to-date\nTo github.com:acme/web.git\n   1..2  b -> b'), ['acme/web a', 'acme/web b']);
  assert.deepEqual(requestsFor('gh pr merge 42 --disable-auto'), []);
  for (const output of [
    'X Pull request acme/web#42 is not mergeable: the base branch policy prohibits the merge.',
    'GraphQL: Pull Request is not mergeable (mergePullRequest)',
    'no pull requests found for branch "topic"',
    'X Cannot use `-d` or `--delete-branch` when merge queue enabled',
  ]) {
    assert.deepEqual(requestsFor('gh pr merge 42', output), [], output);
  }
  const twoMerges = requestsFor('gh pr merge 41; gh pr merge 42', 'X Pull request acme/web#41 is not mergeable: it is a draft.');
  assert.deepEqual(twoMerges.map(merge => merge.pull), ['42']);
  assert.equal(requestsFor('gh pr merge 42', 'failed to delete local branch topic: in use').length, 1);
  assert.deepEqual(requestsFor('glab mr merge 12', '✗ Pipeline status: failed\n✗ Cannot perform merge action'), []);
  assert.equal(requestsFor('glab mr merge 12', '✓ Merged!').length, 1);
});

test('a flux reconcile that printed its result is not watched, and one that timed out is', () => {
  const command = 'flux reconcile ks apps';
  assert.deepEqual(requestsFor(command, `✔ Kustomization annotated\n✔ applied revision main@sha1:${sha}`), []);
  assert.deepEqual(requestsFor(command, "✗ Kustomization reconciliation failed: 'health check failed'"), []);
  assert.equal(requestsFor(command, '✔ Kustomization annotated\n✗ context deadline exceeded').length, 1);
  assert.equal(requestsFor(`${command}; flux reconcile hr web`, '✔ applied revision x\n✗ context deadline exceeded').length, 2);
});

const minutes = count => new Date(Date.parse('2026-12-10T06:00:00Z') + count * 60 * 1000).toISOString();
const run = (workflowName, conclusion, minute, fields = {}) => ({
  databaseId: 100 + minute, workflowDatabaseId: workflowName, workflowName, name: workflowName, status: 'completed', conclusion,
  createdAt: minutes(minute), startedAt: minutes(minute), updatedAt: minutes(minute), url: `https://example.com/runs/${minute}`, ...fields,
});

test('only the newest run of each GitHub workflow counts', () => {
  assert.equal(githubActionsStatus([run('Deploy', 'cancelled', 1), run('Deploy', 'success', 2)], 'Deploy').state, 'succeeded');
  assert.equal(githubActionsStatus([run('Deploy', 'success', 1), run('Deploy', 'failure', 2)], 'Deploy').state, 'failed');
  assert.equal(githubActionsStatus([run('Deploy', 'failure', 1), run('Deploy', '', 2, { status: 'queued' })], 'Deploy').state, 'pending');
  assert.equal(githubActionsStatus([run('Deploy', 'success', 1, { startedAt: minutes(9) }), run('Deploy', 'cancelled', 2)], 'Deploy').state, 'succeeded');
  assert.equal(githubActionsStatus([run('Deploy', 'cancelled', 1, { databaseId: 5 }), run('Deploy', 'success', 1, { databaseId: 6 })], 'Deploy').state, 'succeeded');
  assert.equal(githubActionsStatus([run('Deploy api', 'failure', 1), run('Deploy web', 'success', 2)]).state, 'failed');
});

test('a skipped Deploy workflow is reported as skipped, unless another run of it did the work', () => {
  assert.deepEqual(githubActionsStatus([run('Deploy', 'skipped', 1)], 'Deploy'), {
    state: 'unresolved', detail: 'was skipped, so nothing was deployed', url: 'https://example.com/runs/1',
  });
  assert.equal(githubActionsStatus([run('Deploy', 'success', 1), run('Deploy', 'skipped', 2)], 'Deploy').state, 'succeeded');
  assert.equal(githubActionsStatus([run('Deploy', 'stale', 1)], 'Deploy').state, 'pending');
});

const actionsWatch = (target = {}) => ({ id: 'a1', session: 's1', provider: 'github-actions', environment: 'dev', sha, target: { provider: 'github-actions', repo: 'acme/web', branches: ['main'], ...target }, startedAt: minutes(0), giveUpAt: minutes(120) });

const storeWith = (...watches) => {
  const store = deployStore(scratch());
  watches.forEach(watch => store.saveWatch(watch));
  return store;
};

test('without a named workflow, a finished Lint is never called a finished deploy', async () => {
  const lint = run('Lint', 'success', 1);
  const store = storeWith(actionsWatch());
  const calls = [];
  const poll = (runs, at) => pollWatches({ store, now: at, tools: { gh: args => (calls.push(args), runs) } });
  assert.deepEqual((await poll([lint], minutes(3))).events, []);
  assert.deepEqual((await poll([lint, run('Deploy', '', 4, { status: 'in_progress' })], minutes(20))).events, []);
  assert.equal((await poll([lint, run('Deploy', 'success', 4)], minutes(20))).events[0].outcome, 'succeeded');
  const unnamed = await poll([lint], minutes(7));
  assert.equal(unnamed.events[0].outcome, 'notice');
  assert.match(unnamed.events[0].detail, /only Lint ran for that commit.*Set `workflow` on the github-actions target for acme\/web in deploy\.json\. This deploy/);
  assert.equal((await poll([run('Lint', 'failure', 1)], minutes(7))).events[0].outcome, 'failed');
  assert.deepEqual(calls[0].slice(calls[0].indexOf('--limit'), calls[0].indexOf('--limit') + 2), ['--limit', '100']);
  assert.match(calls[0].at(-1), /workflowDatabaseId.*startedAt.*updatedAt/);
});

test('an inactive GitHub deployment is a success that was replaced, or one that never went live', () => {
  const status = (state, minute) => ({ state, created_at: minutes(minute), environment_url: 'https://dev.example.com' });
  assert.deepEqual(githubDeploymentStatus([status('success', 1), status('inactive', 2)]), {
    state: 'succeeded', url: 'https://dev.example.com', detail: 'went live, then a newer deploy replaced it',
  });
  assert.equal(githubDeploymentStatus([status('failure', 1), status('inactive', 2)]).state, 'failed');
  assert.equal(githubDeploymentStatus([status('in_progress', 1), status('inactive', 2)]).state, 'unresolved');
  assert.equal(githubDeploymentStatus([status('success', 1), status('in_progress', 2)]).state, 'pending');
});

const input = (command, fields = {}) => ({ tool_name: 'Bash', session_id: 's1', cwd: '/work/web', tool_input: { command }, tool_response: { stdout: '' }, ...fields });
const beganAt = (command, fields) =>
  watchesFromInput(input(command, fields), { config: { targets: [{ provider: 'netlify', repo: 'acme/web', branches: ['topic'], site: 's' }] }, git, credentialFor: () => 'token', now: Date.parse(now) }).watches[0].startedAt;

test('a slow deploy command is searched from when it began', async () => {
  assert.equal(beganAt('fly deploy --detach -a shop', { duration_ms: 7 * 60 * 1000 }), minutes(3));
  assert.equal(beganAt('fly deploy --detach -a shop'), minutes(-5));
  assert.equal(beganAt('git push', { duration_ms: 7 * 60 * 1000 }), minutes(10));
  const releases = [{ Version: 9, Status: 'complete', CreatedAt: minutes(4) }, { Version: 8, Status: 'failed', CreatedAt: minutes(1) }];
  const watch = { provider: 'fly', target: { app: 'shop' }, startedAt: beganAt('fly deploy --detach -a shop', { duration_ms: 7 * 60 * 1000 }) };
  const tools = { cli: () => releases, credentialFor: () => 'token' };
  assert.equal((await checkDeploy(watch, tools)).ref, 'shop v9');
  assert.equal((await checkDeploy(watch, { ...tools, cli: () => releases.slice(1) })).state, 'pending');
});

const conditions = (status, fields = {}) => [{ type: 'Ready', status, reason: 'x', message: 'Ready message', observedGeneration: 4, lastTransitionTime: minutes(5), ...fields }];
const helmRelease = ({ ready = 'True', chart = '1.4.0', deployed = minutes(5), condition = {}, metadata = {}, status = {} } = {}) => ({
  apiVersion: 'helm.toolkit.fluxcd.io/v2', kind: 'HelmRelease',
  metadata: { name: 'web', namespace: 'web', generation: 4, ...metadata },
  status: {
    observedGeneration: 4, lastAttemptedRevision: chart, lastAttemptedGeneration: 4, lastAttemptedReleaseAction: 'upgrade', conditions: conditions(ready, condition),
    history: [{ name: 'web', namespace: 'web', version: 7, chartName: 'web', chartVersion: chart, status: 'deployed', digest: 'sha256:1', firstDeployed: minutes(-999), lastDeployed: deployed }], ...status,
  },
});

test('a HelmRelease finishes after a push, though its status never names the commit', () => {
  const after = (resource, fields = {}) => fluxStatus(resource, { sha, kind: 'helmrelease', since: minutes(0), ...fields });
  assert.deepEqual(after(helmRelease()), { state: 'succeeded', ref: '1.4.0', detail: 'chart 1.4.0 was released after this commit' });
  assert.equal(after(helmRelease({ deployed: minutes(-1) })).state, 'pending');
  assert.equal(after(helmRelease({ metadata: { generation: 5 } })).state, 'pending');
  assert.equal(after(helmRelease({ ready: 'Unknown', condition: { reason: 'Progressing' } })).state, 'pending');
  assert.deepEqual(after(helmRelease({ ready: 'False', deployed: minutes(-1), condition: { reason: 'UpgradeFailed', message: 'timed out' } })), { state: 'failed', detail: 'timed out', ref: '1.4.0' });
  assert.equal(after(helmRelease({ ready: 'False', deployed: minutes(-1), condition: { reason: 'UpgradeFailed', lastTransitionTime: minutes(-3) } })).state, 'pending');
  assert.deepEqual(after(helmRelease({ chart: `1.4.0+${sha.slice(0, 12)}`, deployed: minutes(-1) })), { state: 'succeeded', ref: `1.4.0+${sha.slice(0, 12)}` });
});

test('a watched HelmRelease is read with its kind and its start time', async () => {
  const [watch] = watchesFor([{ type: 'push', host: 'github.com', repo: 'acme/platform', branch: 'main', sha }], {
    config: { targets: [{ provider: 'flux', kind: 'helmrelease', name: 'web', repo: 'acme/platform', branches: ['main'] }] },
    session: 's1', now: Date.parse(minutes(0)), credentialFor: () => 'token',
  }).watches;
  assert.equal(watch.host, 'github.com');
  const check = resource => checkDeploy(watch, { kubectl: () => ({ items: [resource] }) });
  assert.equal((await check(helmRelease())).state, 'succeeded');
  assert.equal((await check(helmRelease({ deployed: minutes(-1) }))).state, 'pending');
});

test('a HelmRelease that upgrades without a new chart version is seen, and older saved baselines still work', () => {
  const { baseline } = fluxStatus(helmRelease(), { kind: 'helmrelease' });
  const upgraded = helmRelease();
  upgraded.status.history.unshift({ ...upgraded.status.history[0], version: 8 });
  assert.equal(fluxStatus(helmRelease(), { baseline, kind: 'helmrelease' }).state, 'pending');
  assert.equal(fluxStatus(upgraded, { baseline, kind: 'helmrelease' }).state, 'succeeded');
  assert.equal(fluxStatus(upgraded, { baseline: { ready: 'True', applied: null, attempted: '1.4.0' }, kind: 'helmrelease' }).state, 'pending');
});

test('a reconcile or apply that was already handled finishes on the first poll', () => {
  const asked = minutes(2);
  const annotated = (handled, fields = {}) =>
    helmRelease({ metadata: { annotations: { 'reconcile.fluxcd.io/requestedAt': asked } }, status: { lastHandledReconcileAt: handled }, ...fields });
  assert.equal(fluxStatus(annotated(asked), { since: minutes(1) }).state, 'succeeded');
  assert.equal(fluxStatus(annotated(asked, { ready: 'False', condition: { reason: 'UpgradeFailed' } }), { since: minutes(1) }).state, 'failed');
  assert.ok(fluxStatus(annotated('before'), { since: minutes(1) }).baseline);
  assert.ok(fluxStatus(annotated(asked), { since: minutes(9) }).baseline);
  assert.ok(fluxStatus(helmRelease(), { since: minutes(1) }).baseline);
  assert.equal(fluxStatus(helmRelease(), { applied: true }).state, 'succeeded');
  assert.ok(fluxStatus(helmRelease({ metadata: { generation: 5 } }), { applied: true }).baseline);
  const { watches } = watchesFor(requestsFor('kubectl apply -f ks.yaml', 'kustomization.kustomize.toolkit.fluxcd.io/apps configured'), { config: { targets: [] }, session: 's1', now: Date.parse(now), credentialFor: () => 'token' });
  assert.equal(watches[0].target.applied, true);
});

const revision = commit => `main@sha1:${commit}`;
const kustomization = (commit, { ready = 'True', history = [], ...status } = {}) => ({
  metadata: { name: 'apps', namespace: 'apps', generation: 4 },
  status: { observedGeneration: 4, lastAppliedRevision: ready === 'True' ? revision(commit) : revision(older), lastAttemptedRevision: revision(commit), conditions: conditions(ready), history, ...status },
});
const fluxWatch = (fields = {}) => ({
  id: 'f1', session: 's1', provider: 'flux', environment: 'dev', sha, host: 'github.com', startedAt: minutes(0), giveUpAt: minutes(120),
  target: { provider: 'flux', repo: 'acme/platform', kind: 'kustomization', name: 'apps', namespace: 'apps', branches: ['main'] }, ...fields,
});

test('a Kustomization that already moved past the commit finishes from its history or its origin revision', () => {
  const entry = (commit, lastReconciledStatus) => ({ digest: 'sha256:1', lastReconciledStatus, metadata: { revision: revision(commit) } });
  const passed = kustomization(newer, { history: [entry(newer, 'ReconciliationSucceeded'), entry(sha, 'ReconciliationSucceeded')] });
  assert.deepEqual(fluxStatus(passed, { sha }), { state: 'succeeded', ref: revision(sha), detail: 'went live, then a newer commit replaced it' });
  assert.equal(fluxStatus(kustomization(newer, { history: [entry(sha, 'HealthCheckFailed')] }), { sha }).state, 'pending');
  assert.equal(fluxStatus(kustomization(older, { lastAppliedRevision: `latest@sha256:${'a'.repeat(64)}`, lastAppliedOriginRevision: revision(sha) }), { sha }).state, 'succeeded');
});

test('a Kustomization that skipped to a newer commit finishes once that commit is known to include this one', async () => {
  const store = storeWith(fluxWatch());
  const compared = [];
  const poll = (resource, status) => pollWatches({
    store, now,
    tools: { kubectl: () => ({ items: [resource] }), gh: args => (compared.push(args.at(-1)), { status }) },
  });
  assert.deepEqual((await poll(kustomization(older), 'behind')).events, []);
  assert.deepEqual((await poll(kustomization(older), 'behind')).events, []);
  assert.deepEqual(compared, [`repos/acme/platform/compare/${sha}...${older}?per_page=1`]);
  const [event] = (await poll(kustomization(newer), 'ahead')).events;
  assert.match(wakeMessage([event]), /deploy of 1a2b3c4 finished: with newer commit ffeeddc, which includes it \(Flux\)/);
  const [broken] = (await poll(kustomization(newer, { ready: 'False' }), 'ahead')).events;
  assert.deepEqual([broken.outcome, broken.detail], ['failed', 'newer commit ffeeddc, which includes it: Ready message']);
});

test('GitLab is asked the same question, and a comparison that cannot be read leaves the watch running', async () => {
  const urls = [];
  const check = (watch, commits) => checkDeploy(watch, {
    kubectl: () => ({ items: [kustomization(newer)] }),
    credentialFor: () => 'token',
    fetchImpl: async url => (urls.push(String(url)), new Response(JSON.stringify({ commits }), { status: 200 })),
  });
  assert.equal((await check(fluxWatch({ host: 'gitlab.com' }), [])).state, 'succeeded');
  assert.equal((await check(fluxWatch({ host: 'gitlab.com' }), [{ id: sha }])).state, 'pending');
  assert.equal(urls[0], `https://gitlab.com/api/v4/projects/acme%2Fplatform/repository/compare?from=${newer}&to=${sha}`);
  assert.deepEqual(await check(fluxWatch({ host: 'code.example.com' }), []), { state: 'pending' });
  assert.deepEqual(await check(fluxWatch({ host: undefined }), []), { state: 'pending', compared: newer });
  assert.equal(urls.length, 2);
  const unreadable = storeWith(fluxWatch());
  const gh = () => { throw new Error('GitHub answered 403'); };
  assert.deepEqual(await pollWatches({ store: unreadable, now, tools: { kubectl: () => ({ items: [kustomization(newer)] }), gh } }), { events: [], finished: [] });
});

const mergeWatch = (fields = {}) => ({ ...actionsWatch({ workflow: 'Deploy' }), sha: null, merge: { via: 'github', repo: 'acme/web', pull: '42' }, ...fields });

test('the two hours start again when the merge lands', async () => {
  const store = storeWith(mergeWatch());
  const gh = args => (args[0] === 'pr' ? { state: 'MERGED', mergeCommit: { oid: sha }, mergedAt: minutes(100), baseRefName: 'main' } : []);
  await pollWatches({ store, now: minutes(110), tools: { gh } });
  const [watch] = store.watches();
  assert.deepEqual([watch.sha, watch.startedAt, watch.giveUpAt], [sha, minutes(100), minutes(230)]);
  assert.deepEqual((await pollWatches({ store, now: minutes(130), tools: { gh } })).events, []);

  const gitlab = storeWith(mergeWatch({ merge: { via: 'gitlab', host: 'https://gitlab.com', repo: 'acme/web', pull: '5' } }));
  const answer = { state: 'merged', merge_commit_sha: sha, target_branch: 'main', merged_at: minutes(90) };
  await pollWatches({ store: gitlab, now: minutes(110), tools: { gh, credentialFor: () => 'token', fetchImpl: async () => new Response(JSON.stringify(answer), { status: 200 }) } });
  assert.equal(gitlab.watches()[0].startedAt, minutes(90));
});

const failingRun = fields => () => {
  throw Object.assign(new Error('Command failed: gh'), fields);
};

test('a signed-out or missing gh ends the watch with how to fix it', async () => {
  const signedOut = { status: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' };
  const noticeFor = async (watch, fields) => (await pollWatches({ store: storeWith(watch), now, tools: { gh: makeGhJson(failingRun(fields)) } })).events[0];
  const signedOutNotice = await noticeFor(actionsWatch(), signedOut);
  assert.match(signedOutNotice.detail, /can't read GitHub Actions deploys: gh is not signed in\. To fix it, run `gh auth login`/);
  assert.match((await noticeFor(actionsWatch(), { code: 'ENOENT' })).detail, /gh is not installed or not on PATH/);
  const vercelAfterMerge = mergeWatch({ provider: 'vercel', target: { provider: 'vercel', project: 'prj_1', branches: ['main'] } });
  const merging = await noticeFor(vercelAfterMerge, signedOut);
  assert.match(merging.detail, /can't read GitHub merges: gh is not signed in\. To fix it, run `gh auth login`/);
  let stdio;
  makeGhJson((command, args, options) => ((stdio = options.stdio), '[]'))(['api', 'x']);
  assert.deepEqual(stdio, ['ignore', 'pipe', 'pipe']);
});

const vercelWatch = { ...actionsWatch(), id: 'v1', provider: 'vercel', target: { provider: 'vercel', project: 'prj_1', branches: ['main'] } };

test('a provider that keeps failing is reported once, and the watch goes on', async () => {
  const store = storeWith(vercelWatch);
  const errors = [];
  let answer = () => ({ ok: false, status: 404 });
  const poll = async () => (await pollWatches({ store, now, tools: { credentialFor: () => 'token', fetchImpl: async () => answer(), onError: error => errors.push(error.message) } })).events;
  for (let failure = 1; failure < 5; failure += 1) assert.deepEqual(await poll(), []);
  answer = () => ({ ok: true, json: async () => ({ deployments: [] }) });
  assert.deepEqual(await poll(), []);
  assert.equal(store.watches()[0].failures, 0);
  answer = () => ({ ok: false, status: 404 });
  for (let failure = 1; failure < 5; failure += 1) assert.deepEqual(await poll(), []);
  const [notice] = await poll();
  assert.equal(notice.outcome, 'notice');
  assert.match(notice.detail, /could not read Vercel for prj_1 5 times in a row: Vercel answered 404\. Check that target in deploy\.json\. It keeps trying/);
  for (let failure = 0; failure < 5; failure += 1) assert.deepEqual(await poll(), []);
  assert.equal(errors.length, 14);
  answer = () => ({ ok: true, json: async () => ({ deployments: [{ readyState: 'READY', url: 'web.vercel.app', meta: { gitlabCommitSha: sha } }] }) });
  assert.equal((await poll())[0].outcome, 'succeeded');
});

test('a cluster that times out is tried again, and still finishes', async () => {
  const store = storeWith(fluxWatch());
  let reachable = false;
  const kubectl = () => {
    if (!reachable) throw new KubectlProblem('unreachable', 'the cluster could not be reached with that kubeconfig and context');
    return { items: [kustomization(sha)] };
  };
  const outcomes = [];
  for (let attempt = 1; attempt <= 7; attempt += 1) {
    reachable = attempt === 7;
    outcomes.push((await pollWatches({ store, now, tools: { kubectl } })).events.map(event => event.outcome).join());
  }
  assert.deepEqual(outcomes, ['', '', '', '', 'notice', '', 'succeeded']);
  for (const reason of ['missing', 'no-crd', 'not-found']) {
    const ended = await pollWatches({ store: storeWith(fluxWatch()), now, tools: { kubectl: () => { throw new KubectlProblem(reason, reason); } } });
    assert.deepEqual(ended.finished, ['f1'], reason);
  }
});

test('Vercel is searched by commit for every git host', async () => {
  let asked;
  const check = deployments => checkDeploy(vercelWatch, { credentialFor: () => 'token', fetchImpl: async url => ((asked = new URL(url)), { ok: true, json: async () => ({ deployments }) }) });
  assert.equal((await check([{ readyState: 'READY', meta: { gitlabCommitSha: sha } }])).sha, sha);
  assert.deepEqual([asked.pathname, asked.searchParams.get('sha'), asked.searchParams.has('meta-githubCommitSha')], ['/v7/deployments', sha, false]);
  assert.equal((await check([{ readyState: 'READY', meta: { bitbucketCommitSha: sha } }])).sha, sha);
  assert.equal((await check([{ readyState: 'READY', meta: { githubCommitSha: older } }])).state, 'pending');
  assert.equal((await check([{ readyState: 'READY' }])).state, 'succeeded');
});

const result = (session, fields = {}) => ({ session, provider: 'vercel', environment: 'dev', ref: '1a2b3c4', outcome: 'failed', detail: 'build failed', url: null, ...fields });
const at = minute => () => Date.parse(minutes(minute));
const stop = (store, session, minute) => runWatcher({ session, store, tools: {}, clock: at(minute), pause: () => assert.fail('no wait') });

test('a result for a session that has ended goes to the next session after 30 minutes, once', async () => {
  const store = deployStore(scratch());
  store.box.add('pending', 'ended', { deploys: [result('ended')] }, minutes(0));
  store.box.add('batch', 'ended', { deploys: [result('ended', { outcome: 'succeeded', environment: 'preview', detail: null })] }, minutes(0));
  assert.equal((await stop(store, 's2', 29)).message, null);
  assert.equal((await stop(store, 's2', 31)).message, [
    'Deploys that a session which has ended or gone quiet was waiting on:',
    '- dev deploy of 1a2b3c4 failed: build failed (Vercel)',
    '- preview deploy of 1a2b3c4 finished (Vercel)',
    'That session can no longer act on them. Carry on with them if they fit what you are doing; otherwise tell the person.',
  ].join('\n'));
  assert.equal((await stop(store, 's3', 32)).message, null);
});

test('a session seen in the last 30 minutes keeps its result, and one older than a day goes to the digest', async () => {
  const store = deployStore(scratch());
  store.box.add('pending', 'busy', { deploys: [result('busy')] }, minutes(0));
  fs.writeFileSync(path.join(store.dir, 'deploy-sessions.json'), JSON.stringify({ busy: { seenAt: minutes(20) } }));
  assert.equal((await stop(store, 's2', 40)).message, null);
  assert.equal((await stop(store, 's2', 60 * 25)).message, null);
  assert.match(digestLines(store.dir, { now: minutes(60 * 25) }).join('\n'), /1a2b3c4 failed/);
  assert.equal((await stop(store, 'busy', 60 * 25)).message, null);
});

test('the session that polls picks up stranded results between polls', async () => {
  const store = storeWith({ ...vercelWatch, session: 's2' });
  let minute = 0;
  const outcome = await runWatcher({
    session: 's2', store, clock: () => at(minute)(),
    tools: { credentialFor: () => 'token', fetchImpl: async () => ({ ok: true, json: async () => ({ deployments: [] }) }) },
    pause: async () => {
      if (minute === 0) store.box.add('pending', 'ended', { deploys: [result('ended')] }, minutes(0));
      minute += 10;
    },
  });
  assert.equal(outcome.role, 'poller');
  assert.equal(minute, 40);
  assert.match(outcome.message, /ended or gone quiet/);
});

test('any shell command keeps a session that owns a deploy marked as seen', async () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy-watcher.mjs');
  const store = storeWith({ ...vercelWatch, session: 'busy' });
  const post = session => new Promise(resolve => {
    const child = execFile(process.execPath, [script, 'post'], {
      env: { PATH: path.dirname(process.execPath), HOME: store.dir, REPLY_WAITER_STATE_DIR: store.dir, REPLY_WAITER_DEPLOY_CONFIG: path.join(store.dir, 'missing.json') },
    }, resolve);
    child.stdin.end(JSON.stringify({ session_id: session, tool_name: 'Bash', cwd: store.dir, tool_input: { command: 'ls' }, tool_response: { stdout: '' } }));
  });
  await post('busy');
  await post('elsewhere');
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(store.dir, 'deploy-sessions.json'), 'utf8'))), ['busy']);
});
