import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../github-watcher.mjs';
import { projectEvents } from '../gitlab-watcher.mjs';

const now = '2026-12-14T12:00:00Z';
const sha = 'abcdef123456';
const me = 'reader';
const repo = 'example/app';
const project = { host: 'gitlab.com', project: repo };
function fixture() {
  const pull = { number: 1, user: { login: 'author' }, head: { sha }, base: { ref: 'main' }, title: 'Change' };
  const mr = { iid: 1, sha, author: { username: 'author' }, reviewers: [{ username: me }], title: 'Change', created_at: now };
  const routes = { 'pulls/1': [pull], 'merge_requests/1': mr };
  const calls = [];
  const lookup = (url) => {
    const route = decodeURIComponent(url)
      .split(repo + '/')
      .at(-1)
      .split('?')[0];
    calls.push(route);
    if (route === 'pulls') return [pull];
    if (route === 'merge_requests') return [mr];
    return routes[route] ?? [];
  };
  const github = (state = {}, options = {}) =>
    check({
      config: {
        repos: [repo],
        watchOwnPullRequests: true,
        watchReviewQueue: true,
        ignoreAuthors: [],
        ignoreCommenters: [],
        watchReviewCI: true,
        ...options,
      },
      state,
      me,
      gh: lookup,
      now: () => now,
    });
  const gitlab = (state = { since: '2026-12-14T11:00:00Z' }, options = {}) =>
    projectEvents({
      project,
      me,
      state,
      now,
      get: lookup,
      watchReviewCI: true,
      events: { review: true, opened: true, ready: true, pipeline: true },
      ...options,
    });
  return { pull, mr, routes, calls, github, gitlab, lookup };
}

