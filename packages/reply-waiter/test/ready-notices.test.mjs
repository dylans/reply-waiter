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
        watchReady: true,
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
      watchReady: true,
      events: { review: true, opened: true, ready: true, pipeline: true },
      ...options,
    });
  return { pull, mr, routes, calls, github, gitlab, lookup };
}

test('GitHub names missing conditions and announces a ready head once', async () => {
  const { lookup, routes, pull } = fixture();
  pull.user.login = me;
  pull.mergeable = false;
  const contexts = { nodes: [{ isRequired: true, status: 'COMPLETED', conclusion: 'FAILURE' }], pageInfo: { hasNextPage: false } };
  const commit = { oid: sha, statusCheckRollup: { contexts } };
  const pr = {
    state: 'OPEN',
    headRefOid: sha,
    commits: { nodes: [{ commit }] },
    reviewDecision: 'REVIEW_REQUIRED',
    reviewRequests: { nodes: [{ requestedReviewer: { slug: 'team' } }] },
    latestOpinionatedReviews: { nodes: [] },
  };
  lookup.graphql = () => ({ data: { repository: { pullRequest: pr } } });
  const run = (state) =>
    check({
      config: { repos: [repo], watchOwnPullRequests: true, watchReady: true, readyReviewer: 'review-bot', ignoreCommenters: [] },
      state,
      me,
      gh: lookup,
      now: () => now,
    });
  const first = await run({});
  assert.match(first.readinessDigest[0].summary, /no conflicts, green checks, team approval, review-bot review with 0 blocking/);
  pull.mergeable = true;
  pr.reviewDecision = 'APPROVED';
  contexts.nodes[0].conclusion = 'SUCCESS';
  routes['pulls/1/reviews'] = [{ user: { login: 'review-bot' }, state: 'COMMENTED', commit_id: sha, body: '0 blocking' }];
  for (const author of [
    { __typename: 'Bot', login: 'bot' },
    { __typename: 'User', login: me },
  ]) {
    pr.latestOpinionatedReviews.nodes = [{ state: 'APPROVED', author }];
    assert.equal((await run({})).updates.length, 0);
  }
  pr.latestOpinionatedReviews.nodes = [{ state: 'APPROVED', author: { __typename: 'User', login: 'other' } }];
  Object.assign(contexts.nodes[0], { conclusion: 'ACTION_REQUIRED', name: 'Build', detailsUrl: 'https://example.org/check' });
  const blocked = await run({});
  assert.deepEqual(blocked.updates, []);
  assert.match(blocked.readinessDigest[0].summary, /waiting for maintainer approval.*Build.*https:\/\/example.org\/check/);
  assert.doesNotMatch(blocked.readinessDigest[0].summary, /green checks/);
  contexts.nodes[0].conclusion = 'SUCCESS';
  const good = await run(first.state);
  assert.match(good.updates[0].text, /ready to queue: #1 Change/);
  assert.deepEqual((await run(good.state)).updates, []);
  pull.head.sha = pr.headRefOid = commit.oid = 'next';
  routes['pulls/1/reviews'][0].commit_id = 'next';
  assert.equal((await run(good.state)).updates.length, 1);
  pull.draft = true;
  assert.deepEqual((await run({})).updates, []);
});
test('GitLab lists unmet merge conditions and emits one notification per ready head', async () => {
  const { mr, gitlab, routes } = fixture();
  mr.author.username = me;
  mr.state = 'opened';
  const approvals = { approved: false };
  routes['merge_requests/1/approvals'] = approvals;
  routes['merge_requests/1/approval_state'] = { rules: [{ name: 'team', approved: false, approvals_required: 1 }] };
  routes['merge_requests/1/discussions'] = [{ notes: [{ resolvable: true, resolved: false }] }];
  const first = await gitlab();
  assert.match(first.readinessDigest[0].summary, /mergeable status, green checks, team approval, resolved discussions/);
  approvals.approved = true;
  mr.head_pipeline = { sha, status: 'success' };
  mr.detailed_merge_status = 'mergeable';
  routes['merge_requests/1/discussions'] = [];
  const ready = await gitlab(first.state);
  assert.match(ready.events[0].detail, /ready to merge: !1 Change/);
  assert.deepEqual((await gitlab(ready.state)).events, []);
  mr.sha = mr.head_pipeline.sha = 'next';
  assert.equal((await gitlab(ready.state)).events.length, 1);
  mr.draft = true;
  assert.deepEqual((await gitlab()).events, []);
});

test('GitHub paginates required checks and binds the latest reviewer summary to the current head', async () => {
  const { lookup, routes, pull } = fixture();
  pull.user.login = me;
  pull.mergeable = true;
  const contexts = {
    nodes: Array.from({ length: 100 }, () => ({ isRequired: false, state: 'SUCCESS' })),
    pageInfo: { hasNextPage: true, endCursor: 'second' },
  };
  const commit = { oid: sha, statusCheckRollup: { contexts } };
  const pr = {
    state: 'OPEN',
    headRefOid: sha,
    commits: { nodes: [{ commit }] },
    reviewDecision: 'APPROVED',
    reviewRequests: { nodes: [] },
    latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', author: { __typename: 'User', login: 'human' } }] },
  };
  const last = {
    nodes: [
      { isRequired: true, status: 'COMPLETED', conclusion: 'NEUTRAL' },
      { isRequired: true, status: 'COMPLETED', conclusion: 'SKIPPED' },
    ],
    pageInfo: { hasNextPage: false },
  };
  let pages = 0;
  lookup.graphql = (_, variables) => {
    pages++;
    const copy = structuredClone(pr);
    const rollup = copy.commits.nodes[0].commit.statusCheckRollup;
    if (variables.after === 'second') rollup.contexts.pageInfo.endCursor = 'third';
    if (variables.after === 'third') rollup.contexts = last;
    return { data: { repository: { pullRequest: copy } } };
  };
  const run = (options = {}) =>
    check({
      config: {
        repos: [repo],
        watchOwnPullRequests: true,
        watchReady: true,
        readyReviewer: 'review-bot',
        ignoreCommenters: [],
        ...options,
      },
      state: {},
      me,
      gh: lookup,
      now: () => now,
    });
  const comment = { id: 81, user: { login: 'review-bot' }, created_at: now, body: '🔴 **0 blocking** · 2 suggestions · 1 question' };
  const companion = {
    user: comment.user,
    commit_id: sha,
    state: 'COMMENTED',
    body: 'summary at https://github.com/example/app/pull/1#issuecomment-81',
  };
  routes['issues/1/comments'] = [comment];
  routes['pulls/1/reviews'] = [companion];
  assert.equal((await run()).updates.length, 1);
  assert.equal(pages, 3);
  const strict = { readyReviewerMax: { blocking: 0, suggestions: 0, questions: 0 } };
  assert.match((await run(strict)).readinessDigest[0].summary, /review-bot/);
  assert.equal((await run({ readyReviewerMax: { suggestions: 2, questions: 1 } })).updates.length, 1);
  companion.commit_id = 'old';
  assert.match((await run()).readinessDigest[0].summary, /review-bot/);
  assert.equal((await run({ readyReviewer: undefined })).updates.length, 1);
  const checkRun = { name: 'Reviewer', status: 'completed', conclusion: 'success', head_sha: 'old' };
  routes['commits/' + sha + '/check-runs'] = [checkRun];
  const fallback = { readyReviewerCheck: 'Reviewer' };
  assert.match((await run(fallback)).readinessDigest[0].summary, /review-bot/);
  checkRun.head_sha = sha;
  assert.equal((await run(fallback)).updates.length, 1);
  assert.match((await run({ ...fallback, ...strict })).readinessDigest[0].summary, /review-bot/);
  const counts = { ...fallback, ...strict };
  checkRun.started_at = '2026-12-14T11:59:00Z';
  checkRun.completed_at = '2026-12-14T12:01:00Z';
  comment.body = '🔴 **0 blocking** · 0 suggestions · 0 questions';
  assert.match((await run(counts)).readinessDigest[0].summary, /review-bot/);
  routes['pulls/1/reviews'] = [];
  assert.equal((await run(counts)).updates.length, 1);
  for (const seconds of [58, 70, 300]) {
    comment.created_at = new Date(Date.parse(checkRun.completed_at) + seconds * 1000).toISOString();
    assert.equal((await run(counts)).updates.length, 1);
    assert.match((await run({ ...counts, readyReviewerGraceSeconds: 0 })).readinessDigest[0].summary, /review-bot/);
  }
  pr.headRefOid = 'newer';
  assert.match((await run(counts)).readinessDigest[0].summary, /current open head/);
  pr.headRefOid = sha;
  for (const posted of ['2026-12-14T11:58:59Z', '2026-12-14T12:06:01Z']) {
    comment.created_at = posted;
    assert.match((await run(counts)).readinessDigest[0].summary, /review-bot/);
  }
  comment.created_at = now;
  comment.user = { login: 'someone-else' };
  assert.match((await run(counts)).readinessDigest[0].summary, /review-bot/);
  assert.match((await run({ ...fallback, readyReviewerMax: { blocking: 0 } })).readinessDigest[0].summary, /review-bot/);
  comment.user = companion.user;
  checkRun.conclusion = 'failure';
  assert.match((await run(counts)).readinessDigest[0].summary, /review-bot/);
  checkRun.conclusion = 'success';
  comment.body = '0 blocking · 0 suggestions';
  assert.match((await run(counts)).readinessDigest[0].summary, /review-bot/);
  routes['pulls/1/reviews'] = [companion];
  companion.commit_id = sha;
  comment.id = 82;
  assert.match((await run(fallback)).readinessDigest[0].summary, /review-bot/);
  comment.id = 81;
  for (const body of ['we want 0 blocking', '🔴 0 blocking\n12 blocking', '10 blocking']) {
    comment.body = body;
    assert.match((await run()).readinessDigest[0].summary, /review-bot/);
  }
  comment.body = '0 blocking';
  pr.headRefOid = 'moved';
  assert.match((await run()).readinessDigest[0].summary, /current open head/);
  pr.headRefOid = sha;
  last.nodes[0].conclusion = 'FAILURE';
  assert.match((await run()).readinessDigest[0].summary, /green checks/);
  last.nodes = [];
  assert.match((await run()).readinessDigest[0].summary, /green checks/);
  pull.mergeable = null;
  pull.mergeable_state = 'blocked';
  assert.match((await run()).readinessDigest[0].summary, /mergeability pending, green checks, merge requirements/);
});

test('GitLab free tier reports remaining approvals and ignores nonblocking discussions', async () => {
  const { mr, gitlab, routes, lookup } = fixture();
  Object.assign(mr, {
    author: { username: me },
    state: 'opened',
    head_pipeline: { sha, status: 'success' },
    detailed_merge_status: 'mergeable',
  });
  routes['merge_requests/1/approvals'] = { approved: false, approvals_left: 2 };
  routes['merge_requests/1/discussions'] = [{ notes: [{ resolvable: true, resolved: false, blocking: false }] }];
  const get = (url) => {
    if (url.endsWith('/approval_state')) throw Object.assign(new Error('unavailable'), { status: 404 });
    if (url.includes('/merge_requests?')) assert.match(url, /updated_after/);
    return lookup(url);
  };
  const result = await gitlab(undefined, { get });
  assert.equal(result.readinessDigest[0].summary, 'needs: 2 approvals');
  routes['merge_requests/1/approvals'].approved = true;
  const ready = await gitlab(result.state, { get: (url) => (url.includes('/merge_requests?') ? [] : get(url)) });
  assert.equal(ready.events[0].kind, 'mergeReady');
});

test('GitHub suppresses readiness while queued and announces the unqueued head at most once', async () => {
  const { lookup, pull } = fixture();
  pull.user.login = me;
  pull.mergeable = true;
  const contexts = { nodes: [{ isRequired: true, state: 'SUCCESS' }], pageInfo: { hasNextPage: false } };
  const pr = {
    state: 'OPEN', isInMergeQueue: true, headRefOid: sha, reviewDecision: 'APPROVED',
    latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', author: { __typename: 'User', login: 'other' } }] },
    commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { contexts } } }] },
  };
  const queries = [];
  lookup.graphql = query => {
    queries.push(query);
    return { data: { repository: { pullRequest: pr } } };
  };
  const poll = state => check({
    config: { repos: [repo], watchOwnPullRequests: true, watchReady: true, ignoreCommenters: [] },
    state, me, gh: lookup, now: () => now,
  });
  const queued = await poll({});
  assert.deepEqual(queued.updates, []);
  assert.equal(queued.readinessDigest, undefined);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /\bisInMergeQueue\b/);
  pull.mergeable_state = 'blocked';
  contexts.pageInfo.hasNextPage = true;
  const blocked = await poll(queued.state);
  assert.equal(blocked.readinessDigest, undefined);
  contexts.pageInfo.hasNextPage = false;
  pr.isInMergeQueue = false;
  pull.mergeable_state = 'clean';
  const ready = await poll(JSON.parse(JSON.stringify(blocked.state)));
  assert.match(ready.updates[0].text, /ready to queue: #1 Change/);
  assert.deepEqual((await poll(ready.state)).updates, []);
  assert.equal(queries.length, 3);
});

