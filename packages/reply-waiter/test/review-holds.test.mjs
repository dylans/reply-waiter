import '../scripts/isolate-credentials.mjs';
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
        holdReviewRequests: true,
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
      holdReviewRequests: true,
      events: { review: true, opened: true, ready: true, pipeline: true },
      ...options,
    });
  return { pull, mr, routes, calls, github, gitlab, lookup };
}

const review = (login, state) => ({ user: { login }, commit_id: sha, state });
test('GitHub holds once then releases when the reviewer approves or the head moves', async () => {
  const { routes, github, pull } = fixture();
  const reviews = [review(me, 'COMMENTED'), review('other', 'CHANGES_REQUESTED')];
  routes['pulls/1/reviews'] = reviews;
  const held = await github();
  assert.equal(held.holds[0].summary, 'held: waiting on other change request');
  assert.equal(held.toReview.length, 0);
  assert.equal((await github(held.state)).holds, undefined);
  reviews.push(review('other', 'APPROVED'));
  const released = await github(held.state);
  assert.equal(released.toReview.length, 1);
  assert.deepEqual((await github(released.state)).toReview, []);
  reviews.pop();
  pull.head.sha = 'next';
  assert.equal((await github(held.state)).toReview.length, 1);
});
test('GitHub excludes apps, bots and my approved reviews', async () => {
  const { routes, github } = fixture();
  for (const name of ['service-reviewer', 'other[bot]', 'app', 'integration', 'project_123_bot_xyz']) {
    const other = review(name, 'CHANGES_REQUESTED');
    if (name === 'app') other.user.type = 'Bot';
    if (name === 'integration') other.user.app_id = 11;
    routes['pulls/1/reviews'] = [review(me, 'COMMENTED'), other];
    assert.equal((await github({}, { ignoreReviewers: ['service-reviewer'] })).holds, undefined);
  }
  routes['pulls/1/reviews'] = [review(me, 'APPROVED'), review('other', 'CHANGES_REQUESTED')];
  assert.equal((await github({}, { ignoreReviewers: ['service-reviewer'] })).holds, undefined);
});
test('GitLab change requests and unresolved discussions release exactly once', async () => {
  const { routes, gitlab, mr } = fixture();
  const user = { username: 'other' };
  routes['merge_requests/1/versions'] = [{ head_commit_sha: sha, created_at: '2026-12-14T10:00:00Z' }];
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: '2026-12-14T11:10:00Z' }];
  const reviewer = { user, state: 'requested_changes' };
  routes['merge_requests/1/reviewers'] = [reviewer];
  const held = await gitlab();
  assert.equal(held.holds[0].summary, 'held: waiting on other change request');
  assert.deepEqual(held.events, []);
  reviewer.state = 'approved';
  const first = { author: user, created_at: now, resolvable: true, resolved: false };
  routes['merge_requests/1/discussions'] = [{ notes: [first] }];
  assert.deepEqual((await gitlab(held.state)).events, []);
  first.resolved = true;
  const release = await gitlab(held.state);
  assert.equal(release.events.length, 1);
  assert.deepEqual((await gitlab(release.state)).events, []);
  reviewer.state = 'requested_changes';
  user.bot = true;
  assert.equal((await gitlab()).holds.length, 0);
  user.bot = false;
  mr.sha = 'new';
  assert.equal((await gitlab(held.state)).events.length, 1);
});

test('no review yet holds through comments until a dismissal', async () => {
  const { github, routes } = fixture();
  const reviews = [review('other', 'CHANGES_REQUESTED'), review('other', 'COMMENTED')];
  routes['pulls/1/reviews'] = reviews;
  const held = await github();
  assert.equal(held.holds.length, 1);
  reviews.push(review('other', 'DISMISSED'));
  assert.equal((await github(held.state)).toReview.length, 1);
});
test('direct request bypasses a GitLab hold and retained comment tracks its original version', async () => {
  const { gitlab, routes } = fixture();
  routes['merge_requests/1/versions'] = [{ head_commit_sha: sha, created_at: '2026-12-14T10:00:00Z' }];
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: '2026-12-14T11:10:00Z' }];
  routes['merge_requests/1/reviewers'] = [{ user: { username: 'other' }, state: 'requested_changes' }];
  const held = await gitlab();
  routes['merge_requests/1/notes'] = [
    { id: 2, author: { username: 'author' }, system: true, body: 'requested review from @reader', created_at: now },
  ];
  const next = await gitlab(held.state);
  assert.equal(next.events.length, 1);
  assert.match(next.events[0].detail, /asked you/);
  assert.equal(next.state.requests[1].reviewHold, 'other');
});