test('reviewed GitHub head waits for named statuses and jobs then reports once', async () => {
  const { github, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  const status = { context: 'external', state: 'pending' };
  routes['commits/' + sha + '/status'] = [{ statuses: [status, { context: null, state: 'pending' }] }];
  routes['commits/' + sha + '/check-runs'] = [{ name: 'Test', status: 'completed', conclusion: 'cancelled' }];
  assert.deepEqual((await github()).updates, []);
  status.state = 'failure';
  const first = await github();
  assert.equal(first.updates[0].text, 'checks finished on #1 at abcdef12: red: Test, external');
  assert.deepEqual((await github(first.state)).updates, []);
});
test('GitHub checks require a claim or active review and the head must still match', async () => {
  const { github, routes } = fixture();
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  assert.deepEqual((await github()).updates, []);
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  assert.match((await github()).updates[0].text, /green/);
  routes['pulls/1'] = [{ head: { sha: 'next' } }];
  assert.deepEqual((await github()).updates, []);
});
test('GitLab reviewer waits for all pipelines then sees failed job names once', async () => {
  const { gitlab, routes } = fixture();
  routes['merge_requests/1/notes'] = [{ author: { username: me }, id: 9 }];
  const pipeline = { id: 2, status: 'running', sha };
  routes['merge_requests/1/pipelines'] = [{ id: 1, status: 'success', sha }, pipeline];
  routes['pipelines/2/jobs'] = [
    { name: 'unit', status: 'failed' },
    { name: 'lint', status: 'canceled' },
  ];
  assert.deepEqual(
    (await gitlab()).events.filter((e) => e.kind === 'review'),
    [],
  );
  pipeline.status = 'failed';
  const first = await gitlab();
  assert.equal(first.events.find((e) => e.kind === 'review').detail, 'checks finished on !1 at abcdef12: red: unit, lint');
  assert.deepEqual((await gitlab(first.state)).events, []);
});
test('GitLab claim qualifies while unclaimed or moved heads stay quiet', async () => {
  const { gitlab, routes } = fixture();
  const verdict = async () => (await gitlab()).events.find((e) => e.kind === 'review')?.detail;
  routes['merge_requests/1/pipelines'] = [{ id: 1, status: 'success', sha }];
  assert.equal(await verdict(), undefined);
  routes['merge_requests/1/award_emoji'] = [{ user: { username: me }, name: 'eyes', created_at: now }];
  assert.match(await verdict(), /green/);
  routes['merge_requests/1'] = { sha: 'other' };
  assert.equal(await verdict(), undefined);
});

test('handled heads still wake with the review queue disabled and reactions are cached', async () => {
  const { routes, calls, lookup } = fixture();
  const run = (state) =>
    check({
      state,
      me,
      gh: lookup,
      now: () => now,
      handled: { 'example/app#1': sha },
      config: { repos: [repo], ignoreAuthors: [], watchReviewQueue: false, watchReviewCI: true },
    });
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  const first = await run({});
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  assert.match((await run(first.state)).updates[0].text, /green/);
  assert.equal(calls.filter((item) => item.endsWith('reactions')).length, 1);
});
test('GitLab newest pipeline wins and a final head change prevents delivery', async () => {
  const { gitlab, routes, lookup } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me } }];
  routes['merge_requests/1/pipelines'] = [
    { sha, id: 1, status: 'failed' },
    { sha, id: 2, status: 'manual' },
    { sha, id: 3, status: 'scheduled', ref: 'other' },
  ];
  assert.match((await gitlab()).events.find((e) => e.kind === 'review').detail, /green/);
  let count = 0;
  const result = await gitlab(undefined, {
    get: (url) => (url.endsWith('/merge_requests/1') && ++count === 2 ? { sha: 'moved' } : lookup(url)),
  });
  assert.equal(count, 2);
  assert.equal(
    result.events.some((e) => e.kind === 'review'),
    false,
  );
});
async function isolateReleases(t) {
  const fs = await import('node:fs');
  const dir = fs.mkdtempSync((await import('node:os')).tmpdir() + '/rw-release-');
  const prior = process.env.REPLY_WAITER_STATE_DIR;
  process.env.REPLY_WAITER_STATE_DIR = dir;
  t.after(() => {
    if (prior) process.env.REPLY_WAITER_STATE_DIR = prior;
    else delete process.env.REPLY_WAITER_STATE_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test('released claim follows only that head until approval or expiry', async (t) => {
  const { runReview, releasedAt, parseTarget } = await import('../review-claims.mjs');
  await isolateReleases(t);
  const url = 'https://github.com/example/app/pull/1';
  const fetchImpl = async (route, options) => ({
    ok: true,
    status: options.method === 'DELETE' ? 204 : 200,
    json: async () =>
      route.endsWith('/user')
        ? { login: me }
        : route.includes('/reactions')
          ? [{ id: 1, user: { login: me }, content: 'eyes' }]
          : { head: { sha } },
  });
  await runReview(['release', url], { tokenOf: () => 'example', fetchImpl, now: () => now });
  assert.equal(releasedAt(parseTarget(url), me, sha, '2026-12-14T18:00:00Z'), undefined);
  assert.equal(releasedAt(parseTarget(url), me, 'moved', now), undefined);
  const { github, routes } = fixture();
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  assert.match((await github()).updates[0].text, /green/);
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'APPROVED', submitted_at: now, commit_id: sha }];
  assert.deepEqual((await github()).updates, []);
  const cached = { ciClaims: { 'example/app#1': { sha, checked: Date.parse(now) - 1000, active: true } } };
  assert.deepEqual((await github(cached)).updates, []);
});

test('GitLab approval after release invalidates a cached claim', async (t) => {
  const { runReview } = await import('../review-claims.mjs');
  await isolateReleases(t);
  const fetchImpl = async (url, options) => ({
    ok: true,
    status: options.method === 'DELETE' ? 204 : 200,
    json: async () =>
      url.endsWith('/user') ? { username: me } : url.includes('/award_emoji') ? [{ id: 1, user: { username: me }, name: 'eyes' }] : { sha },
  });
  await runReview(['release', 'https://gitlab.com/example/app/-/merge_requests/1'], {
    tokenOf: () => 'example',
    fetchImpl,
    now: () => now,
  });
  const { gitlab, routes } = fixture();
  const state = { since: now, requests: { 1: { ciClaim: { sha, checked: Date.parse(now) - 1000, active: true } } } };
  routes['merge_requests/1/pipelines'] = [{ sha, id: 1, status: 'success' }];
  assert.match((await gitlab(state)).events.find((e) => e.kind === 'review').detail, /green/);
  routes['merge_requests/1/notes'] = [
    { id: 1, author: { username: me }, system: true, created_at: '2026-12-14T12:00:00.500Z', body: 'approved this merge request' },
  ];
  assert.equal(
    (await gitlab(state)).events.some((e) => e.kind === 'review'),
    false,
  );
});
