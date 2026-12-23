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
const pendingPull = { waitingCI: { [repo + '#1']: sha } };
const pendingMerge = { since: now, requests: { 1: { waitingCI: true, pendingHead: sha } } };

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
  const pending = await github();
  assert.deepEqual(pending.updates, []);
  status.state = 'failure';
  const first = await github(pending.state);
  assert.equal(first.updates[0].text, 'checks finished on #1 at abcdef12: red: Test, external');
  assert.deepEqual((await github(first.state)).updates, []);
});
test('GitHub checks require a claim or active review and the head must still match', async () => {
  const { github, routes } = fixture();
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  assert.deepEqual((await github(pendingPull)).updates, []);
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  assert.match((await github(pendingPull)).updates[0].text, /green/);
  routes['pulls/1'] = [{ head: { sha: 'next' } }];
  assert.deepEqual((await github(pendingPull)).updates, []);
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
  const pending = await gitlab();
  assert.deepEqual(
    pending.events.filter((e) => e.kind === 'review'),
    [],
  );
  pipeline.status = 'failed';
  const first = await gitlab(pending.state);
  assert.equal(first.events.find((e) => e.kind === 'review').detail, 'checks finished on !1 at abcdef12: red: unit, lint');
  assert.deepEqual((await gitlab(first.state)).events, []);
});
test('GitLab claim qualifies while unclaimed or moved heads stay quiet', async () => {
  const { gitlab, routes } = fixture();
  const verdict = async () => (await gitlab(pendingMerge)).events.find((e) => e.kind === 'review')?.detail;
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
  assert.match((await gitlab(pendingMerge)).events.find((e) => e.kind === 'review').detail, /green/);
  let count = 0;
  const result = await gitlab(pendingMerge, {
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
  const { github, routes, calls } = fixture();
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  assert.match((await github(pendingPull)).updates[0].text, /green/);
  calls.length = 0;
  await github(pendingPull, { watchReviewQueue: false, flagCancelledRuns: true });
  assert.equal(calls.includes('issues/1/reactions'), false);
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'APPROVED', submitted_at: now, commit_id: sha }];
  assert.deepEqual((await github(pendingPull)).updates, []);
  const cached = { ...pendingPull, ciClaims: { 'example/app#1': { sha, checked: Date.parse(now) - 1000, active: true } } };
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
  const state = { since: now, requests: { 1: { waitingCI: true, pendingHead: sha, ciClaim: { sha, checked: Date.parse(now) - 1000, active: true } } } };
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

test('a disappearing GitHub claim follows the same head across polls without reading check runs twice', async () => {
  const { github, routes, calls } = fixture();
  const key = repo + '#1';
  const config = { flagCancelledRuns: true, watchReviewQueue: false };
  const prior = Date.parse(now) - 660000;
  const cached = { ...pendingPull, ciClaims: { [key]: { sha, checked: prior, active: true } } };
  const waiting = await github(cached, config);
  assert.equal(calls.filter(route => route.endsWith('/check-runs')).length, 1);
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  assert.match((await github(JSON.parse(JSON.stringify(waiting.state)), config)).updates[0].text, /green/);
  for (const claim of [{ sha: 'old', checked: prior }, { sha, checked: prior - 21600000 }]) {
    assert.deepEqual((await github({ ...pendingPull, ciClaims: { [key]: { ...claim, active: true } } }, config)).updates, []);
  }
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'APPROVED', submitted_at: now, commit_id: sha }];
  assert.deepEqual((await github(cached, config)).updates, []);
});

test('an expired reaction still present on GitHub is not a release', async () => {
  const { github, routes } = fixture();
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: '2026-12-14T07:50:00Z' }];
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  const state = { ...pendingPull, ciClaims: { [repo + '#1']: { sha, active: true, checked: Date.parse(now) - 660000 } } };
  assert.deepEqual((await github(state)).updates, []);
});

