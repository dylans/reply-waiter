import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { amadanActivity, amadanInbox } from '../amadan-source.mjs';
import { routingStore, touchSession } from '../github-routing.mjs';
import { check, deliver, wakeMessage } from '../github-watcher.mjs';
import { projectEvents } from '../gitlab-watcher.mjs';
import { digestLines } from '../presets.mjs';

const repo = 'example/app';
const me = 'reader';
const now = '2026-12-14T12:00:00Z';
const restart = state => JSON.parse(JSON.stringify(state));
const features = { watchReviewCI: true, flagCancelledRuns: true };

function isolatedState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-parity-'));
  const previous = process.env.REPLY_WAITER_STATE_DIR;
  process.env.REPLY_WAITER_STATE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.REPLY_WAITER_STATE_DIR;
    else process.env.REPLY_WAITER_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

const pullsUrl = `repos/${repo}/pulls?state=open&per_page=100`;

function github(count, { claimed = true, pending = false, moved = false, denied = false, approval = false } = {}) {
  const calls = [];
  const errors = [];
  const pulls = Array.from({ length: count }, (_, index) => ({
    number: index + 1, title: 'Change', user: { login: 'author' }, head: { sha: String(index + 1).padStart(8, '0') },
  }));
  const gh = url => {
    calls.push(url);
    if (url === pullsUrl) return pulls;
    if (url.includes('/reviews?')) return [];
    if (url.includes('/reactions?')) return claimed ? [{ user: { login: me }, content: 'eyes', created_at: now }] : [];
    if (url.includes('/check-runs?')) {
      if (denied) throw new Error('forbidden');
      if (approval) return [{ name: 'build', status: 'completed', conclusion: 'action_required', details_url: 'https://example.org/job' }];
      return [{ name: 'build', status: pending ? 'in_progress' : 'completed', conclusion: pending ? null : 'success' }];
    }
    if (url.includes('/status?')) return [{ statuses: [] }];
    if (/\/pulls\/\d+$/.test(url)) return [moved ? { head: { sha: 'changed' } } : pulls[Number(url.split('/').at(-1)) - 1]];
    assert.fail(url);
  };
  const poll = (state = {}, options = features) => check({
    config: { repos: [repo], ignoreAuthors: [], watchReviewQueue: false, ...options },
    me, state: restart(state), now: () => now, gh,
    reporter: { reportOnce: (key, error) => errors.push([key, error.message]) },
  });
  return { calls, errors, poll };
}

function readsFor(number, sha) {
  const base = `repos/${repo}`;
  return [
    `${base}/pulls/${number}/reviews?per_page=100`,
    `${base}/issues/${number}/reactions?content=eyes&per_page=100`,
    `${base}/commits/${sha}/check-runs?filter=latest&per_page=100`,
    `${base}/commits/${sha}/status?per_page=100`,
    `${base}/pulls/${number}`,
  ];
}

test('GitHub traces empty, disabled, cold and warm polls without stale wakes', async t => {
  isolatedState(t);
  const empty = github(0);
  await empty.poll();
  assert.deepEqual(empty.calls, [pullsUrl]);
  const disabled = github(30);
  await disabled.poll({}, {});
  assert.deepEqual(disabled.calls, [pullsUrl]);
  const cold = github(30);
  const result = await cold.poll();
  assert.deepEqual(result.updates, []);
  assert.deepEqual(result.attention, []);
  const expected = [pullsUrl];
  for (let number = 1; number <= 30; number++) {
    const sha = String(number).padStart(8, '0');
    expected.push(...readsFor(number, sha));
    assert.deepEqual(result.state.reviewCI[`${repo}#${number}`], [sha]);
  }
  assert.equal(cold.calls.length, 151);
  assert.deepEqual(cold.calls, expected);
  assert.deepEqual(cold.errors, []);
  const unclaimed = github(30, { claimed: false });
  const first = await unclaimed.poll();
  const warm = github(30, { claimed: false });
  await warm.poll(first.state);
  assert.equal(warm.calls.length, 61);
  assert.deepEqual(warm.calls, expected.filter(url => url === pullsUrl || url.includes('/reviews?') || url.includes('/reactions?')));
});

