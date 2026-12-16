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
        flagCancelledRuns: true,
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
      flagCancelledRuns: true,
      events: { review: true, opened: true, ready: true, pipeline: true },
      ...options,
    });
  return { pull, mr, routes, calls, github, gitlab, lookup };
}

for (const own of [true, false]) {
  test('GitHub cancellation detection for ' + (own ? 'author' : 'reviewer'), async () => {
    const { github, routes, pull } = fixture();
    if (own) pull.user.login = me;
    else routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
    const runs = [
      { name: 'Unit', conclusion: 'cancelled', head_sha: sha, details_url: 'https://github.com/example/app/actions/runs/123/job/999' },
    ];
    routes['commits/' + sha + '/check-runs'] = [{ check_runs: runs }];
    const reasons = async () => (await github()).attention.flatMap((row) => row.reasons);
    assert.deepEqual(await reasons(), ['cancelled: Unit']);
    runs.push({ name: 'Unit', status: 'queued', head_sha: 'older' });
    assert.deepEqual(await reasons(), ['cancelled: Unit']);
    runs.push({ name: 'Unit', conclusion: 'skipped', head_sha: sha });
    assert.deepEqual(await reasons(), ['cancelled: Unit']);
    runs.push({ name: 'Unit', conclusion: 'success', head_sha: sha });
    const first = await github();
    assert.deepEqual(first.attention[0].reasons, ['cancelled duplicate: Unit, run 123, rerun with: gh run rerun 123 -R example/app']);
    assert.deepEqual((await github(first.state)).attention, []);
    runs.splice(0, runs.length, { name: 'Unit', conclusion: 'success' });
    assert.deepEqual(await reasons(), []);
  });
  test('GitLab retry detection and superseded pipeline for ' + (own ? 'author' : 'reviewer'), async () => {
    const { gitlab, routes, mr } = fixture();
    if (own) mr.author.username = me;
    const pipeline = { id: 1, sha, status: 'success' };
    routes['merge_requests/1/pipelines'] = [pipeline];
    const jobs = [{ name: 'Test', id: 7, status: 'canceled' }];
    routes['pipelines/1/jobs'] = jobs;
    const alerts = async () => (await gitlab()).events.filter((event) => event.kind === 'pipeline');
    assert.match((await alerts())[0].detail, /cancelled: Test/);
    jobs.push({ name: 'Test', id: 8, status: 'success' });
    assert.match((await alerts())[0].detail, /cancelled duplicate: Test, job 7, retry with: glab ci retry 7 -R example\/app/);
    pipeline.status = 'canceled';
    routes['merge_requests/1/pipelines'].unshift({ id: 2, sha, status: 'running' });
    routes['pipelines/2/jobs'] = [{ name: 'Test', id: 9, status: 'running' }];
    assert.deepEqual(await alerts(), []);
  });
}

test('GitHub caches claims per head and skips drafts and ignored authors', async () => {
  const { github, pull, calls } = fixture();
  const reactions = () => calls.filter((call) => call.endsWith('/reactions')).length;
  pull.draft = true;
  await github();
  pull.draft = false;
  await github({}, { ignoreAuthors: ['author'] });
  assert.equal(reactions(), 0);
  const first = await github();
  const second = await github(first.state);
  assert.equal(reactions(), 1);
  pull.head.sha = 'updated';
  await github(second.state);
  assert.equal(reactions(), 2);
});

test('GitHub includes pending checks and requests only the latest attempts', async () => {
  const { lookup, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  const urls = [];
  for (const status of ['waiting', 'pending', 'requested']) {
    routes['commits/' + sha + '/check-runs'] = [
      { name: 'Unit', conclusion: 'cancelled', details_url: 'https://github.com/example/app/actions/runs/10/job/12' },
      { name: 'Unit', status },
    ];
    const result = await check({
      state: {},
      me,
      config: { repos: [repo], watchReviewQueue: true, flagCancelledRuns: true, ignoreAuthors: [] },
      gh: (url) => {
        if (url.includes('/check-runs')) urls.push(url);
        return lookup(url);
      },
      now: () => now,
    });
    assert.match(result.attention[0].reasons[0], /cancelled duplicate/);
  }
  assert.equal(urls.length, 3);
  for (const url of urls) assert.match(url, /filter=latest/);
});

test('GitLab polls only tracked MRs until the pipeline finishes', async () => {
  const { gitlab, routes, lookup, mr } = fixture();
  mr.state = 'opened';
  const pipeline = { id: 1, status: 'running', sha };
  routes['merge_requests/1/pipelines'] = [pipeline];
  const first = await gitlab();
  const urls = [];
  const get = (url) => {
    urls.push(url);
    return url.includes('/merge_requests?') ? [] : lookup(url);
  };
  pipeline.status = 'success';
  const last = await gitlab(first.state, { get });
  assert.ok(urls.some((url) => url.endsWith('/merge_requests/1')));
  urls.length = 0;
  await gitlab(last.state, { get });
  assert.equal(urls.length, 2);
  assert.ok(urls.some((url) => url.includes('/merge_requests?') && url.includes('updated_after=')));
});

test('GitHub checks only claimed or reviewed teammate heads', async () => {
  const { github, calls, routes } = fixture();
  await github();
  const reads = () => calls.filter((url) => url.endsWith('/check-runs')).length;
  assert.equal(reads(), 0);
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  await github();
  assert.equal(reads(), 1);
});

test('manual GitLab pipelines stop tracking and the jobs query excludes retried attempts', async () => {
  const { gitlab, routes, lookup } = fixture();
  routes['merge_requests/1/pipelines'] = [{ id: 1, sha, status: 'manual' }];
  const urls = [];
  const result = await gitlab(undefined, {
    get: (url) => {
      urls.push(url);
      return lookup(url);
    },
  });
  assert.equal(result.state.requests[1].trackRuns, false);
  assert.ok(urls.some((url) => url.includes('/jobs?')));
  assert.ok(urls.every((url) => !url.includes('include_retried')));
});
