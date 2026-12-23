import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestLines } from '../presets.mjs';
import { deployRequests, remoteOf } from '../deploy-commands.mjs';
import {
  checkDeploy,
  chooseKargoPromotion,
  clusterArgs,
  fluxStatus,
  githubActionsStatus,
  githubDeploymentStatus,
  gitlabDeploymentStatus,
  kargoStatus,
  kubectlProblem,
  makeKubectl,
  netlifyStatus,
  vercelStatus,
} from '../deploy-providers.mjs';
import {
  claimNotice,
  deliver,
  deployCredential,
  deployMode,
  deployStore,
  pollWatches,
  readConfig,
  runWatcher,
  wakeMessage,
  watchesFor,
  watchesFromInput,
} from '../deploy-watcher.mjs';

const sha = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-watcher-'));

const writeConfig = config => {
  const file = path.join(scratch(), 'deploy.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
};

const fakeGit = ({ remote = { host: 'github.com', path: 'acme/web' }, branch = 'main', refs = { HEAD: sha, main: sha } } = {}) => ({
  remote: () => remote,
  branch: () => branch,
  revParse: (cwd, ref) => refs[ref] ?? null,
});

const config = readConfig(
  writeConfig({
    targets: [
      { environment: 'dev', repo: 'acme/web', branches: ['main'], provider: 'vercel', project: 'prj_1', team: 'team_1' },
      { environment: 'dev', repo: 'acme/web', branches: ['main'], provider: 'github-actions', workflow: 'Deploy' },
      { environment: 'staging', repo: 'acme/api', provider: 'gitlab', host: 'https://gitlab.example.com' },
      { environment: 'dev', repo: 'acme/platform', provider: 'flux', kind: 'kustomization', name: 'apps', namespace: 'apps', context: 'kind-dev', kubeconfig: '~/.kube/dev.yaml' },
      { environment: 'uat', provider: 'kargo', project: 'storefront', stage: 'uat', context: 'example-prod' },
    ],
  }),
  '/home/sam',
);

const everyCredential = () => 'token';

test('the config keeps known providers, defaults branches to main and master, and expands a kubeconfig under home', () => {
  assert.deepEqual(config.targets[2].branches, ['main', 'master']);
  assert.equal(config.targets[3].kubeconfig, '/home/sam/.kube/dev.yaml');
  assert.equal(readConfig(writeConfig({ targets: [{ provider: 'unknown' }] })).targets.length, 0);
  assert.deepEqual(readConfig(path.join(scratch(), 'missing.json')), { targets: [], pollSeconds: 60 });
});

test('remote URLs give a host and a full project path, subgroups included', () => {
  assert.deepEqual(remoteOf('git@github.com:acme/web.git'), { host: 'github.com', path: 'acme/web' });
  assert.deepEqual(remoteOf('https://gitlab.example.com/acme/team/api.git'), { host: 'gitlab.example.com', path: 'acme/team/api' });
  assert.deepEqual(remoteOf('ssh://git@gitlab.example.com:2222/acme/api.git'), { host: 'gitlab.example.com', path: 'acme/api' });
});

test('shell commands that merge, push or deploy become deploy requests, and others do not', () => {
  const git = fakeGit();
  const requests = command => deployRequests(command, { cwd: '/work/web', git, output: '' });
  assert.deepEqual(requests('gh pr merge 42 --squash'), [{ type: 'merge', via: 'github', repo: 'acme/web', pull: '42' }]);
  assert.deepEqual(requests('gh pr merge https://github.com/acme/other/pull/7 --auto'), [{ type: 'merge', via: 'github', repo: 'acme/other', pull: '7' }]);
  assert.deepEqual(requests('git add . && git commit -m "x" && git push'), [{ type: 'push', host: 'github.com', repo: 'acme/web', branch: 'main', sha }]);
  assert.deepEqual(requests('git push origin HEAD:main'), [{ type: 'push', host: 'github.com', repo: 'acme/web', branch: 'main', sha }]);
  assert.deepEqual(requests('git push --delete origin main'), []);
  assert.deepEqual(deployRequests('git push', { cwd: '/w', git, output: ' ! [rejected]        main -> main (fetch first)' }), []);
  assert.deepEqual(requests('gh pr view 42'), []);
  assert.deepEqual(requests('ls -la'), []);
});

test('shell redirects are not read as arguments', () => {
  const requests = command => deployRequests(command, { cwd: '/work/web', git: fakeGit(), output: '' });
  const push = [{ type: 'push', host: 'github.com', repo: 'acme/web', branch: 'main', sha }];
  for (const command of [
    'git push 2>&1',
    'git push 2>&1 | tail',
    'git push origin main 2>&1 | tail -5',
    'git push > push.log 2>&1',
    'git push origin main >push.log 2>/dev/null',
    'git push &> push.log',
    'git push origin main>>push.log',
    'git push < /dev/null',
    '2>&1 git push',
  ]) {
    assert.deepEqual(requests(command), push, command);
  }
  assert.deepEqual(requests('gh pr merge 2>&1 42 --squash'), [{ type: 'merge', via: 'github', repo: 'acme/web', pull: '42' }]);
  assert.deepEqual(requests('gh pr merge --subject "a > b" 42'), [{ type: 'merge', via: 'github', repo: 'acme/web', pull: '42' }]);
  assert.deepEqual(requests("gh pr merge --subject '2>&1' 42"), [{ type: 'merge', via: 'github', repo: 'acme/web', pull: '42' }]);
});

test('flux, kubectl apply and kargo commands name the resources and the cluster flags they used', () => {
  const git = fakeGit();
  assert.deepEqual(deployRequests('flux reconcile ks apps -n apps --context kind-dev --with-source', { cwd: '/w', git }), [
    { type: 'flux', kind: 'kustomization', name: 'apps', namespace: 'apps', context: 'kind-dev', kubeconfig: null },
  ]);
  assert.deepEqual(
    deployRequests('kubectl --context example-prod apply -f promo.yaml -n storefront', {
      cwd: '/w',
      git,
      output: 'promotion.kargo.akuity.io/uat.01abc created\nconfigmap/x unchanged\nhelmrelease.helm.toolkit.fluxcd.io/web configured',
    }),
    [
      { type: 'kargo', promotion: 'uat.01abc', project: 'storefront', context: 'example-prod', kubeconfig: null },
      { type: 'flux', kind: 'helmrelease', name: 'web', namespace: 'storefront', applied: true, context: 'example-prod', kubeconfig: null },
    ],
  );
  assert.deepEqual(
    deployRequests('kargo promote --project=storefront --freight=abc123 --stage=uat', { cwd: '/w', git, output: 'promotion.kargo.akuity.io/uat.01xyz promotion created' }),
    [{ type: 'kargo', promotion: 'uat.01xyz', project: 'storefront', stage: 'uat' }],
  );
  assert.deepEqual(deployRequests('kargo promote --project=storefront --name=p1 --abort', { cwd: '/w', git }), []);
});

test('glab, vercel and netlify commands are read from their output', () => {
  const git = fakeGit({ remote: { host: 'gitlab.example.com', path: 'acme/api' }, branch: 'feature' });
  assert.deepEqual(deployRequests('glab mr merge 12 --yes', { cwd: '/w', git }), [{ type: 'merge', via: 'gitlab', host: 'gitlab.example.com', repo: 'acme/api', pull: '12' }]);
  assert.deepEqual(deployRequests('glab ci run -b main', { cwd: '/w', git, output: 'Created pipeline (id: 991), status: created, ref: main' }), [
    { type: 'pipeline', host: 'gitlab.example.com', repo: 'acme/api', pipeline: '991', branch: 'main' },
  ]);
  assert.deepEqual(deployRequests('npx vercel deploy --prod', { cwd: '/w', git, output: 'Production: https://web-abc123-acme.vercel.app [12s]' }), [
    { type: 'vercel', deployment: 'web-abc123-acme.vercel.app', team: null, environment: 'production' },
  ]);
  assert.deepEqual(deployRequests('vercel env ls', { cwd: '/w', git, output: 'https://web.vercel.app' }), []);
  assert.deepEqual(deployRequests('netlify deploy', { cwd: '/w', git, output: 'Website draft URL: https://0123456789abcdef01234567--acme-site.netlify.app' }), [
    { type: 'netlify', deployment: '0123456789abcdef01234567', environment: 'draft' },
  ]);
});

test('a push to a deploying branch watches every target for that repository, and a push elsewhere watches nothing', () => {
  const now = Date.parse('2026-12-10T06:00:00Z');
  const { watches } = watchesFor([{ type: 'push', host: 'github.com', repo: 'Acme/Web', branch: 'main', sha }], { config, session: 's1', now, credentialFor: everyCredential });
  assert.deepEqual(watches.map(watch => [watch.provider, watch.environment, watch.sha]), [['vercel', 'dev', sha], ['github-actions', 'dev', sha]]);
  assert.equal(watches[0].giveUpAt, '2026-12-10T08:00:00.000Z');
  assert.deepEqual(watchesFor([{ type: 'push', host: 'github.com', repo: 'acme/web', branch: 'feature', sha }], { config, session: 's1', now, credentialFor: everyCredential }).watches, []);
});

test('a flux or kargo command uses the cluster from the command first, then the config, and none means the current context', () => {
  const now = Date.now();
  const flux = watchesFor([{ type: 'flux', kind: 'kustomization', name: 'apps', namespace: null, context: null, kubeconfig: null }], { config, session: 's1', now, credentialFor: everyCredential }).watches[0];
  assert.deepEqual([flux.target.context, flux.target.kubeconfig, flux.target.namespace, flux.environment], ['kind-dev', '/home/sam/.kube/dev.yaml', 'apps', 'dev']);
  const adHoc = watchesFor([{ type: 'flux', kind: 'helmrelease', name: 'other', namespace: null, context: null, kubeconfig: null }], { config, session: 's1', now, credentialFor: everyCredential }).watches[0];
  assert.deepEqual(clusterArgs(adHoc.target), []);
  assert.equal(adHoc.target.namespace, null);
  const kargo = watchesFor([{ type: 'kargo', promotion: 'uat.01xyz', project: 'storefront', stage: 'uat' }], { config, session: 's1', now, credentialFor: everyCredential }).watches[0];
  assert.deepEqual([kargo.target.context, kargo.target.project, kargo.environment], ['example-prod', 'storefront', 'uat']);
});

test('without a credential the deploy is not watched and a notice says how to add one', () => {
  const { watches, notices } = watchesFor([{ type: 'vercel', deployment: 'web-1.vercel.app', team: null, environment: 'preview' }], {
    config,
    session: 's1',
    now: Date.now(),
    credentialFor: () => undefined,
  });
  assert.deepEqual(watches, []);
  assert.equal(notices.length, 1);
  assert.match(notices[0].text, /Vercel deploys won't wake this session/);
  assert.match(notices[0].text, /reply-waiter-vercel/);
  const store = deployStore(scratch());
  assert.equal(claimNotice(store, 's1', notices[0].key), true);
  assert.equal(claimNotice(store, 's1', notices[0].key), false);
});

test('credentials come from the environment, then Keychain, and GitLab falls back to glab for the target host', () => {
  assert.equal(deployCredential('vercel', {}, { env: { VERCEL_TOKEN: 'v' }, readKeychain: () => 'k' }), 'v');
  assert.equal(deployCredential('netlify', {}, { env: {}, readKeychain: item => (item === 'reply-waiter-netlify' ? 'k' : undefined) }), 'k');
  assert.equal(deployCredential('netlify', {}, { env: {}, readKeychain: () => undefined }), undefined);
  assert.equal(deployCredential('gitlab', { host: 'https://gitlab.example.com' }, { env: {}, readKeychain: () => undefined, readGlab: host => `glab:${host}` }), 'glab:gitlab.example.com');
  assert.equal(deployCredential('flux', {}, { env: {}, readKeychain: () => undefined }), 'ambient');
});

test('only shell tools are read for deploys', () => {
  const input = { tool_name: 'mcp__x__y', session_id: 's1', tool_input: { command: 'gh pr merge 1' } };
  assert.deepEqual(watchesFromInput(input, { config, git: fakeGit(), credentialFor: everyCredential }), { watches: [], notices: [] });
});

test('GitHub deployment statuses and Actions runs give succeeded, failed or pending', () => {
  assert.deepEqual(githubDeploymentStatus([]), { state: 'pending' });
  assert.deepEqual(
    githubDeploymentStatus([
      { state: 'in_progress', created_at: '2026-12-10T06:00:00Z' },
      { state: 'failure', description: 'health check timed out', environment_url: 'https://dev.example.com', created_at: '2026-12-10T06:05:00Z' },
    ]),
    { state: 'failed', detail: 'health check timed out', url: 'https://dev.example.com' },
  );
  assert.equal(githubDeploymentStatus([{ state: 'success', created_at: '2026-12-10T06:05:00Z' }]).state, 'succeeded');
  const runs = [
    { name: 'CI', workflowName: 'CI', status: 'completed', conclusion: 'success', url: 'https://github.com/acme/web/actions/runs/1' },
    { name: 'Deploy', workflowName: 'Deploy', status: 'in_progress', conclusion: '', url: 'https://github.com/acme/web/actions/runs/2' },
  ];
  assert.deepEqual(githubActionsStatus(runs, 'Deploy'), { state: 'pending' });
  assert.deepEqual(githubActionsStatus([runs[0], { ...runs[1], status: 'completed', conclusion: 'timed_out' }], 'Deploy'), {
    state: 'failed',
    detail: 'Deploy timed out',
    url: 'https://github.com/acme/web/actions/runs/2',
  });
  assert.equal(githubActionsStatus([], null).state, 'pending');
});

test('GitLab deployments match by commit or pipeline and environment', () => {
  const deployments = [
    { sha: 'other', status: 'success', environment: { name: 'staging' } },
    { sha, status: 'failed', environment: { name: 'staging' }, deployable: { name: 'deploy', failure_reason: 'script_failure', web_url: 'https://gitlab.example.com/acme/api/-/jobs/5', pipeline: { id: 991 } } },
  ];
  assert.deepEqual(gitlabDeploymentStatus(deployments, { sha, environment: 'staging' }), {
    state: 'failed',
    detail: 'script failure',
    url: 'https://gitlab.example.com/acme/api/-/jobs/5',
    environment: 'staging',
    sha,
  });
  assert.equal(gitlabDeploymentStatus(deployments, { pipeline: '991' }).state, 'failed');
  assert.equal(gitlabDeploymentStatus(deployments, { sha: 'missing' }).state, 'pending');
});

test('Vercel and Netlify states map to succeeded, failed or pending', () => {
  assert.deepEqual(vercelStatus({ readyState: 'ERROR', errorMessage: 'Command "npm run build" exited with 1', url: 'web-1.vercel.app', meta: { githubCommitSha: sha } }), {
    state: 'failed',
    detail: 'Command "npm run build" exited with 1',
    url: 'https://web-1.vercel.app',
    sha,
  });
  assert.equal(vercelStatus({ state: 'READY', url: 'web-1.vercel.app' }).state, 'succeeded');
  assert.equal(vercelStatus({ readyState: 'BUILDING' }).state, 'pending');
  assert.equal(netlifyStatus({ state: 'ready', deploy_ssl_url: 'https://x--site.netlify.app', commit_ref: sha }).state, 'succeeded');
  assert.deepEqual(netlifyStatus({ state: 'error', error_message: 'Build script returned non-zero exit code: 2' }), {
    state: 'failed',
    detail: 'Build script returned non-zero exit code: 2',
    url: null,
    sha: null,
  });
  assert.equal(netlifyStatus({ state: 'building' }).state, 'pending');
});

const kustomization = (ready, { applied = `main@sha1:${sha}`, attempted = applied, reason = 'ReconciliationSucceeded', message = 'Applied revision' } = {}) => ({
  apiVersion: 'kustomize.toolkit.fluxcd.io/v1',
  kind: 'Kustomization',
  metadata: { name: 'apps', namespace: 'apps' },
  status: { lastAppliedRevision: applied, lastAttemptedRevision: attempted, conditions: [{ type: 'Ready', status: ready, reason, message }] },
});

const helmRelease = (ready, { chart = '1.4.0', attempted = chart, version = 7, reason = 'UpgradeSucceeded', message = 'Helm upgrade succeeded' } = {}) => ({
  apiVersion: 'helm.toolkit.fluxcd.io/v2',
  kind: 'HelmRelease',
  metadata: { name: 'web', namespace: 'web', generation: 3 },
  status: {
    observedGeneration: 3,
    lastAttemptedRevision: attempted,
    conditions: [{ type: 'Ready', status: ready, reason, message, observedGeneration: 3 }],
    history: [{ name: 'web', namespace: 'web', version, chartName: 'web', chartVersion: chart, status: 'deployed', lastDeployed: '2026-12-09T06:00:00Z' }],
  },
});

test('a Flux Kustomization is done when Ready carries the new revision, and failed when Ready is False for it', () => {
  assert.equal(fluxStatus(kustomization('True'), { sha }).state, 'succeeded');
  assert.equal(fluxStatus(kustomization('True', { applied: 'main@sha1:older' }), { sha }).state, 'pending');
  assert.equal(fluxStatus(kustomization('Unknown', { reason: 'Progressing', attempted: `main@sha1:${sha}`, applied: 'main@sha1:older' }), { sha }).state, 'pending');
  assert.deepEqual(
    fluxStatus(kustomization('False', { applied: 'main@sha1:older', attempted: `main@sha1:${sha}`, reason: 'HealthCheckFailed', message: 'health check timed out' }), { sha }),
    { state: 'failed', detail: 'health check timed out', ref: `main@sha1:${sha}` },
  );
});

test('a Flux HelmRelease without a commit first records a baseline, then reports a new revision or a new failure', () => {
  const first = fluxStatus(helmRelease('True'), {});
  assert.deepEqual(first, { state: 'pending', baseline: { ready: 'True', applied: null, attempted: '1.4.0', release: 7 } });
  assert.equal(fluxStatus(helmRelease('True'), { baseline: first.baseline }).state, 'pending');
  assert.deepEqual(fluxStatus(helmRelease('True', { chart: '1.5.0', version: 8 }), { baseline: first.baseline }), { state: 'succeeded', ref: '1.5.0' });
  assert.deepEqual(fluxStatus(helmRelease('False', { attempted: '1.5.0', reason: 'UpgradeFailed', message: 'Helm upgrade failed: timed out waiting for the condition' }), { baseline: first.baseline }), {
    state: 'failed',
    detail: 'Helm upgrade failed: timed out waiting for the condition',
    ref: '1.5.0',
  });
});

const promotion = (name, phase, { stage = 'uat', created = '2026-12-10T06:01:00Z', message, commits = [] } = {}) => ({
  apiVersion: 'kargo.akuity.io/v1alpha1',
  kind: 'Promotion',
  metadata: { name, namespace: 'storefront', creationTimestamp: created },
  spec: { stage, freight: 'f3e1a9c0d2b4', steps: [] },
  status: { phase, ...(message ? { message } : {}), freight: { name: 'f3e1a9c0d2b4', commits } },
});

test('a Kargo Promotion ends in Succeeded, Failed, Errored or Aborted', () => {
  assert.deepEqual(kargoStatus(promotion('p1', 'Succeeded')), { state: 'succeeded', environment: 'uat', ref: 'f3e1a9c0d2b4' });
  assert.deepEqual(kargoStatus(promotion('p1', 'Failed', { message: 'step 3 (argocd-update) failed: health check timed out' })), {
    state: 'failed',
    detail: 'step 3 (argocd-update) failed: health check timed out',
    environment: 'uat',
    ref: 'f3e1a9c0d2b4',
  });
  assert.equal(kargoStatus(promotion('p1', 'Errored')).state, 'failed');
  assert.equal(kargoStatus(promotion('p1', 'Aborted')).detail, 'was aborted');
  assert.equal(kargoStatus(promotion('p1', 'Running')).state, 'pending');
  assert.equal(kargoStatus(null).state, 'pending');
});

test('without a name, the newest promotion to the stage since the watch began is chosen, matched by commit when known', () => {
  const items = [
    promotion('old', 'Succeeded', { created: '2026-12-10T04:00:00Z' }),
    promotion('other-stage', 'Running', { stage: 'prod', created: '2026-12-10T06:02:00Z' }),
    promotion('new', 'Running', { created: '2026-12-10T06:01:00Z', commits: [{ repoURL: 'https://github.com/acme/platform', id: sha }] }),
  ];
  assert.equal(chooseKargoPromotion(items, { stage: 'uat', since: '2026-12-10T06:00:00Z' }).metadata.name, 'new');
  assert.equal(chooseKargoPromotion(items, { stage: 'uat', sha: 'nope', since: '2026-12-10T06:00:00Z' }), null);
  assert.equal(chooseKargoPromotion(items, { name: 'old' }).metadata.name, 'old');
});

test('kubectl is called read-only with the kubeconfig, context and namespace, or across all namespaces without one', async () => {
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    return JSON.stringify({ items: [kustomization('True')] });
  };
  const kubectl = makeKubectl(run);
  const watch = { provider: 'flux', sha, target: { kind: 'kustomization', name: 'apps', namespace: 'apps', context: 'kind-dev', kubeconfig: '/home/sam/.kube/dev.yaml' } };
  assert.equal((await checkDeploy(watch, { kubectl })).state, 'succeeded');
  await checkDeploy({ provider: 'kargo', sha: null, startedAt: '2026-12-10T06:00:00Z', target: { promotion: 'p1', project: null } }, {
    kubectl: makeKubectl((command, args) => {
      calls.push([command, ...args]);
      return JSON.stringify({ items: [promotion('p1', 'Running')] });
    }),
  });
  assert.deepEqual(calls, [
    ['kubectl', '--kubeconfig', '/home/sam/.kube/dev.yaml', '--context', 'kind-dev', 'get', 'kustomizations.kustomize.toolkit.fluxcd.io', '-n', 'apps', '-o', 'json'],
    ['kubectl', 'get', 'promotions.kargo.akuity.io', '-A', '-o', 'json'],
  ]);
  assert.ok(calls.every(call => call.includes('get') && !call.some(word => ['apply', 'patch', 'delete', 'annotate'].includes(word))));
});

test('kubectl failures are told apart: missing binary, missing CRD, unreachable context', () => {
  assert.equal(kubectlProblem(Object.assign(new Error('spawn kubectl ENOENT'), { code: 'ENOENT' })).reason, 'missing');
  assert.equal(kubectlProblem({ stderr: 'error: the server doesn\'t have a resource type "promotions"' }).reason, 'no-crd');
  assert.equal(kubectlProblem({ stderr: 'error: context "example-prod" does not exist' }).reason, 'unreachable');
  assert.equal(kubectlProblem({ stderr: 'Unable to connect to the server: dial tcp 10.0.0.1:6443: i/o timeout' }).reason, 'unreachable');
});

const storeWith = watches => {
  const store = deployStore(scratch());
  watches.forEach(watch => store.saveWatch(watch));
  return store;
};

const baseWatch = (fields = {}) => ({
  id: 'w1',
  session: 's1',
  provider: 'vercel',
  environment: 'dev',
  target: { provider: 'vercel', project: 'prj_1', branches: ['main'] },
  sha,
  merge: null,
  baseline: null,
  startedAt: '2026-12-10T06:00:00Z',
  giveUpAt: '2026-12-10T08:00:00Z',
  ...fields,
});

const vercelFetch = deployments => async url => {
  assert.match(url, /^https:\/\/api\.vercel\.com\/v7\/deployments\?projectId=prj_1&sha=/);
  return { ok: true, json: async () => ({ deployments }) };
};

test('a poll with no change keeps the watch and reports nothing', async () => {
  const store = storeWith([baseWatch()]);
  const result = await pollWatches({ store, now: '2026-12-10T06:10:00Z', tools: { fetchImpl: vercelFetch([{ readyState: 'BUILDING' }]), credentialFor: everyCredential } });
  assert.deepEqual(result, { events: [], finished: [] });
  assert.equal(store.watches().length, 1);
});

test('a failed deploy becomes an event naming the environment, short commit, reason and link', async () => {
  const store = storeWith([baseWatch()]);
  const { events, finished } = await pollWatches({
    store,
    now: '2026-12-10T06:10:00Z',
    tools: { fetchImpl: vercelFetch([{ readyState: 'ERROR', errorMessage: 'health check timed out', url: 'web-1.vercel.app' }]), credentialFor: everyCredential },
  });
  assert.deepEqual(finished, ['w1']);
  assert.equal(wakeMessage(events), [
    'Deploys this session started or is waiting on:',
    '- dev deploy of 1a2b3c4 failed: health check timed out (Vercel, https://web-1.vercel.app)',
    "Read the failed deploy's logs and fix it if it comes from this work.",
  ].join('\n'));
});

test('a merge watch waits for the merge, takes its commit, and drops a merge into a branch that does not deploy', async () => {
  const merge = { via: 'github', repo: 'acme/web', pull: '42' };
  const store = storeWith([baseWatch({ sha: null, merge }), baseWatch({ id: 'w2', sha: null, merge, target: { provider: 'vercel', project: 'prj_1', branches: ['release'] } })]);
  let state = { state: 'OPEN', mergeCommit: null, baseRefName: 'main' };
  const ghCalls = [];
  const tools = {
    gh: args => {
      ghCalls.push(args.join(' '));
      return state;
    },
    fetchImpl: vercelFetch([]),
    credentialFor: everyCredential,
  };
  assert.deepEqual(await pollWatches({ store, now: '2026-12-10T06:10:00Z', tools }), { events: [], finished: [] });
  state = { state: 'MERGED', mergeCommit: { oid: sha }, baseRefName: 'main' };
  const merged = await pollWatches({ store, now: '2026-12-10T06:11:00Z', tools });
  assert.deepEqual(merged.finished, ['w2']);
  assert.equal(store.watches().find(watch => watch.id === 'w1').sha, sha);
  assert.deepEqual(ghCalls, Array(2).fill('pr view 42 --repo acme/web --json state,mergeCommit,mergedAt,baseRefName'));
});

test('a missing CRD ends the watch with a one-time notice instead of retrying', async () => {
  const store = storeWith([
    baseWatch({ id: 'k1', provider: 'kargo', sha: null, target: { provider: 'kargo', promotion: 'p1', project: 'storefront', context: 'example-prod' } }),
    baseWatch({ id: 'k2', provider: 'kargo', sha: null, target: { provider: 'kargo', promotion: 'p2', project: 'storefront', context: 'example-prod' } }),
  ]);
  const kubectl = makeKubectl(() => {
    throw Object.assign(new Error('Command failed'), { stderr: 'error: the server doesn\'t have a resource type "promotions"' });
  });
  const { events, finished } = await pollWatches({ store, now: '2026-12-10T06:10:00Z', tools: { kubectl } });
  assert.deepEqual(finished, ['k1', 'k2']);
  const own = deliver({ events, store, session: 's1', profile: null, now: '2026-12-10T06:10:00Z' });
  assert.equal(own.length, 1);
  assert.match(wakeMessage(own), /can't read Kargo promotions on example-prod: Kargo is not installed there/);
});

test('a deploy with no result after 2 hours is dropped into the digest', async () => {
  const store = storeWith([baseWatch()]);
  const now = '2026-12-10T08:00:01Z';
  const { events, finished } = await pollWatches({ store, now, tools: { fetchImpl: () => assert.fail('no call after giving up') } });
  assert.deepEqual(finished, ['w1']);
  assert.deepEqual(deliver({ events, store, session: 's1', profile: null, now }), []);
  assert.match(digestLines(store.dir, { now }).join('\n'), /1a2b3c4/);
});

const succeededEvent = { session: 's1', provider: 'vercel', environment: 'dev', ref: '1a2b3c4', outcome: 'succeeded', url: null, detail: null };
const failedEvent = { ...succeededEvent, outcome: 'failed', detail: 'health check timed out' };

test('a failed deploy wakes under every preset that does not switch deploy off; a finished one follows the preset', () => {
  assert.equal(deployMode(null, 'succeeded'), 'wake');
  assert.equal(deployMode({ preset: 'engineer' }, 'succeeded'), 'batch');
  assert.equal(deployMode({ preset: 'engineer' }, 'failed'), 'wake');
  assert.equal(deployMode({ preset: 'infra' }, 'succeeded'), 'wake');
  assert.equal(deployMode({ preset: 'product' }, 'failed'), 'off');
  assert.equal(deployMode({ preset: 'designer' }, 'failed'), 'off');
  assert.equal(deployMode({ preset: 'product', overrides: { deploy: 'batch' } }, 'failed'), 'wake');
});

test("delivery wakes this session with its own deploys, queues another session's, batches and switches off by preset", () => {
  const now = '2026-12-10T06:10:00Z';
  const store = deployStore(scratch());
  const own = deliver({ events: [failedEvent, { ...failedEvent, session: 's2' }], store, session: 's1', profile: null, now });
  assert.deepEqual(own.map(event => event.session), ['s1']);
  assert.deepEqual(store.box.take('pending', 's2').deploys.map(event => event.outcome), ['failed']);

  const engineer = deployStore(scratch());
  assert.deepEqual(deliver({ events: [succeededEvent], store: engineer, session: 's1', profile: { preset: 'engineer' }, now }), []);
  assert.deepEqual(engineer.box.take('batch', 's1').deploys.map(event => event.outcome), ['succeeded']);

  const product = deployStore(scratch());
  assert.deepEqual(deliver({ events: [failedEvent], store: product, session: 's1', profile: { preset: 'product' }, now }), []);
  assert.match(digestLines(product.dir, { now }).join('\n'), /dev deploy of 1a2b3c4 failed/);
});

test('with a profile the wake ends with how to mute deploys', () => {
  assert.match(wakeMessage([succeededEvent], { preset: 'infra' }), /deploy of 1a2b3c4 finished \(Vercel\)\nCarry on.*\nNot worth a wake\? Run node ~\/\.claude\/hooks\/deploy-watcher\.mjs mute deploy/);
  assert.equal(wakeMessage([]), null);
});

const livePid = process.ppid;

test('with nothing watched the Stop hook leaves at once', async () => {
  const store = deployStore(scratch());
  assert.deepEqual(await runWatcher({ session: 's1', store, tools: {}, pause: () => assert.fail('no wait') }), { message: null, role: 'idle' });
});

test('a copy that loses the shared lock exits at once when another copy already waits for its session', async () => {
  const store = storeWith([baseWatch()]);
  fs.writeFileSync(store.sharedLock, String(livePid));
  fs.writeFileSync(store.sessionLock('s1'), String(livePid));
  const outcome = await runWatcher({ session: 's1', store, tools: {}, pause: () => assert.fail('no wait') });
  assert.deepEqual(outcome, { message: null, role: 'duplicate' });
  assert.equal(fs.readFileSync(store.sessionLock('s1'), 'utf8'), String(livePid));
});

test('a waiting copy wakes on what the poller queued for its session, and releases its session lock', async () => {
  const store = storeWith([baseWatch()]);
  fs.writeFileSync(store.sharedLock, String(livePid));
  let pauses = 0;
  const outcome = await runWatcher({
    session: 's1',
    store,
    tools: {},
    pause: async () => {
      pauses += 1;
      assert.equal(fs.readFileSync(store.sessionLock('s1'), 'utf8'), String(process.pid));
      store.box.add('pending', 's1', { deploys: [failedEvent] }, new Date().toISOString());
    },
  });
  assert.equal(pauses, 1);
  assert.equal(outcome.role, 'waiter');
  assert.match(outcome.message, /dev deploy of 1a2b3c4 failed: health check timed out/);
  assert.equal(fs.existsSync(store.sessionLock('s1')), false);
});

test('a waiting copy takes over polling when the poller is gone, and the poller wakes only its own session', async () => {
  const store = storeWith([baseWatch(), baseWatch({ id: 'w2', session: 's2' })]);
  fs.writeFileSync(store.sharedLock, String(livePid));
  const outcome = await runWatcher({
    session: 's1',
    store,
    tools: { fetchImpl: vercelFetch([{ readyState: 'READY', url: 'web-1.vercel.app' }]), credentialFor: everyCredential },
    clock: () => Date.parse('2026-12-10T06:10:00Z'),
    pause: async () => fs.rmSync(store.sharedLock),
  });
  assert.equal(outcome.role, 'poller');
  assert.match(outcome.message, /dev deploy of 1a2b3c4 finished \(Vercel, https:\/\/web-1\.vercel\.app\)/);
  assert.equal(store.box.take('pending', 's2').deploys.length, 1);
  assert.equal(store.watches().length, 0);
  assert.equal(fs.existsSync(store.sharedLock), false);
});

test('held deploys from an earlier turn wake the session as soon as the Stop hook runs', async () => {
  const store = deployStore(scratch());
  store.box.add('batch', 's1', { deploys: [succeededEvent] }, '2026-12-10T06:00:00Z');
  const outcome = await runWatcher({ session: 's1', store, tools: {} });
  assert.equal(outcome.role, 'held');
  assert.match(outcome.message, /finished/);
});

test('the post hook runs from the command line and stays quiet for a command that deploys nothing', async () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy-watcher.mjs');
  const state = scratch();
  const result = await new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [script, 'post'],
      { env: { PATH: path.dirname(process.execPath), HOME: state, REPLY_WAITER_STATE_DIR: state, REPLY_WAITER_DEPLOY_CONFIG: path.join(state, 'missing.json') } },
      (error, stdout) => resolve({ code: error ? error.code : 0, stdout }),
    );
    child.stdin.end(JSON.stringify({ session_id: 's1', tool_name: 'Bash', cwd: state, tool_input: { command: 'ls' }, tool_response: { stdout: '' } }));
  });
  assert.deepEqual(result, { code: 0, stdout: '' });
});

test('a deployment workflow awaiting maintainer approval stays pending', () => {
  assert.equal(githubActionsStatus([{ name: 'Deploy', status: 'completed', conclusion: 'action_required' }]).state, 'pending');
});