test('GitHub preserves pending heads through read errors and routes ordered completions once after restart', async t => {
  const dir = isolatedState(t);
  const pending = await github(2, { pending: true }).poll();
  assert.deepEqual(pending.state.waitingCI, { 'example/app#1': '00000001', 'example/app#2': '00000002' });
  const denied = github(2, { denied: true });
  const failed = await denied.poll(pending.state, { watchReviewCI: true });
  assert.deepEqual(denied.errors, [
    ['review-ci:example/app#1@00000001', 'forbidden'],
    ['review-ci:example/app#2@00000002', 'forbidden'],
  ]);
  assert.deepEqual(failed.state.waitingCI, pending.state.waitingCI);
  assert.deepEqual((await github(2, { moved: true }).poll(failed.state)).updates, []);
  const finished = await github(2).poll(failed.state);
  const store = routingStore(dir);
  store.saveSessions(touchSession({}, 'reviewer', { at: now, repo }));
  const claims = Object.fromEntries([1, 2].map(number => [`${repo}#${number}`, { session: 'reviewer', at: now }]));
  store.saveClaims(claims);
  const local = deliver({ result: finished, store, session: 'starter', scope: true, now });
  assert.deepEqual(local.updates, []);
  const resumed = routingStore(dir);
  assert.deepEqual(resumed.claims(), claims);
  assert.equal(wakeMessage(resumed.takePending('reviewer')), [
    'GitHub: pull request updates:',
    '- #1 Change (https://github.com/example/app/pull/1/changes): checks finished on #1 at 00000001: green',
    '- #2 Change (https://github.com/example/app/pull/2/changes): checks finished on #2 at 00000002: green',
    'Fix what needs attention, answer the feedback on your pull requests, review the new ones and update the state of anything that closed, as your instructions say.',
  ].join('\n'));
  assert.equal(resumed.takePending('reviewer'), null);
  assert.deepEqual((await github(2).poll(finished.state)).updates, []);
  assert.deepEqual(digestLines(dir, { now }), []);
});

const project = { host: 'gitlab.com', project: repo };
const base = 'https://gitlab.com/api/v4/projects/example%2Fapp';
const requestUrl = base + '/merge_requests/1';
const lists = [
  base + '/merge_requests?state=opened&per_page=100&order_by=updated_at&sort=desc&updated_after=2026-12-14T11%3A58%3A00.000Z',
  base + '/issues?state=opened&per_page=100&order_by=created_at&sort=desc&created_after=2026-12-14T11%3A58%3A00.000Z',
];
const notes = requestUrl + '/notes?sort=desc&order_by=created_at&per_page=100';
const pipelines = requestUrl + '/pipelines?per_page=100&page=1';
const jobs = base + '/pipelines/1/jobs?per_page=100&page=1';

async function gitlab({ empty = false, moved = false, status = 'success', state = { since: now } } = {}) {
  const calls = [];
  const request = { iid: 1, sha: 'abcdef123456', author: { username: 'author' }, reviewers: [{ username: me }], title: 'Change', created_at: now };
  const responses = new Map([
    [lists[0], empty ? [] : [request]],
    [lists[1], []],
    [notes, [{ id: 1, author: { username: me } }]],
    [pipelines, [{ id: 1, sha: request.sha, status }]],
    [jobs, []],
  ]);
  const get = url => {
    calls.push(url);
    if (url === requestUrl) return moved && calls.filter(call => call === url).length === 2 ? { sha: 'changed' } : request;
    assert.ok(responses.has(url), url);
    return responses.get(url);
  };
  const result = await projectEvents({
    project, get, me, now, state: restart(state), events: { review: true, pipeline: true }, ...features,
    onError: error => { throw error; },
  });
  return { calls, ...result };
}