test('GitLab tracks a removed claim without a fresh edit and selects the newest pipeline first', async () => {
  const { gitlab, routes, lookup, mr } = fixture();
  mr.state = 'opened';
  const state = { since: now, requests: { 1: { waitingCI: true, pendingHead: sha, ciClaim: { sha, active: true, checked: Date.parse(now) - 660000 } } } };
  const get = url => url.includes('/merge_requests?') ? [] : lookup(url);
  routes['merge_requests/1/pipelines'] = [{ sha, id: 2, status: 'success' }, { sha, id: 1, status: 'failed' }];
  const result = await gitlab(state, { get });
  assert.match(result.events.find(event => event.kind === 'review').detail, /green/);
  routes['merge_requests/1/notes'] = [{ id: 3, system: true, author: { username: me }, created_at: now, body: 'approved this merge request' }];
  assert.equal((await gitlab(state, { get })).events.some(event => event.kind === 'review'), false);
});

test('a live claim shares one GitHub check-runs read between CI and cancellation notices', async () => {
  const { github, routes, calls } = fixture();
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  routes['commits/' + sha + '/check-runs'] = [
    { name: 'build', status: 'completed', conclusion: 'cancelled', details_url: 'https://github.com/example/app/actions/runs/42/job/3' },
    { name: 'build', status: 'completed', conclusion: 'success' },
  ];
  const result = await github(pendingPull, { flagCancelledRuns: true, watchReviewQueue: false });
  assert.match(result.updates[0].text, /red: build/);
  assert.match(result.attention[0].reasons[0], /cancelled duplicate: build/);
  assert.equal(calls.filter(route => route.endsWith('/check-runs')).length, 1);
});

test('finished checks on a reviewed head leave out a cancelled run that a newer one replaced', async () => {
  const run = (name, conclusion, id, app = 1) => ({ name, status: conclusion ? 'completed' : 'queued', conclusion, id, app: { id: app } });
  const verdict = async (...entries) => {
    const { github, routes } = fixture();
    routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
    routes['commits/' + sha + '/check-runs'] = entries;
    return (await github(pendingPull, { watchReviewQueue: false })).updates[0]?.text.replace(/^.*?: /, '');
  };
  assert.equal(await verdict(run('Unit', 'cancelled', 10), run('Unit', 'success', 11)), 'green');
  assert.equal(await verdict(run('Unit', 'stale', 10), run('Unit', 'success', 11)), 'green');
  assert.equal(await verdict(run('Unit', 'success', 10), run('Unit', 'cancelled', 11)), 'red: Unit');
  assert.equal(await verdict(run('Unit', 'cancelled', 10), run('Unit', 'failure', 11)), 'red: Unit');
  assert.equal(await verdict(run('Unit', 'cancelled', 10), run('Unit', null, 11)), undefined);
  assert.equal(await verdict(run('Unit', 'cancelled', 10), run('Unit', 'success', 11, 2)), 'red: Unit');
  assert.equal(await verdict(run('Unit (20)', 'cancelled', 10), run('Unit (22)', 'success', 11)), 'red: Unit (20)');
});

test('GitHub approval during the ten-minute claim cache suppresses finished checks', async () => {
  const { lookup, calls, routes } = fixture();
  const github = (state = {}, time = now) => check({
    config: { repos: [repo], watchReviewCI: true, watchReviewQueue: false, ignoreAuthors: [] },
    me, gh: lookup, state, now: () => time,
  });
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: '2026-12-14T11:50:00Z' }];
  const first = await github();
  routes['commits/' + sha + '/check-runs'] = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  const approval = { user: { login: me }, state: 'APPROVED', commit_id: sha, submitted_at: '2026-12-14T12:03:00Z' };
  routes['pulls/1/reviews'] = [approval];
  assert.deepEqual((await github(first.state, '2026-12-14T12:05:00Z')).updates, []);
  approval.submitted_at = '2026-12-14T11:55:00Z';
  assert.deepEqual((await github(first.state, '2026-12-14T12:05:00Z')).updates, []);
  approval.submitted_at = '2026-12-14T11:49:59Z';
  assert.match((await github(first.state, '2026-12-14T12:05:00Z')).updates[0].text, /green/);
  assert.equal(calls.filter(route => route.endsWith('/reactions')).length, 1);
});