function queuedPull() {
  const { lookup, pull, routes } = fixture();
  Object.assign(pull, { user: { login: me }, mergeable: true, mergeable_state: 'clean' });
  const queries = [];
  const poll = (state, seconds, queued = true) => {
    lookup.graphql = query => {
      if (!query.includes('isInMergeQueue')) return {};
      const oid = pull.head.sha;
      queries.push(oid);
      const contexts = { nodes: [{ isRequired: true, state: 'SUCCESS' }], pageInfo: { hasNextPage: false } };
      const pullRequest = {
        state: 'OPEN', isInMergeQueue: queued, headRefOid: oid, reviewDecision: 'APPROVED',
        latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', author: { __typename: 'User', login: 'other' } }] },
        commits: { nodes: [{ commit: { oid, statusCheckRollup: { contexts } } }] },
      };
      return { data: { repository: { pullRequest } } };
    };
    return check({
      config: { repos: [repo], watchOwnPullRequests: true, watchReady: true, ignoreCommenters: [] },
      state, me, gh: lookup, now: () => new Date(Date.parse(now) + seconds * 1000).toISOString(),
    });
  };
  return { poll, queries, pull, routes };
}

test('GitHub remembers a queued head across restarts for ten minutes without extending the window', async () => {
  const { poll, queries } = queuedPull();
  const first = await poll({}, 0);
  const restart = await poll(JSON.parse(JSON.stringify(first.state)), 300);
  const waiting = await poll(restart.state, 599);
  assert.deepEqual(queries, [sha]);
  assert.deepEqual(waiting.updates, []);
  assert.equal(waiting.readinessDigest, undefined);
  const ready = await poll(waiting.state, 600, false);
  assert.match(ready.updates[0].text, /ready to queue: #1 Change/);
  assert.deepEqual((await poll(ready.state, 1200, false)).updates, []);
  assert.deepEqual(queries, [sha, sha]);
});

test('GitHub rechecks a queued pull immediately on a new head or a queue removal', async () => {
  const { pull, poll, routes, queries } = queuedPull();
  const first = await poll({}, 0);
  pull.head.sha = 'new-head';
  const moved = await poll(first.state, 15);
  assert.deepEqual(queries, [sha, 'new-head']);
  routes['issues/1/timeline'] = [{ event: 'removed_from_merge_queue', created_at: '2026-12-14T12:00:20Z' }];
  const removed = await poll(moved.state, 30, false);
  assert.deepEqual(queries, [sha, 'new-head', 'new-head']);
  assert.match(removed.updates[0].text, /ready to queue: #1 Change/);
});

test('GitHub rechecks a queued pull if the list and detail heads disagree', async () => {
  for (const changed of ['list', 'detail']) {
    const { pull, poll, queries, routes } = queuedPull();
    const first = await poll({}, 0);
    const detail = { ...pull, head: { ...pull.head } };
    routes['pulls/1'] = [detail];
    const updated = changed === 'list' ? pull : detail;
    updated.head.sha = 'changed';
    const moved = await poll(first.state, 5, false);
    assert.deepEqual(queries, [sha, pull.head.sha]);
    assert.deepEqual(moved.updates, []);
    assert.equal(moved.readinessDigest[0].summary, 'needs: current open head');
  }
});

test('GitHub retries unavailable readiness data and preserves the announcement across restarts', async () => {
  const { pull, calls, lookup } = fixture();
  Object.assign(pull, { user: { login: me }, mergeable: true });
  const errors = [];
  const reporter = { reportOnce: (key, error, options) => errors.push([key, error.message, options]) };
  const poll = (state, enabled = true) => check({
    config: { repos: [repo], watchOwnPullRequests: true, watchReady: enabled, ignoreCommenters: [] },
    state: JSON.parse(JSON.stringify(state)), me, gh: lookup, now: () => now, reporter,
  });
  const reads = ['pulls', 'pulls/1/reviews', 'issues/1/comments', 'pulls/1/comments', 'issues/1/timeline',
    'pulls/1', 'commits/' + sha + '/check-runs', 'commits/' + sha + '/status'];
  let denied = true;
  lookup.graphql = () => {
    calls.push('approvals');
    if (denied) throw new Error('denied');
    const contexts = { nodes: [{ isRequired: true, state: 'SUCCESS' }], pageInfo: { hasNextPage: false } };
    const pullRequest = {
      state: 'OPEN', headRefOid: sha, reviewDecision: 'APPROVED',
      latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', author: { __typename: 'User', login: 'other' } }] },
      commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { contexts } } }] },
    };
    return { data: { repository: { pullRequest } } };
  };
  const off = await poll({}, false);
  assert.equal(off.state.readiness, undefined);
  assert.deepEqual(calls.splice(0), reads);
  const failure = await poll(off.state);
  const key = repo + '#1';
  assert.deepEqual(errors, [['ready:' + key + '@' + sha, 'denied', { service: 'github' }]]);
  assert.deepEqual(failure.readinessDigest, [{ kind: 'readiness', key, summary: 'needs: readiness data' }]);
  assert.deepEqual(failure.updates, []);
  assert.deepEqual(calls.splice(0), [...reads, 'approvals']);
  denied = false;
  const retry = await poll(failure.state);
  assert.deepEqual(calls.splice(0), [...reads, 'approvals']);
  assert.equal(retry.updates[0].text, 'ready to queue: #1 Change. Notification only. Do not queue or merge.');
  const repeated = await poll(retry.state);
  assert.deepEqual(repeated.updates, []);
  assert.deepEqual(repeated.state.readiness[key], { sha, summary: null, announced: [sha] });
  assert.deepEqual(calls, reads);
});