test('GitLab preserves the overlap cursor and verifies the head again before delivery', async t => {
  isolatedState(t);
  assert.deepEqual((await gitlab({ empty: true })).calls, lists);
  const complete = await gitlab();
  assert.deepEqual(complete.calls, [...lists, notes, pipelines, requestUrl, requestUrl, jobs]);
  assert.equal(complete.calls.length, 7);
  assert.deepEqual(complete.events, []);
  assert.equal(complete.state.since, now);
  assert.deepEqual(complete.state.requests[1].notes, [1]);
  assert.deepEqual(complete.state.requests[1].reviewCI, ['abcdef123456']);
  const pending = await gitlab({ status: 'running' });
  const changed = await gitlab({ state: pending.state, moved: true });
  assert.deepEqual(changed.events, []);
  const finished = await gitlab({ state: pending.state });
  assert.deepEqual(finished.events, [{
    kind: 'review', project: 'gitlab.com/example/app', ref: '!1', title: 'Change', url: null,
    detail: 'checks finished on !1 at abcdef12: green',
  }]);
  assert.deepEqual((await gitlab({ state: finished.state })).events, []);
});

test('Amadan inbox keeps its two read-only commands and assignment marker across restart', async () => {
  const thread = amadanInbox(repo, '/checkout', 'https://example.org');
  const items = [];
  const poll = async previous => {
    const calls = [];
    const result = await amadanActivity(thread, async args => {
      calls.push(args);
      return { code: 0, stdout: args[0] === 'auth' ? me : JSON.stringify(items) };
    }, { previous, dependencies: false, amadanInboxUnassigned: false });
    assert.deepEqual(calls, [['auth', 'whoami'], ['discuss', 'list', repo, '-state', 'all', '-json']]);
    return result;
  };
  const first = await poll();
  assert.deepEqual(first.events, []);
  items.push({ id: 1, state: 'open', claimed_by: me, assigned_by: 'other' });
  const assigned = await poll(restart(first.snapshot));
  assert.equal(assigned.events.length, 1);
  const [event] = assigned.events;
  assert.equal(event.text, 'assigned to you: https://example.org/example/app/-/discussion/1');
  assert.ok(event.claim);
  assert.equal(event.claim, event.id);
  const repeated = await poll(restart(assigned.snapshot));
  assert.deepEqual(repeated.events, []);
  assert.deepEqual(repeated.snapshot, assigned.snapshot);
});

test('GitHub readiness follows the GraphQL cursor and records a missing approval only once', async t => {
  const dir = isolatedState(t);
  const pull = { number: 1, title: 'Change', user: { login: me }, head: { sha: '12345678' }, mergeable: true };
  const calls = [];
  const pages = [];
  const gh = url => {
    calls.push(url);
    return url === pullsUrl || url === 'repos/example/app/pulls/1' ? [pull] : [];
  };
  gh.graphql = (query, variables) => {
    pages.push({ ...variables });
    const first = !variables.after;
    const contexts = {
      nodes: first ? [] : [{ isRequired: true, status: 'COMPLETED', conclusion: 'SUCCESS' }],
      pageInfo: { hasNextPage: first, endCursor: first ? 'page-two' : null },
    };
    const pullRequest = {
      state: 'OPEN', headRefOid: pull.head.sha, reviewDecision: 'REVIEW_REQUIRED',
      latestOpinionatedReviews: { nodes: [] }, reviewRequests: { nodes: [{ requestedReviewer: { slug: 'team' } }] },
      commits: { nodes: [{ commit: { oid: pull.head.sha, statusCheckRollup: { contexts } } }] },
    };
    return { data: { repository: { pullRequest } } };
  };
  const poll = state => check({
    config: { repos: [repo], ignoreCommenters: [], watchOwnPullRequests: true, watchReady: true },
    me, state, gh, now: () => now,
  });
  const result = await poll({});
  const variables = { owner: 'example', name: 'app', number: 1 };
  assert.deepEqual(pages, [variables, { ...variables, after: 'page-two' }]);
  assert.equal(calls.length, 8);
  assert.deepEqual(result.updates, []);
  deliver({ result, store: routingStore(dir), session: 'starter', scope: true, now });
  assert.deepEqual(digestLines(dir, { now }), ['2026-12-14 readiness: example/app#1 (needs: team approval)']);
  const repeated = await poll(restart(result.state));
  assert.equal(repeated.readinessDigest, undefined);
});