test('GitLab approval after the claim began survives refresh and inferred release', async () => {
  const { gitlab, routes } = fixture();
  routes['merge_requests/1/award_emoji'] = [{ user: { username: me }, name: 'eyes', created_at: '2026-12-14T11:50:00Z' }];
  const first = await gitlab();
  routes['merge_requests/1/notes'] = [
    { id: 1, system: true, author: { username: me }, created_at: '2026-12-14T11:55:00Z', body: 'approved this merge request' },
  ];
  routes['merge_requests/1/pipelines'] = [{ sha, id: 1, status: 'success' }];
  const later = { now: '2026-12-14T12:11:00Z' };
  const notices = async () => (await gitlab(structuredClone(first.state), later)).events.filter(event => event.kind === 'review');
  assert.deepEqual(await notices(), []);
  routes['merge_requests/1/award_emoji'] = [];
  assert.deepEqual(await notices(), []);
});

test('an approval between claiming and CLI release also ends CI notices', async t => {
  const { runReview } = await import('../review-claims.mjs');
  await isolateReleases(t);
  const fetchImpl = async (url, options) => ({
    ok: true,
    status: options.method === 'DELETE' ? 204 : 200,
    json: async () => url.endsWith('/user') ? { login: me } : url.includes('/reactions')
      ? [{ id: 1, user: { login: me }, content: 'eyes', created_at: '2026-12-14T11:50:00Z' }]
      : { head: { sha } },
  });
  await runReview(['release', 'https://github.com/example/app/pull/1'], { tokenOf: () => 'example', fetchImpl, now: () => now });
  const { github, routes } = fixture();
  routes['commits/' + sha + '/check-runs'] = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'APPROVED', commit_id: sha, submitted_at: '2026-12-14T11:55:00Z' }];
  assert.deepEqual((await github(pendingPull)).updates, []);
});

test('eight completed GitHub heads establish a silent baseline even on an existing watcher', async () => {
  const { pull } = fixture();
  const pulls = Array.from({ length: 8 }, (_, index) => ({ ...pull, number: index + 1, head: { sha: sha + index } }));
  const gh = url => {
    if (url.includes('/pulls?')) return pulls;
    const current = pulls.find(item => url.includes('/pulls/' + item.number));
    if (url.includes('/reviews?')) return [{ user: { login: me }, state: 'COMMENTED', commit_id: current.head.sha }];
    if (url.includes('/check-runs?')) return [{ name: 'build', status: 'completed', conclusion: 'success', completed_at: '2026-12-10T12:00:00Z' }];
    return current ? [current] : [];
  };
  const run = state => check({ state, me, gh, now: () => now, config: { repos: [repo], ignoreAuthors: [], watchReviewCI: true } });
  for (const state of [{}, { started: now, reviewCI: {} }]) {
    const first = await run(state);
    assert.deepEqual(first.updates, []);
    assert.equal(Object.keys(first.state.reviewCI).length, 8);
    assert.deepEqual((await run(first.state)).updates, []);
  }
});

test('GitHub records a held completion without waking or replaying it after release', async () => {
  const { github, routes } = fixture();
  const config = { holdReviewRequests: true };
  const reviews = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  routes['pulls/1/reviews'] = reviews;
  const pending = await github({}, config);
  reviews.push({ user: { login: 'other' }, state: 'CHANGES_REQUESTED', commit_id: sha });
  routes['commits/' + sha + '/check-runs'] = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  const held = await github(pending.state, config);
  assert.equal(held.holds.length, 1);
  assert.deepEqual(held.updates, []);
  assert.deepEqual(held.state.reviewCI[repo + '#1'], [sha]);
  reviews[1].state = 'APPROVED';
  assert.deepEqual((await github(held.state, config)).updates, []);
});