test('GitLab retries failed readiness reads on tracked requests, then stops after delivery', async () => {
  const { mr, routes, lookup, calls, gitlab } = fixture();
  Object.assign(mr, {
    author: { username: me }, state: 'opened', head_pipeline: { sha, status: 'success' },
    detailed_merge_status: 'mergeable', blocking_discussions_resolved: true,
  });
  const errors = [];
  const poll = (state, tracked = false) => gitlab(structuredClone(state), {
    get(url) {
      const response = lookup(url);
      if (tracked && url.includes('/merge_requests?')) return [];
      if (url.endsWith('/approvals') && !routes['merge_requests/1/approvals']) throw new Error('denied');
      return response;
    },
    onError: (error, project, key) => errors.push([key, error.message]),
  });
  const list = ['merge_requests', 'issues'];
  const item = 'merge_requests/1';
  const baseline = [item + '/notes', item + '/pipelines'];
  const readiness = [...baseline, item, item + '/approvals'];
  const failed = await poll();
  assert.deepEqual(calls.splice(0), [...list, ...readiness]);
  assert.deepEqual(errors, [['ready:1@' + sha, 'denied']]);
  assert.deepEqual(failed.readinessDigest, [{ kind: 'readiness', key: 'gitlab.com/example/app!1', summary: 'needs: readiness data' }]);
  assert.deepEqual(failed.events, []);
  const repeat = await poll(failed.state, true);
  assert.deepEqual(repeat.readinessDigest, []);
  assert.deepEqual(calls.splice(0), [...list, item, ...readiness]);
  routes[item + '/approvals'] = { approved: true };
  const ready = await poll(repeat.state, true);
  assert.deepEqual(calls.splice(0), [...list, item, ...readiness]);
  assert.equal(ready.events[0].detail, 'ready to merge: !1 Change. Notification only. Do not merge.');
  const announced = await poll(ready.state);
  assert.deepEqual(announced.state.requests[1].readiness, { sha, summary: null, announced: [sha] });
  assert.deepEqual(calls.splice(0), [...list, ...baseline]);
  const quiet = await poll(announced.state, true);
  assert.deepEqual(quiet.events, []);
  assert.deepEqual(calls, list);
});