test('an approval still counts after a follow-up comment', async () => {
  const { github, routes } = fixture();
  const reviews = [review(me, 'APPROVED'), review(me, 'COMMENTED'), review('other', 'CHANGES_REQUESTED')];
  routes['pulls/1/reviews'] = reviews;
  const result = await github();
  assert.equal(result.holds, undefined);
  reviews.push(review('other', 'APPROVED'));
  assert.deepEqual((await github(result.state)).toReview, []);
});

test('GitLab maps a late-observed comment to its original version and excludes service reviewers', async () => {
  const { gitlab, routes } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: '2026-12-14T11:10:00Z' }];
  routes['merge_requests/1/versions'] = [
    { head_commit_sha: sha, created_at: '2026-12-14T11:20:00Z' },
    { head_commit_sha: 'old', created_at: '2026-12-14T11:00:00Z' },
    { head_commit_sha: 'older', created_at: '2026-12-14T10:00:00Z' },
  ];
  routes['merge_requests/1/reviewers'] = [{ user: { username: 'other' }, state: 'requested_changes' }];
  const result = await gitlab();
  assert.equal(result.state.requests[1].commentHead, 'old');
  assert.deepEqual(result.holds, []);
  routes['merge_requests/1/notes'] = [{ id: 2, author: { username: me }, created_at: now }];
  for (const username of ['project_42_bot_123', 'group_23_bot', 'review-service']) {
    routes['merge_requests/1/reviewers'] = [{ user: { username }, state: 'requested_changes' }];
    assert.deepEqual((await gitlab(result.state, { ignoreReviewers: ['review-service'] })).holds, []);
  }
});

test('a held MR absent from the incremental list is checked without replaying older notes', async () => {
  const { gitlab, routes, mr, lookup } = fixture();
  mr.state = 'opened';
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: '2026-12-14T11:10:00Z' }];
  routes['merge_requests/1/versions'] = [{ head_commit_sha: sha, created_at: '2026-12-14T10:00:00Z' }];
  routes['merge_requests/1/reviewers'] = [{ user: { username: 'other' }, state: 'requested_changes' }];
  const held = await gitlab();
  const get = (url) => {
    if (url.includes('/merge_requests?')) {
      assert.match(url, /updated_after=/);
      return [];
    }
    if (url.includes('/notes?')) {
      assert.match(url, /sort=desc/);
      if (url.endsWith('&page=2')) return routes['merge_requests/1/notes'];
      return Array.from({ length: 100 }, (_, index) => ({ id: 101 - index, system: true, body: 'updated' }));
    }
    return lookup(url);
  };
  const next = await gitlab(held.state, { get });
  assert.equal(next.state.requests[1].commentHead, sha);
  assert.deepEqual(next.events, []);
  routes['merge_requests/1/reviewers'] = [];
  const released = await gitlab(next.state, { get });
  assert.equal(released.events.length, 1);
  assert.equal(released.events[0].detail, 'change request cleared');
});

test('a GitHub hold suppresses CI without recording a queue hold when the queue is disabled', async () => {
  const { github, routes, calls } = fixture();
  routes['pulls/1/reviews'] = [review(me, 'COMMENTED'), review('other', 'CHANGES_REQUESTED')];
  routes['commits/' + sha + '/check-runs'] = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  const key = repo + '#1';
  const result = await github({ waitingCI: { [key]: sha } }, { watchReviewCI: true, watchReviewQueue: false });
  assert.deepEqual(calls, ['pulls', 'pulls/1/reviews', 'commits/' + sha + '/check-runs', 'commits/' + sha + '/status', 'pulls/1']);
  assert.deepEqual(result.state.reviewCI[key], [sha]);
  assert.deepEqual(result.state.reviewHolds, {});
  assert.equal(result.holds, undefined);
  assert.deepEqual(result.updates, []);
});

test('GitLab anchors on first observation, retains a hold through a failed read and clears silently after my approval', async () => {
  const { gitlab, routes, calls, lookup } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 9, author: { username: me }, created_at: now }];
  routes['merge_requests/1/versions'] = [{ head_commit_sha: sha, created_at: now }];
  const reviewers = [{ user: { username: 'other' }, state: 'requested_changes' }];
  routes['merge_requests/1/reviewers'] = reviewers;
  const first = await gitlab(null);
  assert.equal(first.state.requests[1].commentHead, sha);
  assert.deepEqual(first.holds, []);
  assert.deepEqual(calls, ['merge_requests', 'issues', 'merge_requests/1/notes', 'merge_requests/1/versions']);
  calls.length = 0;
  const held = await gitlab(first.state);
  assert.deepEqual(calls, ['merge_requests', 'issues', 'merge_requests/1/notes', 'merge_requests/1/reviewers']);
  assert.equal(held.holds.length, 1);
  const errors = [];
  routes['merge_requests/1/notes'].unshift({ id: 10, system: true, author: { username: 'author' }, created_at: now, body: 'marked this merge request as **ready**' });
  const failed = await gitlab(JSON.parse(JSON.stringify(held.state)), {
    get(url) {
      if (url.endsWith('/reviewers')) throw new Error('denied');
      return lookup(url);
    },
    onError: (error, project, key) => errors.push([key, error.message]),
  });
  assert.deepEqual(errors, [['review-hold:1', 'denied']]);
  assert.equal(failed.state.requests[1].reviewHold, 'other');
  assert.deepEqual(failed.holds, []);
  assert.deepEqual(failed.events, []);
  reviewers.push({ user: { username: me }, state: 'approved' });
  const approved = await gitlab(failed.state);
  assert.equal(approved.state.requests[1].reviewHold, undefined);
  assert.deepEqual(approved.events, []);
});

