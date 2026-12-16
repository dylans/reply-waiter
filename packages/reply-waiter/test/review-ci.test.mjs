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