test('GitHub distinguishes a human approval from the latest automated review', async () => {
  const { lookup, github, pull, routes } = fixture();
  Object.assign(pull, { user: { login: me }, mergeable: true });
  const reviewer = 'review-bot';
  const author = { __typename: 'User', login: reviewer };
  const contexts = { nodes: [{ isRequired: true, state: 'SUCCESS' }], pageInfo: { hasNextPage: false } };
  const pullRequest = {
    state: 'OPEN', headRefOid: sha, reviewDecision: 'APPROVED', reviewRequests: { nodes: [] },
    latestOpinionatedReviews: { nodes: [{ state: 'APPROVED', author }] },
    commits: { nodes: [{ commit: { oid: sha, statusCheckRollup: { contexts } } }] },
  };
  lookup.graphql = () => ({ data: { repository: { pullRequest } } });
  const review = { state: 'COMMENTED', user: { login: reviewer }, commit_id: sha };
  routes['pulls/1/reviews'] = [
    { ...review, body: '1 blocking', submitted_at: '2026-12-14T11:59:00Z' },
    { ...review, body: '0 blocking', submitted_at: now },
  ];
  const needsHuman = await github({}, { readyReviewer: reviewer });
  assert.equal(needsHuman.readinessDigest[0].summary, 'needs: human approval');
  author.login = 'teammate';
  const ready = await github(needsHuman.state, { readyReviewer: reviewer });
  assert.equal(ready.updates.length, 1);
  const closed = await check({
    config: { repos: [repo], watchOwnPullRequests: true, watchReady: true },
    state: ready.state, me, now: () => now,
    gh: url => url.endsWith('/pulls/1') ? [{ state: 'closed' }] : [],
  });
  assert.deepEqual(closed.state.readiness, {});
});