test('a changed GitLab head releases the hold without checking approvals for the previous version', async () => {
  const { gitlab, routes, calls, mr } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: now }];
  routes['merge_requests/1/versions'] = [{ head_commit_sha: sha, created_at: now }];
  routes['merge_requests/1/reviewers'] = [{ user: { username: 'other' }, state: 'requested_changes' }];
  const held = await gitlab();
  mr.sha = 'next';
  calls.length = 0;
  const result = await gitlab(held.state);
  assert.deepEqual(calls, ['merge_requests', 'issues', 'merge_requests/1/notes']);
  assert.deepEqual(result.events.map(event => event.detail), ['new head since your review']);
  assert.deepEqual((await gitlab(result.state)).events, []);
});

test('GitHub emits a fresh digest only when the blocker or held head changes', async () => {
  const { github, routes, pull } = fixture();
  const blocker = review('other', 'CHANGES_REQUESTED');
  routes['pulls/1/reviews'] = [blocker];
  const first = await github();
  const poll = async state => github(JSON.parse(JSON.stringify(state)));
  const repeat = await poll(first.state);
  assert.equal(repeat.holds, undefined);
  blocker.user.login = 'second';
  const changed = await poll(repeat.state);
  const digest = [{ kind: 'review', key: repo + '#1', summary: 'held: waiting on second change request' }];
  assert.deepEqual(changed.holds, digest);
  pull.head.sha = blocker.commit_id = 'next';
  const moved = await poll(changed.state);
  assert.deepEqual(moved.holds, digest);
  assert.equal((await poll(moved.state)).holds, undefined);
});

test('only unresolved threads from a human reviewer after my comment can hold GitLab', async () => {
  const { gitlab, routes, calls } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: '2026-12-14T11:30:00Z' }];
  routes['merge_requests/1/versions'] = [{ head_commit_sha: sha, created_at: '2026-12-14T11:00:00Z' }];
  const thread = (username, created_at) => ({ notes: [{ author: { username }, created_at, resolvable: true, resolved: false }] });
  routes['merge_requests/1/discussions'] = [thread('other', '2026-12-14T11:30:00Z'), thread('observer', now)];
  await gitlab();
  assert.equal(calls.includes('merge_requests/1/discussions'), false);
  routes['merge_requests/1/reviewers'] = [{ user: { username: 'other' }, state: 'reviewed' }];
  assert.deepEqual((await gitlab()).holds, []);
  routes['merge_requests/1/discussions'].push(thread('other', now));
  assert.equal((await gitlab()).holds.length, 1);
});

test('a direct GitHub request passes a hold once, a renewed one passes again, and reminders stay held', async () => {
  const { pull, routes, github } = fixture();
  const options = { quiet: { respectStance: true } };
  routes['pulls/1/reviews'] = [review('other', 'CHANGES_REQUESTED')];
  pull.requested_teams = [{ slug: 'team' }];
  Object.assign(pull, { created_at: now, updated_at: now });
  const held = await github({}, options);
  assert.deepEqual(held.toReview, []);
  assert.equal(held.holds[0].summary, 'held: waiting on other change request');
  pull.requested_reviewers = [{ login: me }];
  const asked = await github(held.state, options);
  assert.equal(asked.toReview.length, 1);
  asked.state.announcedAt[`${repo}#1`] = '2026-12-10T12:00:00Z';
  const reminder = await github(asked.state, options);
  assert.deepEqual(reminder.toReview, []);
  pull.requested_reviewers = [];
  routes['pulls/1/reviews'].push({ ...review(me, 'COMMENTED'), submitted_at: '2026-12-14T10:00:00Z' });
  const commented = await github(reminder.state, options);
  assert.deepEqual(commented.toReview, []);
  pull.requested_reviewers = [{ login: me }];
  routes['issues/1/timeline'] = [{ event: 'review_requested', requested_reviewer: { login: me }, created_at: '2026-12-14T11:30:00Z' }];
  const renewed = await github(commented.state, options);
  assert.equal(renewed.toReview[0]?.reason, 'review requested again');
  assert.deepEqual((await github(renewed.state, options)).toReview, []);
});
