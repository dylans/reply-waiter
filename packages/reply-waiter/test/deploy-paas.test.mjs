import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deployRequests, jsonName, tomlString } from '../deploy-commands.mjs';
import {
  checkDeploy,
  flyStatus,
  makeCli,
  pagesStatus,
  railwayQueries,
  railwayStatus,
  renderStatus,
  signedInCli,
  workersStatus,
} from '../deploy-providers.mjs';
import { deliver, deployCredential, deployStore, pollWatches, readConfig, wakeMessage, watchesFor } from '../deploy-watcher.mjs';

const sha = '1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b';
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-paas-'));
const startedAt = '2026-12-10T06:00:00Z';
const now = '2026-12-10T06:10:00Z';
const everyCredential = () => 'token';

const fakeGit = ({ head = sha } = {}) => ({
  remote: () => ({ host: 'github.com', path: 'acme/web' }),
  branch: () => 'main',
  revParse: (cwd, ref) => (ref === 'HEAD' ? head : null),
});

const files = contents => file => contents[path.basename(file)] ?? null;

const requestsFor = (command, { output = '', contents = {}, git = fakeGit() } = {}) =>
  deployRequests(command, { cwd: '/work/web', git, output, readText: files(contents) });

const writeConfig = config => {
  const file = path.join(scratch(), 'deploy.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
};

const config = readConfig(
  writeConfig({
    targets: [
      { environment: 'production', provider: 'fly', app: 'acme-web', repo: 'acme/web' },
      { environment: 'production', repo: 'acme/web', branches: ['main'], provider: 'render', service: 'srv-acme123' },
      { environment: 'production', repo: 'acme/web', branches: ['main'], provider: 'railway', service: 'svc-1111', environmentId: 'env-2222' },
      { environment: 'production', provider: 'cloudflare-workers', worker: 'acme-api', account: '0123456789abcdef0123456789abcdef', repo: 'acme/web' },
      { environment: 'preview', repo: 'acme/web', branches: ['main'], provider: 'cloudflare-pages', project: 'acme-site', account: '0123456789abcdef0123456789abcdef' },
    ],
  }),
);

const watch = (provider, target, fields = {}) => ({
  id: `${provider}-1`,
  session: 's1',
  provider,
  environment: 'production',
  target: { provider, ...target },
  sha: null,
  merge: null,
  baseline: null,
  startedAt,
  giveUpAt: '2026-12-10T08:00:00Z',
  ...fields,
});

const storeWith = watches => {
  const store = deployStore(scratch());
  watches.forEach(item => store.saveWatch(item));
  return store;
};

const jsonResponse = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

test('config values are read from fly.toml and wrangler files, top-level keys only', () => {
  assert.equal(tomlString('app = "acme-web"\nprimary_region = "iad"\n[env]\n  app = "other"', 'app'), 'acme-web');
  assert.equal(tomlString('[build]\nname = "inner"', 'name'), null);
  assert.equal(jsonName('{\n  // the worker\n  "name": "acme-api",\n  "kv_namespaces": [{ "binding": "KV", "name": "x" }],\n}'), 'acme-api');
  assert.equal(jsonName(null), null);
});

test('fly deploy names the app from --app or fly.toml, and a deploy that already printed its result is not watched', () => {
  assert.deepEqual(requestsFor('fly deploy --detach --app acme-web'), [{ type: 'fly', app: 'acme-web', cli: 'fly' }]);
  assert.deepEqual(requestsFor('flyctl deploy --detach', { contents: { 'fly.toml': 'app = "acme-web"\n' } }), [{ type: 'fly', app: 'acme-web', cli: 'flyctl' }]);
  assert.deepEqual(requestsFor('fly deploy', { contents: { 'fly.toml': 'app = "acme-web"\n' }, output: 'Visit your newly deployed app at https://acme-web.fly.dev/' }), []);
  assert.deepEqual(requestsFor('fly deploy', { output: 'Error: failed to fetch an image or build from source' }), []);
  assert.deepEqual(requestsFor('fly deploy'), []);
  assert.deepEqual(requestsFor('fly releases --app acme-web'), []);
});

test('render deploys create names the service and the deploy it printed', () => {
  assert.deepEqual(requestsFor('render deploys create srv-acme123 -o json --confirm', { output: '{"id": "dep-abc456", "status": "created"}' }), [
    { type: 'render', service: 'srv-acme123', deployment: 'dep-abc456' },
  ]);
  assert.deepEqual(requestsFor('render deploys create srv-acme123 --confirm'), [{ type: 'render', service: 'srv-acme123', deployment: null }]);
  assert.deepEqual(requestsFor('render deploys create srv-acme123 --wait', { output: 'Deploy live' }), []);
  assert.deepEqual(requestsFor('render services list'), []);
});

test('railway up reads the deployment id from --json output, or the service from the logs link', () => {
  assert.deepEqual(
    requestsFor('railway up --detach --json', { output: '{"deploymentId":"dep-7777","logsUrl":"https://railway.com/project/p-1/service/svc-1111?id=dep-7777"}' }),
    [{ type: 'railway', deployment: 'dep-7777', service: 'svc-1111' }],
  );
  assert.deepEqual(requestsFor('railway up --detach', { output: '  Deployment: https://railway.com/project/p-1/service/svc-1111' }), [
    { type: 'railway', deployment: null, service: 'svc-1111' },
  ]);
  assert.deepEqual(requestsFor('railway up', { output: 'Deployment: https://railway.com/project/p-1/service/svc-1111\nDeploy complete' }), []);
  assert.deepEqual(requestsFor('railway up --detach', { output: 'Indexing...' }), []);
});

test('wrangler deploy watches a Worker only while its result is unknown, named from --name, --env or the config file', () => {
  assert.deepEqual(requestsFor('npx wrangler deploy --env staging', { contents: { 'wrangler.toml': 'name = "acme-api"\nmain = "src/index.ts"\n' } }), [
    { type: 'cloudflare-workers', worker: 'acme-api-staging', cwd: '/work/web' },
  ]);
  assert.deepEqual(requestsFor('wrangler deploy --name acme-api'), [{ type: 'cloudflare-workers', worker: 'acme-api', cwd: '/work/web' }]);
  assert.deepEqual(
    requestsFor('wrangler deploy', {
      contents: { 'wrangler.jsonc': '{ "name": "acme-api" }' },
      output: 'Uploaded acme-api (2.1 sec)\nDeployed acme-api triggers (0.3 sec)\n  https://acme-api.acme.workers.dev\nCurrent Version ID: 6e8f2c1a-0000-4000-8000-000000000000',
    }),
    [],
  );
  assert.deepEqual(requestsFor('wrangler deployments list --json'), []);
});

test('wrangler pages deploy watches by the commit it uploads, or by the deployment id it printed', () => {
  assert.deepEqual(requestsFor('wrangler pages deploy dist --project-name acme-site'), [
    { type: 'cloudflare-pages', project: 'acme-site', account: null, deployment: null, sha },
  ]);
  const unsure = [
    "✨ Deployment complete! However, we couldn't ascertain the final status of your deployment.",
    '⚡️ Visit your deployment at https://1a2b3c4d.acme-site.pages.dev',
    '⚡️ Check the deployment details on the Cloudflare dashboard: https://dash.cloudflare.com/0123456789abcdef0123456789abcdef/pages/view/acme-site/5f0e8d7c-1111-4222-8333-944445555666',
  ].join('\n');
  assert.deepEqual(requestsFor('wrangler pages deploy dist --project-name acme-site', { output: unsure }), [
    { type: 'cloudflare-pages', project: 'acme-site', account: '0123456789abcdef0123456789abcdef', deployment: '5f0e8d7c-1111-4222-8333-944445555666', sha: null },
  ]);
  assert.deepEqual(requestsFor('wrangler pages deploy dist --project-name acme-site', { output: '✨ Deployment complete! Take a peek over at https://1a2b3c4d.acme-site.pages.dev' }), []);
});

test('a command watch takes the environment and account from a matching target', () => {
  const nowMs = Date.parse(startedAt);
  const workers = watchesFor([{ type: 'cloudflare-workers', worker: 'acme-api', cwd: '/work/web' }], { config, session: 's1', now: nowMs, credentialFor: everyCredential }).watches[0];
  assert.deepEqual([workers.environment, workers.target.account, workers.target.worker, workers.target.cwd], ['production', '0123456789abcdef0123456789abcdef', 'acme-api', '/work/web']);
  const pages = watchesFor([{ type: 'cloudflare-pages', project: 'acme-site', account: null, deployment: null, sha }], { config, session: 's1', now: nowMs, credentialFor: everyCredential }).watches[0];
  assert.deepEqual([pages.sha, pages.target.account, pages.environment], [sha, '0123456789abcdef0123456789abcdef', 'preview']);
  const otherApp = watchesFor([{ type: 'fly', app: 'other-app', cli: 'fly' }], { config, session: 's1', now: nowMs, credentialFor: everyCredential }).watches[0];
  assert.deepEqual([otherApp.target.app, otherApp.environment], ['other-app', null]);
});

test('a push watches Render, Railway and Pages by commit, but not Fly.io or Workers, which cannot tell commits apart', () => {
  const { watches } = watchesFor([{ type: 'push', host: 'github.com', repo: 'acme/web', branch: 'main', sha }], { config, session: 's1', now: Date.parse(startedAt), credentialFor: everyCredential });
  assert.deepEqual(watches.map(item => [item.provider, item.sha]), [['render', sha], ['railway', sha], ['cloudflare-pages', sha]]);
});

test('credentials come from the environment, then Keychain, then the provider CLI sign-in for Fly.io and Workers', () => {
  const none = () => undefined;
  assert.equal(deployCredential('render', {}, { env: { RENDER_API_KEY: 'r' }, readKeychain: none }), 'r');
  assert.equal(deployCredential('render', {}, { env: {}, readKeychain: item => (item === 'reply-waiter-render' ? 'k' : undefined) }), 'k');
  assert.equal(deployCredential('render', {}, { env: {}, readKeychain: none }), undefined);
  assert.equal(deployCredential('cloudflare-pages', {}, { env: {}, readKeychain: item => (item === 'reply-waiter-cloudflare' ? 'cf' : undefined) }), 'cf');
  assert.equal(deployCredential('cloudflare-pages', {}, { env: {}, readKeychain: none }), undefined);
  assert.equal(deployCredential('fly', {}, { env: { FLY_API_TOKEN: 'f' }, readKeychain: none }), 'f');
  assert.equal(deployCredential('fly', {}, { env: {}, readKeychain: none }), signedInCli);
  assert.equal(deployCredential('cloudflare-workers', {}, { env: {}, readKeychain: none }), signedInCli);
  assert.deepEqual(deployCredential('railway', {}, { env: { RAILWAY_API_TOKEN: 'a', RAILWAY_TOKEN: 'p' }, readKeychain: none }), { authorization: 'Bearer a' });
  assert.deepEqual(deployCredential('railway', {}, { env: {}, readKeychain: item => (item === 'reply-waiter-railway' ? 'k' : undefined) }), { authorization: 'Bearer k' });
  assert.deepEqual(deployCredential('railway', {}, { env: { RAILWAY_TOKEN: 'p' }, readKeychain: none }), { 'project-access-token': 'p' });
  assert.equal(deployCredential('railway', {}, { env: {}, readKeychain: none }), undefined);
});

test('without a Render, Railway or Pages credential the deploy is not watched and the notice names the Keychain item', () => {
  const requests = [
    { type: 'render', service: 'srv-acme123', deployment: null },
    { type: 'railway', service: 'svc-1111', deployment: null },
    { type: 'cloudflare-pages', project: 'acme-site', account: null, deployment: null, sha },
  ];
  const { watches, notices } = watchesFor(requests, { config, session: 's1', now: Date.parse(startedAt), credentialFor: () => undefined });
  assert.deepEqual(watches, []);
  assert.deepEqual(
    notices.map(notice => notice.text.split('\n')[0]),
    ["reply-waiter: Render deploys won't wake this session.", "reply-waiter: Railway deploys won't wake this session.", "reply-waiter: Cloudflare Pages deploys won't wake this session."],
  );
  assert.match(notices[0].text, /reply-waiter-render/);
  assert.match(notices[1].text, /reply-waiter-railway/);
  assert.match(notices[2].text, /reply-waiter-cloudflare/);
});

const flyRelease = (version, status, created, fields = {}) => ({
  ID: `rel_${version}`,
  Version: version,
  Stable: status === 'complete',
  InProgress: false,
  Reason: '',
  Description: 'Release',
  Status: status,
  DeploymentStrategy: '',
  Metadata: null,
  User: { ID: 'u1', Email: 'alex@example.com', Name: 'Alex' },
  EvaluationID: '',
  CreatedAt: created,
  ImageRef: 'registry.fly.io/acme-web:deployment-01',
  ...fields,
});

test('Fly.io releases end complete, failed or interrupted, and only a release since the watch began counts', () => {
  assert.deepEqual(flyStatus(flyRelease(13, 'complete', now), 'acme-web'), { state: 'succeeded', ref: 'acme-web v13', url: 'https://fly.io/apps/acme-web' });
  assert.deepEqual(flyStatus(flyRelease(13, 'failed', now, { Metadata: { post_deployment_info: {}, PostDeploymentInfo: { Error: 'smoke checks for 148e1 failed: the app appears to be crashing' } } }), 'acme-web'), {
    state: 'failed',
    detail: 'smoke checks for 148e1 failed: the app appears to be crashing',
    ref: 'acme-web v13',
    url: 'https://fly.io/apps/acme-web',
  });
  assert.equal(flyStatus(flyRelease(13, 'interrupted', now), 'acme-web').detail, 'was interrupted');
  assert.equal(flyStatus(flyRelease(13, 'running', now), 'acme-web').state, 'pending');
  assert.equal(flyStatus(null, 'acme-web').state, 'pending');
});

const cliReturning = (body, calls) => (command, args, options) => {
  calls.push({ command, args, env: options.env, cwd: options.cwd });
  return JSON.stringify(body);
};

test('a Fly.io watch reads `releases --json` read-only, passes a stored token, and wakes when its release finishes', async () => {
  const calls = [];
  const releases = [flyRelease(12, 'complete', '2026-12-09T22:00:00Z'), flyRelease(13, 'running', '2026-12-10T06:00:30Z')];
  const store = storeWith([watch('fly', { app: 'acme-web', cli: 'fly' })]);
  const tools = { cli: makeCli(cliReturning(releases, calls)), credentialFor: () => 'fly-token' };
  assert.deepEqual(await pollWatches({ store, now, tools }), { events: [], finished: [] });
  releases[1] = flyRelease(13, 'complete', '2026-12-10T06:00:30Z');
  const { events } = await pollWatches({ store, now, tools });
  assert.deepEqual(calls[0].args, ['releases', '--app', 'acme-web', '--json']);
  assert.equal(calls[0].command, 'fly');
  assert.equal(calls[0].env.FLY_API_TOKEN, 'fly-token');
  assert.equal(wakeMessage(events).split('\n')[1], '- production deploy of acme-web v13 finished (Fly.io, https://fly.io/apps/acme-web)');
});

test('an older Fly.io release does not end a watch that started after it', async () => {
  const store = storeWith([watch('fly', { app: 'acme-web' })]);
  const tools = { cli: makeCli(cliReturning([flyRelease(12, 'failed', '2026-12-09T22:00:00Z')], [])), credentialFor: () => signedInCli };
  assert.deepEqual(await pollWatches({ store, now, tools }), { events: [], finished: [] });
});

test('a signed-out or missing CLI ends the watch with a one-time notice that says how to sign in', async () => {
  const signedOut = () => {
    throw Object.assign(new Error('Command failed'), { stderr: "Error: no access token available. Please login with 'flyctl auth login'" });
  };
  const store = storeWith([watch('fly', { app: 'acme-web' }), watch('fly', { app: 'acme-api' }, { id: 'fly-2' })]);
  const { events, finished } = await pollWatches({ store, now, tools: { cli: makeCli(signedOut), credentialFor: () => signedInCli } });
  assert.deepEqual(finished, ['fly-1', 'fly-2']);
  const own = deliver({ events, store, session: 's1', profile: null, now });
  assert.equal(own.length, 1);
  assert.match(wakeMessage(own), /can't read Fly\.io deploys: flyctl is not signed in\. To fix it, run `fly auth login`, set FLY_API_TOKEN, or save a read-only Fly\.io token in Keychain as reply-waiter-fly/);
  const missing = makeCli(() => {
    throw Object.assign(new Error('spawn wrangler ENOENT'), { code: 'ENOENT' });
  });
  const workers = await pollWatches({ store: storeWith([watch('cloudflare-workers', { worker: 'acme-api' })]), now, tools: { cli: missing, credentialFor: () => signedInCli, exists: () => false } });
  assert.match(workers.events[0].detail, /wrangler is not installed or not on PATH/);
});

test('any other CLI failure is retried on the next poll instead of ending the watch', async () => {
  const flaky = makeCli(() => {
    throw Object.assign(new Error('Command failed'), { stderr: 'Error: failed to connect: connection reset' });
  });
  const errors = [];
  const store = storeWith([watch('fly', { app: 'acme-web' })]);
  const result = await pollWatches({ store, now, tools: { cli: flaky, credentialFor: () => signedInCli, onError: error => errors.push(error.message) } });
  assert.deepEqual(result, { events: [], finished: [] });
  assert.deepEqual(errors, ['flyctl releases failed: Error: failed to connect: connection reset']);
});

const renderDeploy = (status, fields = {}) => ({
  id: 'dep-abc456',
  commit: { id: sha, message: 'Fix checkout', createdAt: '2026-12-10T05:59:00Z' },
  status,
  trigger: 'new_commit',
  createdAt: '2026-12-10T06:00:20Z',
  updatedAt: '2026-12-10T06:03:00Z',
  finishedAt: null,
  ...fields,
});

test('Render deploys end live, or failed with the stage that failed', () => {
  assert.deepEqual(renderStatus(renderDeploy('live')), { state: 'succeeded', sha, ref: 'dep-abc456' });
  assert.deepEqual(renderStatus(renderDeploy('build_failed')), { state: 'failed', detail: 'build failed', sha, ref: 'dep-abc456' });
  assert.equal(renderStatus(renderDeploy('pre_deploy_failed')).detail, 'pre-deploy command failed');
  assert.equal(renderStatus(renderDeploy('update_failed')).detail, 'update failed');
  assert.equal(renderStatus(renderDeploy('canceled')).detail, 'was canceled');
  assert.equal(renderStatus(renderDeploy('deactivated')).state, 'succeeded');
  for (const status of ['created', 'queued', 'build_in_progress', 'update_in_progress', 'pre_deploy_in_progress']) {
    assert.equal(renderStatus(renderDeploy(status)).state, 'pending');
  }
});

test('a Render watch reads one deploy by id, or the service deploy list by commit', async () => {
  const urls = [];
  const fetchImpl = body => async (url, options) => {
    urls.push(url);
    assert.equal(options.headers.authorization, 'Bearer rnd_token');
    return jsonResponse(body);
  };
  const byId = await checkDeploy(watch('render', { service: 'srv-acme123', deployment: 'dep-abc456' }), { fetchImpl: fetchImpl(renderDeploy('update_in_progress')), credentialFor: () => 'rnd_token' });
  assert.equal(byId.state, 'pending');
  const listed = [{ cursor: 'c2', deploy: renderDeploy('live', { id: 'dep-other', commit: { id: 'other' } }) }, { cursor: 'c1', deploy: renderDeploy('build_failed') }];
  const byCommit = await checkDeploy(watch('render', { service: 'srv-acme123' }, { sha }), { fetchImpl: fetchImpl(listed), credentialFor: () => 'rnd_token' });
  assert.equal(byCommit.detail, 'build failed');
  assert.deepEqual(urls, ['https://api.render.com/v1/services/srv-acme123/deploys/dep-abc456', 'https://api.render.com/v1/services/srv-acme123/deploys?limit=20']);
});

test('a revoked Render key ends the watch with a one-time notice', async () => {
  const store = storeWith([watch('render', { service: 'srv-acme123', deployment: 'dep-abc456' })]);
  const { events, finished } = await pollWatches({ store, now, tools: { fetchImpl: async () => jsonResponse({ message: 'unauthorized' }, 401), credentialFor: everyCredential } });
  assert.deepEqual(finished, ['render-1']);
  assert.match(events[0].detail, /lost access to Render \(Render answered 401\)/);
});

const railwayDeployment = (status, fields = {}) => ({
  id: 'dep-7777',
  status,
  createdAt: '2026-12-10T06:00:40Z',
  staticUrl: 'acme-web-production.up.railway.app',
  meta: { commitHash: sha, branch: 'main' },
  ...fields,
});

test('Railway deployments end SUCCESS, FAILED or CRASHED, and a removed one is not a failure', () => {
  assert.deepEqual(railwayStatus(railwayDeployment('SUCCESS')), { state: 'succeeded', sha, url: 'https://acme-web-production.up.railway.app' });
  assert.equal(railwayStatus(railwayDeployment('SLEEPING')).state, 'succeeded');
  assert.equal(railwayStatus(railwayDeployment('FAILED')).detail, 'build or deploy failed');
  assert.equal(railwayStatus(railwayDeployment('CRASHED')).detail, 'crashed after it started');
  for (const status of ['REMOVED', 'REMOVING']) {
    const { state, detail } = railwayStatus(railwayDeployment(status));
    assert.deepEqual([state, detail], ['unresolved', 'was replaced or removed']);
  }
  for (const status of ['QUEUED', 'WAITING', 'INITIALIZING', 'BUILDING', 'DEPLOYING', 'NEEDS_APPROVAL']) {
    assert.equal(railwayStatus(railwayDeployment(status)).state, 'pending');
  }
});

test('a Railway watch queries one deployment by id, or the service deployments by commit', async () => {
  const posts = [];
  const fetchImpl = data => async (url, options) => {
    posts.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    return jsonResponse({ data });
  };
  const credentialFor = () => ({ authorization: 'Bearer rw_token' });
  const one = await checkDeploy(watch('railway', { deployment: 'dep-7777' }), { fetchImpl: fetchImpl({ deployment: railwayDeployment('BUILDING') }), credentialFor });
  assert.equal(one.state, 'pending');
  const edges = [{ node: railwayDeployment('SUCCESS', { id: 'dep-old', meta: { commitHash: 'other' } }) }, { node: railwayDeployment('CRASHED') }];
  const byCommit = await checkDeploy(watch('railway', { service: 'svc-1111', environmentId: 'env-2222' }, { sha }), { fetchImpl: fetchImpl({ deployments: { edges } }), credentialFor });
  assert.equal(byCommit.detail, 'crashed after it started');
  assert.deepEqual(posts.map(post => post.url), ['https://backboard.railway.com/graphql/v2', 'https://backboard.railway.com/graphql/v2']);
  assert.deepEqual(posts[0].body, { query: railwayQueries.one, variables: { id: 'dep-7777' } });
  assert.deepEqual(posts[1].body.variables, { input: { serviceId: 'svc-1111', environmentId: 'env-2222' }, first: 20 });
  assert.equal(posts[1].headers.authorization, 'Bearer rw_token');
  assert.ok(posts.every(post => post.body.query.startsWith('query ')));
});

test('a Railway authorization error ends the watch with a notice; another GraphQL error is retried', async () => {
  const answer = message => async () => jsonResponse({ data: null, errors: [{ message }] });
  const credentialFor = () => ({ 'project-access-token': 'p' });
  const denied = await pollWatches({ store: storeWith([watch('railway', { deployment: 'dep-7777' })]), now, tools: { fetchImpl: answer('Not Authorized'), credentialFor } });
  assert.match(denied.events[0].detail, /lost access to Railway/);
  const errors = [];
  const retried = await pollWatches({ store: storeWith([watch('railway', { deployment: 'dep-7777' })]), now, tools: { fetchImpl: answer('Problem processing request'), credentialFor, onError: error => errors.push(error.message) } });
  assert.deepEqual(retried, { events: [], finished: [] });
  assert.deepEqual(errors, ['Railway answered Problem processing request']);
});

const workerDeployment = (created, version) => ({
  id: `d-${version}`,
  source: 'wrangler',
  strategy: 'percentage',
  author_email: 'sam@example.com',
  annotations: { 'workers/triggered_by': 'deployment' },
  created_on: created,
  versions: [{ version_id: `${version}-0000-4000-8000-000000000000`, percentage: 100 }],
});

test('a Workers watch finishes when a deployment newer than the watch appears in `deployments list --json`', async () => {
  const calls = [];
  const deployments = [workerDeployment('2026-12-09T20:00:00Z', 'aaaaaaaa')];
  const store = storeWith([watch('cloudflare-workers', { worker: 'acme-api', cwd: '/work/web', account: '0123456789abcdef0123456789abcdef' })]);
  const tools = { cli: makeCli(cliReturning(deployments, calls)), credentialFor: () => signedInCli, exists: file => file === '/work/web/node_modules/.bin/wrangler' };
  assert.deepEqual(await pollWatches({ store, now, tools }), { events: [], finished: [] });
  deployments.push(workerDeployment('2026-12-10T06:01:00Z', 'bbbbbbbb'));
  const { events } = await pollWatches({ store, now, tools });
  assert.equal(wakeMessage(events).split('\n')[1], '- production deploy of acme-api version bbbbbbbb finished (Cloudflare Workers)');
  assert.deepEqual([calls[0].command, calls[0].cwd, calls[0].env.CLOUDFLARE_ACCOUNT_ID], ['/work/web/node_modules/.bin/wrangler', '/work/web', '0123456789abcdef0123456789abcdef']);
  assert.deepEqual(calls[0].args, ['deployments', 'list', '--name', 'acme-api', '--json']);
  assert.equal(workersStatus(null, 'acme-api').state, 'pending');
});

const pagesDeployment = (stage, status, fields = {}) => ({
  id: '5f0e8d7c-1111-4222-8333-944445555666',
  short_id: '5f0e8d7c',
  url: 'https://5f0e8d7c.acme-site.pages.dev',
  environment: 'preview',
  created_on: '2026-12-10T06:00:10Z',
  latest_stage: { name: stage, status, started_on: '2026-12-10T06:00:10Z', ended_on: null },
  deployment_trigger: { type: 'github:push', metadata: { branch: 'main', commit_hash: sha, commit_message: 'Fix checkout', commit_dirty: false } },
  aliases: null,
  ...fields,
});

test('Cloudflare Pages deployments finish when the deploy stage succeeds, and fail when any stage fails', () => {
  assert.deepEqual(pagesStatus(pagesDeployment('deploy', 'success')), { state: 'succeeded', url: 'https://5f0e8d7c.acme-site.pages.dev', sha, environment: 'preview' });
  assert.equal(pagesStatus(pagesDeployment('build', 'failure')).detail, 'build stage failed');
  assert.equal(pagesStatus(pagesDeployment('deploy', 'canceled')).detail, 'was canceled');
  assert.equal(pagesStatus(pagesDeployment('build', 'success')).state, 'pending');
  assert.equal(pagesStatus(pagesDeployment('build', 'active')).state, 'pending');
  assert.equal(pagesStatus(pagesDeployment('queued', 'idle')).state, 'pending');
  assert.equal(pagesStatus(null).state, 'pending');
});

test('a Pages watch reads the project deployments with a bearer token and matches the commit', async () => {
  const urls = [];
  const fetchImpl = async (url, options) => {
    urls.push(url);
    assert.equal(options.headers.authorization, 'Bearer cf_token');
    return jsonResponse({ success: true, errors: [], messages: [], result: [pagesDeployment('deploy', 'success', { deployment_trigger: { metadata: { commit_hash: 'other' } } }), pagesDeployment('build', 'failure')] });
  };
  const status = await checkDeploy(watch('cloudflare-pages', { project: 'acme-site', account: '0123456789abcdef0123456789abcdef' }, { sha }), { fetchImpl, credentialFor: () => 'cf_token' });
  assert.equal(status.detail, 'build stage failed');
  assert.deepEqual(urls, ['https://api.cloudflare.com/client/v4/accounts/0123456789abcdef0123456789abcdef/pages/projects/acme-site/deployments?per_page=25']);
});

test('a Pages watch without an account id ends with a notice that says where to set it', async () => {
  const store = storeWith([watch('cloudflare-pages', { project: 'acme-site' }, { sha })]);
  const { events, finished } = await pollWatches({ store, now, tools: { fetchImpl: () => assert.fail('no call without an account'), credentialFor: everyCredential } });
  assert.deepEqual(finished, ['cloudflare-pages-1']);
  assert.match(events[0].detail, /set `account` on the cloudflare-pages target in deploy\.json/);
});

test('a still-running deploy on each provider keeps its watch and wakes nothing', async () => {
  const store = storeWith([
    watch('fly', { app: 'acme-web' }),
    watch('render', { service: 'srv-acme123', deployment: 'dep-abc456' }, { id: 'render-1' }),
    watch('railway', { deployment: 'dep-7777' }, { id: 'railway-1' }),
    watch('cloudflare-workers', { worker: 'acme-api' }, { id: 'workers-1' }),
    watch('cloudflare-pages', { project: 'acme-site', account: '0123456789abcdef0123456789abcdef', deployment: '5f0e8d7c-1111-4222-8333-944445555666' }, { id: 'pages-1' }),
  ]);
  const fetchImpl = async url => {
    if (url.includes('render.com')) {
      return jsonResponse(renderDeploy('build_in_progress'));
    }
    if (url.includes('railway.com')) {
      return jsonResponse({ data: { deployment: railwayDeployment('DEPLOYING') } });
    }
    return jsonResponse({ success: true, result: pagesDeployment('build', 'active') });
  };
  const cli = makeCli((command, args) => JSON.stringify(args[0] === 'releases' ? [flyRelease(13, 'running', '2026-12-10T06:00:30Z')] : [workerDeployment('2026-12-09T20:00:00Z', 'aaaaaaaa')]));
  const result = await pollWatches({ store, now, tools: { fetchImpl, cli, credentialFor: everyCredential, exists: () => false } });
  assert.deepEqual(result, { events: [], finished: [] });
  assert.equal(store.watches().length, 5);
});

test('a failed Render deploy wakes its own session and queues one for another session', async () => {
  const store = storeWith([
    watch('render', { service: 'srv-acme123', deployment: 'dep-abc456' }),
    watch('render', { service: 'srv-acme123', deployment: 'dep-abc456' }, { id: 'render-2', session: 's2' }),
  ]);
  const { events } = await pollWatches({ store, now, tools: { fetchImpl: async () => jsonResponse(renderDeploy('build_failed')), credentialFor: everyCredential } });
  const own = deliver({ events, store, session: 's1', profile: { preset: 'engineer' }, now });
  assert.equal(wakeMessage(own).split('\n')[1], '- production deploy of 1a2b3c4 failed: build failed (Render)');
  assert.equal(store.box.take('pending', 's2').deploys[0].provider, 'render');
});

test('a finished Railway deploy follows the preset: batched for engineer, digest for product', async () => {
  const poll = async () => {
    const store = storeWith([watch('railway', { deployment: 'dep-7777' })]);
    const { events } = await pollWatches({ store, now, tools: { fetchImpl: async () => jsonResponse({ data: { deployment: railwayDeployment('SUCCESS') } }), credentialFor: everyCredential } });
    return { store, events };
  };
  const engineer = await poll();
  assert.deepEqual(deliver({ events: engineer.events, store: engineer.store, session: 's1', profile: { preset: 'engineer' }, now }), []);
  assert.equal(engineer.store.box.take('batch', 's1').deploys[0].provider, 'railway');
  const infra = await poll();
  assert.equal(deliver({ events: infra.events, store: infra.store, session: 's1', profile: { preset: 'infra' }, now }).length, 1);
  const product = await poll();
  assert.deepEqual(deliver({ events: product.events, store: product.store, session: 's1', profile: { preset: 'product' }, now }), []);
});