test('GitLab tracks readiness only for the author and deduplicates across returning heads', async () => {
  const { mr, gitlab, routes, calls } = fixture();
  const requests = await gitlab();
  assert.equal(requests.state.requests[1].readiness, undefined);
  assert.ok(!calls.includes('merge_requests/1/approvals'));
  Object.assign(mr, {
    author: { username: me }, state: 'opened', detailed_merge_status: 'mergeable',
    head_pipeline: { sha: 'previous', status: 'success' }, blocking_discussions_resolved: false,
  });
  routes['merge_requests/1/approvals'] = { approved: true };
  const first = await gitlab();
  assert.equal(first.readinessDigest[0].summary, 'needs: green checks, resolved discussions');
  mr.sha = 'next';
  const second = await gitlab(first.state);
  assert.deepEqual(second.readinessDigest, first.readinessDigest);
  assert.ok(!calls.includes('merge_requests/1/discussions'));
  mr.blocking_discussions_resolved = true;
  mr.head_pipeline.sha = mr.sha;
  const next = await gitlab(second.state);
  mr.head_pipeline.sha = mr.sha = sha;
  const original = await gitlab(next.state);
  assert.equal(next.events[0].kind, 'mergeReady');
  assert.equal(original.events[0].kind, 'mergeReady');
  mr.head_pipeline.sha = mr.sha = 'next';
  assert.deepEqual((await gitlab(original.state)).events, []);
});