test('GitLab baselines completed heads and suppresses a held completion', async () => {
  const { gitlab, routes } = fixture();
  const pipeline = { id: 1, sha, status: 'success' };
  routes['merge_requests/1/pipelines'] = [pipeline];
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: now }];
  routes['merge_requests/1/versions'] = [{ head_commit_sha: sha, created_at: now }];
  const first = await gitlab();
  assert.deepEqual(first.events.filter(event => event.kind === 'review'), []);
  assert.deepEqual(first.state.requests[1].reviewCI, [sha]);
  pipeline.status = 'running';
  const pending = await gitlab();
  pipeline.status = 'success';
  routes['merge_requests/1/reviewers'] = [{ user: { username: 'other' }, state: 'requested_changes' }];
  const held = await gitlab(pending.state, { holdReviewRequests: true });
  assert.equal(held.holds.length, 1);
  assert.deepEqual(held.events, []);
  assert.deepEqual(held.state.requests[1].reviewCI, [sha]);
});

test('a pending head does not authorize a first-poll completion on a different head', async () => {
  const { github, gitlab, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  routes['commits/' + sha + '/check-runs'] = [{ name: 'test', status: 'completed', conclusion: 'success' }];
  const result = await github({ waitingCI: { [repo + '#1']: 'old' } });
  assert.deepEqual(result.updates, []);
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me }, created_at: now }];
  routes['merge_requests/1/pipelines'] = [{ id: 1, sha, status: 'success' }];
  const mr = await gitlab({ since: now, requests: { 1: { waitingCI: true, pendingHead: 'old' } } });
  assert.deepEqual(mr.events.filter(event => event.kind === 'review'), []);
});

test('a four-minute GitHub claim after a negative poll follows pending checks through release', async () => {
  const { lookup, routes, calls } = fixture();
  const at = minutes => new Date(Date.parse(now) + minutes * 60000).toISOString();
  const poll = (state, minutes) => check({
    config: { repos: [repo], ignoreAuthors: [], watchReviewCI: true },
    state, me, gh: lookup, now: () => at(minutes),
  });
  const build = { name: 'build', status: 'in_progress' };
  routes['commits/' + sha + '/check-runs'] = [build];
  const initial = await poll({}, 0);
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: at(1) }];
  const claimed = await poll(initial.state, 1);
  assert.equal(claimed.state.waitingCI[repo + '#1'], sha);
  routes['issues/1/reactions'] = [];
  const removed = await poll(claimed.state, 5);
  assert.equal(calls.filter(route => route.endsWith('/reactions')).length, 2);
  const released = await poll(removed.state, 12);
  assert.deepEqual(released.updates, []);
  Object.assign(build, { status: 'completed', conclusion: 'success' });
  const finished = await poll(released.state, 20);
  assert.deepEqual(finished.updates.map(update => update.text), ['checks finished on #1 at abcdef12: green']);
  assert.deepEqual((await poll(finished.state, 21)).updates, []);
});