test('a reviewed GitHub failure rechecks the head once and stops reading after delivery', async t => {
  isolatedState(t);
  const sha = '123456789';
  const pull = { number: 1, head: { sha }, user: { login: 'author' } };
  const [reviews, , runs, statuses, detail] = readsFor(1, sha);
  const responses = new Map([
    [pullsUrl, [pull]],
    [reviews, [{ user: { login: me }, commit_id: sha, state: 'PENDING' }]],
    [runs, [{ name: 'build', status: 'completed', conclusion: 'failure' }]],
    [statuses, [{ statuses: [{ context: 'external', state: 'failure' }] }]],
    [detail, [pull]],
  ]);
  const calls = [];
  const poll = state => check({
    me, state: restart(state), now: () => now,
    config: { repos: [repo], ignoreAuthors: [], watchReviewCI: true },
    gh(url) {
      calls.push(url);
      assert.ok(responses.has(url), url);
      return responses.get(url);
    },
  });
  const result = await poll({ waitingCI: { 'example/app#1': sha } });
  assert.deepEqual(result.updates, [{ repo, pull, kind: 'review', text: 'checks finished on #1 at 12345678: red: build, external' }]);
  assert.deepEqual(result.state.reviewCI, { 'example/app#1': [sha] });
  assert.deepEqual(result.state.waitingCI, {});
  assert.deepEqual((await poll(result.state)).updates, []);
  assert.deepEqual(calls, [pullsUrl, reviews, runs, statuses, detail, pullsUrl]);
});

test('GitLab shares failed pipeline jobs with cancellations and preserves the review cursor after restart', async t => {
  isolatedState(t);
  const pending = await gitlab({ status: 'running' });
  const result = await gitlab({ state: pending.state, status: 'failed' });
  assert.deepEqual(result.calls, [...lists, notes, pipelines, requestUrl, jobs, requestUrl]);
  assert.deepEqual(result.events.map(event => event.detail), ['checks finished on !1 at abcdef12: red: pipeline 1']);
  assert.equal(result.state.requests[1].waitingCI, false);
  assert.equal(result.state.requests[1].pendingHead, undefined);
  const repeat = await gitlab({ state: result.state, status: 'failed' });
  assert.deepEqual(repeat.calls, [...lists, notes, pipelines, jobs]);
  assert.deepEqual(repeat.events, []);
});

test('a GitHub head that moves during the final check clears its pending marker', async t => {
  isolatedState(t);
  const pending = await github(1, { pending: true }).poll();
  const moved = github(1, { moved: true });
  const result = await moved.poll(pending.state);
  assert.deepEqual(result.state.waitingCI, {});
  assert.deepEqual(result.state.reviewCI, {});
  assert.deepEqual(result.updates, []);
  assert.deepEqual(moved.calls, [pullsUrl, ...readsFor(1, '00000001').filter(url => !url.includes('/reactions?'))]);
});

test('an approval wait shares the check read and skips the status and duplicate wake on restart', async t => {
  isolatedState(t);
  const first = github(1, { approval: true });
  const waiting = await first.poll();
  const [reviews, reactions, runs, status, head] = readsFor(1, '00000001');
  assert.deepEqual(first.calls, [pullsUrl, reviews, reactions, runs, head]);
  assert.match(waiting.updates[0].text, /waiting for maintainer approval/);
  assert.deepEqual(waiting.attention, []);
  const next = github(1, { approval: true });
  const repeat = await next.poll(waiting.state);
  assert.deepEqual(next.calls, [pullsUrl, reviews, runs]);
  assert.deepEqual(repeat.updates, []);
  assert.deepEqual(repeat.attention, []);
  const finished = github(1);
  const result = await finished.poll(repeat.state);
  assert.deepEqual(finished.calls, [pullsUrl, reviews, runs, status, head]);
  assert.match(result.updates[0].text, /checks finished.*green/);
});