test('GitLab stops at the first blocking discussion even when it appears on page two', async () => {
  const { mr, routes, lookup, gitlab } = fixture();
  Object.assign(mr, {
    author: { username: me }, state: 'opened', head_pipeline: { sha, status: 'success' }, detailed_merge_status: 'mergeable',
  });
  routes['merge_requests/1/approvals'] = { approved: true };
  const pages = [];
  const result = await gitlab(undefined, {
    get(url) {
      if (!url.includes('/discussions?')) return lookup(url);
      const page = new URL(url).searchParams.get('page');
      pages.push(page);
      if (page === '1') return Array.from({ length: 100 }, () => ({ notes: [{ resolvable: true, resolved: true }] }));
      return [{ notes: [{ resolvable: true, resolved: false }] }];
    },
  });
  assert.deepEqual(pages, ['1', '2']);
  assert.equal(result.readinessDigest[0].summary, 'needs: resolved discussions');
  assert.deepEqual(result.events, []);
});

test('GitHub reports missing approval access without announcing an empty check list as ready', async () => {
  const { pull, lookup } = fixture();
  pull.user.login = me;
  const errors = [];
  const result = await check({
    config: { repos: [repo], watchOwnPullRequests: true, watchReady: true, ignoreCommenters: [] },
    state: {}, me, gh: lookup, now: () => now,
    reporter: { reportOnce: key => errors.push(key) },
  });
  assert.deepEqual(errors, ['ready:' + repo + '#1@' + sha]);
  assert.equal(result.readinessDigest[0].summary, 'needs: readiness data');
  assert.deepEqual(result.updates, []);
});