test('GitLab finds a new claim after a miss and carries the pending head across a pipeline read failure', async () => {
  const { gitlab, routes, lookup } = fixture();
  const first = await gitlab();
  const pipeline = { id: 1, sha, status: 'running' };
  routes['merge_requests/1/pipelines'] = [pipeline];
  routes['merge_requests/1/award_emoji'] = [{ user: { username: me }, name: 'eyes', created_at: now }];
  const claimed = await gitlab(first.state, { now: '2026-12-14T12:01:00Z' });
  assert.equal(claimed.state.requests[1].pendingHead, sha);
  const errors = [];
  const interrupted = await gitlab(claimed.state, {
    now: '2026-12-14T12:02:00Z',
    get(url) {
      if (url.includes('/pipelines?')) throw new Error('pipeline unavailable');
      return lookup(url);
    },
    onError: error => errors.push(error.message),
  });
  assert.deepEqual(errors, ['pipeline unavailable']);
  assert.equal(interrupted.state.requests[1].pendingHead, sha);
  pipeline.status = 'success';
  const finished = await gitlab(interrupted.state, { now: '2026-12-14T12:03:00Z' });
  assert.equal(finished.events.find(event => event.kind === 'review').detail, 'checks finished on !1 at abcdef12: green');
});

test('GitHub forgets pending heads on closure or lost eligibility but keeps them through a failed read', async () => {
  const { github, lookup, routes } = fixture();
  const key = repo + '#1';
  const poll = gh => check({ config: { repos: [repo], ignoreAuthors: [], watchReviewCI: true }, me, state: pendingPull, gh, now: () => now });
  assert.deepEqual((await poll(() => [])).state.waitingCI, {});
  assert.deepEqual((await github(pendingPull)).state.waitingCI, {});
  const denied = await poll(url => {
    if (url.includes('/reactions?')) throw new Error('unavailable');
    return lookup(url);
  });
  assert.equal(denied.state.waitingCI[key], sha);
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  const failed = await poll(url => {
    if (url.includes('/check-runs?')) throw new Error('unavailable');
    return lookup(url);
  });
  assert.equal(failed.state.waitingCI[key], sha);
  assert.deepEqual((await github(pendingPull, { ignoreAuthors: ['author'] })).state.waitingCI, {});
});

test('GitLab skips jobs and the final read if the initial detail has already moved', async () => {
  const { gitlab, routes, calls } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 1, author: { username: me } }];
  routes['merge_requests/1/pipelines'] = [{ id: 2, sha, status: 'failed' }];
  routes['merge_requests/1'] = { sha: 'new' };
  assert.deepEqual((await gitlab(pendingMerge)).events, []);
  assert.deepEqual(calls, ['merge_requests', 'issues', 'merge_requests/1/notes', 'merge_requests/1/pipelines', 'merge_requests/1']);
});

test('a cached claim with a different release marker is rechecked before CI delivery', async () => {
  const { github, calls, routes } = fixture();
  const key = repo + '#1';
  const claim = { sha, active: true, releasedAt: '2026-12-13T23:00:00Z', checked: Date.parse(now) - 60000 };
  routes['commits/' + sha + '/check-runs'] = [{ name: 'build', status: 'completed', conclusion: 'success' }];
  const result = await github({ ...pendingPull, ciClaims: { [key]: claim } }, { watchReviewQueue: false });
  assert.equal(calls.includes('issues/1/reactions'), true);
  assert.equal(result.state.ciClaims[key].active, false);
});

test('review CI reports maintainer approval once, then waits for a real conclusion on the same head', async () => {
  const { github, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  const job = { name: 'Build', status: 'completed', conclusion: 'action_required', details_url: 'https://example.org/job/1' };
  routes['commits/' + sha + '/check-runs'] = [job];
  const blocked = await github(pendingPull);
  assert.match(blocked.updates[0].text, /waiting for maintainer approval.*Build.*https:\/\/example.org\/job\/1/);
  assert.doesNotMatch(blocked.updates[0].text, /red|green|checks finished/);
  const again = await github(JSON.parse(JSON.stringify(blocked.state)));
  assert.deepEqual(again.updates, []);
  job.conclusion = 'success';
  const done = await github(again.state);
  assert.match(done.updates[0].text, /checks finished.*green/);
  assert.deepEqual((await github(done.state)).updates, []);
  job.conclusion = 'action_required';
  routes['pulls/1'] = [{ head: { sha: 'next' } }];
  assert.deepEqual((await github(pendingPull)).updates, []);
});
