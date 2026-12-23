import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { check, deliver, reviewTabNotifier, readConfig, wakeMessage } from '../github-watcher.mjs';
import { bindPull, routingStore, unbindPull } from '../github-routing.mjs';
import { digestLines } from '../presets.mjs';

const config = { repos: ['acme/app'], ignoreAuthors: [], ignoreCommenters: [], watchOwnPullRequests: true, watchReviewQueue: true };

const pull = (number, sha, extra = {}) => ({
  number,
  title: `PR ${number}`,
  body: 'What it does',
  user: { login: 'me' },
  head: { sha, ref: `b${number}` },
  draft: false,
  ...extra,
});

const fakeGh = routes => {
  const gh = apiPath => {
    const route = Object.keys(routes).find(prefix => apiPath.startsWith(prefix));
    return route ? routes[route] : [];
  };
  return gh;
};

const runs = (sha, ...conclusions) => ({
  [`repos/acme/app/commits/${sha}/check-runs`]: [{ check_runs: conclusions.map((conclusion, index) => ({ name: `job${index}`, conclusion })) }],
});

const poll = async (routes, state, minute, extra = {}) =>
  check({ config: { ...config, ...extra }, gh: fakeGh(routes), me: 'me', state, now: () => `2026-12-08T10:${String(minute).padStart(2, '0')}:00Z` });

const start = { started: '2026-12-08T09:00:00Z', feedbackSeen: {}, announcedHeads: {} };

const kinds = result => result.updates.map(({ kind, pull: { number } }) => `${kind} #${number}`);

test('checks that turn green after a failing or pending run are reported once per head', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/pulls/1': [{ mergeable_state: 'clean' }], ...runs('h1', 'failure', 'success') };
  const red = await poll(routes, start, 1);
  Object.assign(routes, runs('h1', 'success', 'success'));
  const green = await poll(routes, red.state, 2);
  const again = await poll(routes, green.state, 3);
  routes['repos/acme/app/pulls?'] = [pull(1, 'h2')];
  Object.assign(routes, runs('h2', 'success'));
  const newHead = await poll(routes, again.state, 4);
  routes['repos/acme/app/pulls?'] = [pull(1, 'h3')];
  Object.assign(routes, runs('h3', null, 'success'));
  const pending = await poll(routes, newHead.state, 5);
  Object.assign(routes, runs('h3', 'success', 'success'));
  const passed = await poll(routes, pending.state, 6);

  assert.deepEqual([kinds(red), kinds(green), kinds(again), kinds(newHead), kinds(pending), kinds(passed)], [[], ['green #1'], [], [], [], ['green #1']]);
});

const checked = async (steps, minute = 1) => {
  let state = start;
  const results = [];
  for (const [index, { conclusion, statuses = [] }] of steps.entries()) {
    const routes = {
      'repos/acme/app/pulls?': [pull(1, 'h1')],
      'repos/acme/app/pulls/1': [{}],
      'repos/acme/app/commits/h1/status': [{ statuses: statuses.map(([context, state]) => ({ context, state })) }],
      ...runs('h1', conclusion),
    };
    const result = await poll(routes, state, minute + index);
    state = JSON.parse(JSON.stringify(result.state));
    results.push({ green: kinds(result).length > 0, reasons: result.attention.flatMap(({ reasons }) => reasons) });
  }
  return results;
};

test('a pending check that ends cancelled, stale or as a startup failure is not reported as passed', async () => {
  for (const conclusion of ['cancelled', 'stale', 'startup_failure', 'something_new']) {
    const [, ended, rerun] = await checked([{ conclusion: null }, { conclusion }, { conclusion: 'success' }]);
    assert.equal(ended.green, false, conclusion);
    assert.equal(rerun.green, true, conclusion);
  }
  for (const conclusion of ['neutral', 'skipped']) {
    const [, ended] = await checked([{ conclusion: null }, { conclusion }]);
    assert.equal(ended.green, true, conclusion);
  }
  const [, startup] = await checked([{ conclusion: null }, { conclusion: 'startup_failure' }]);
  assert.deepEqual(startup.reasons, ['failing checks: job0']);
});

const actions = { id: 1 };
const superseded = [
  ['cancelled, then a newer success', [['Unit', 'cancelled', 10, actions], ['Unit', 'success', 11, actions]], true],
  ['stale, then a newer success', [['Unit', 'stale', 10, actions], ['Unit', 'success', 11, actions]], true],
  ['cancelled twice, then a newer success', [['Unit', 'success', 12, actions], ['Unit', 'cancelled', 10, actions], ['Unit', 'cancelled', 11, actions]], true],
  ['cancelled with nothing newer', [['Unit', 'cancelled', 10, actions]], false],
  ['cancelled after a success', [['Unit', 'success', 10, actions], ['Unit', 'cancelled', 11, actions]], false],
  ['cancelled, then a newer failure', [['Unit', 'cancelled', 10, actions], ['Unit', 'failure', 11, actions]], false],
  ['cancelled, then a newer pending run', [['Unit', 'cancelled', 10, actions], ['Unit', null, 11, actions]], false],
  ['cancelled, then a success from another app', [['Unit', 'cancelled', 10, actions], ['Unit', 'success', 11, { id: 2 }]], false],
  ['cancelled, then a success of another matrix entry', [['Unit (20)', 'cancelled', 10, actions], ['Unit (22)', 'success', 11, actions]], false],
  ['cancelled, then a success, with no app named', [['Unit', 'cancelled', 10, null], ['Unit', 'success', 11, null]], false],
  ['failed, then a newer success', [['Unit', 'failure', 10, actions], ['Unit', 'success', 11, actions]], false],
  ['failed, then a success from another app', [['Unit', 'failure', 10, actions], ['Unit', 'success', 11, { id: 2 }]], false],
];

for (const [what, entries, passes] of superseded) {
  test(`all checks passed: ${what} ${passes ? 'counts' : 'does not count'}`, async () => {
    const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/pulls/1': [{}], ...runs('h1', null) };
    const pending = await poll(routes, start, 1);
    routes['repos/acme/app/commits/h1/check-runs'] = [{ check_runs: entries.map(([name, conclusion, id, app]) => ({ name, conclusion, id, app })) }];
    assert.deepEqual(kinds(await poll(routes, pending.state, 2)), passes ? ['green #1'] : []);
  });
}

test('commit statuses count toward failing and passing checks on your own pull requests', async () => {
  const [pending, red, still, green] = await checked([
    { conclusion: 'success', statuses: [['build', 'pending']] },
    { conclusion: 'success', statuses: [['build', 'failure'], ['deploy', 'error']] },
    { conclusion: 'success', statuses: [['build', 'failure'], ['deploy', 'success']] },
    { conclusion: 'success', statuses: [['build', 'success'], ['deploy', 'success']] },
  ]);
  assert.deepEqual([pending, red, still, green], [
    { green: false, reasons: [] },
    { green: false, reasons: ['failing checks: build, deploy'] },
    { green: false, reasons: ['failing checks: build'] },
    { green: true, reasons: [] },
  ]);
});

test('a token that cannot read commit statuses still gets check results', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/pulls/1': [{}], ...runs('h1', 'failure') };
  const gh = fakeGh(routes);
  const refused = url => {
    if (url.includes('/status?')) throw new Error('gh: Resource not accessible by personal access token (HTTP 403)');
    return gh(url);
  };
  const result = await check({ config, gh: refused, me: 'me', state: start, now: () => '2026-12-08T10:01:00Z' });
  assert.deepEqual(result.attention.flatMap(({ reasons }) => reasons), ['failing checks: job0']);
});

test('one pull request that cannot be read leaves the others alone, keeps its place and is reported once', async () => {
  const comment = { user: { login: 'sam' }, id: 1, body: 'Look', created_at: '2026-12-08T10:00:30Z' };
  const teammate = pull(3, 't1', { user: { login: 'sam' }, updated_at: '2026-12-08T10:00:00Z' });
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'h1'), pull(2, 'h2'), teammate],
    'repos/acme/app/issues/1/comments': [comment], 'repos/acme/app/issues/2/comments': [{ ...comment, id: 2 }],
    ...runs('h1', 'success'), ...runs('h2', 'success'),
  };
  const gh = fakeGh(routes);
  let broken = ['commits/h1/check-runs', 'pulls/3/reviews'];
  const reported = [];
  const read = (state, minute) => check({
    config, me: 'me', state: JSON.parse(JSON.stringify(state)), now: () => `2026-12-08T10:0${minute}:00Z`,
    reporter: { reportOnce: key => reported.push(key) },
    gh: url => {
      if (broken.some(part => url.includes(part))) throw new Error('Command failed: gh api\ngh: Bad gateway (HTTP 502)\n');
      return gh(url);
    },
  });
  const seen = result => [...result.feedback, ...result.toReview].map(({ pull: { number } }) => number);
  const first = await read(start, 1);
  assert.deepEqual(seen(first), [2]);
  assert.deepEqual(reported, ['poll:acme/app#1', 'poll:acme/app#3']);
  assert.equal(first.state.feedbackSeen['acme/app#1'], undefined);
  const second = await read(first.state, 2);
  assert.deepEqual([seen(second), second.attention], [[], []]);
  const third = await read(second.state, 3);
  assert.deepEqual(third.attention.map(({ pull: { number }, reasons }) => [number, reasons[0]]), [1, 3].map(number =>
    [number, 'could not be read in 3 checks in a row (gh: Bad gateway (HTTP 502)). Its updates are not reaching this session']));
  assert.deepEqual((await read(third.state, 4)).attention, []);
  broken = [];
  const recovered = await read(third.state, 5);
  assert.deepEqual(seen(recovered), [1, 3]);
  assert.deepEqual(recovered.state.unread, {});
});

test('feedback posted just before a merge arrives with the merge notice, once', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], ...runs('h1', 'success') };
  const open = await poll(routes, start, 1);
  const approval = { id: 3, user: { login: 'sam' }, state: 'APPROVED', body: 'Fix the leak in a follow-up', submitted_at: '2026-12-08T10:01:30Z' };
  Object.assign(routes, {
    'repos/acme/app/pulls?': [],
    'repos/acme/app/pulls/1/reviews': [approval],
    'repos/acme/app/pulls/1/comments': [],
    'repos/acme/app/pulls/1': [{ state: 'closed', merged_at: '2026-12-08T10:01:40Z', head: { sha: 'h1' } }],
  });
  const merged = await poll(routes, JSON.parse(JSON.stringify(open.state)), 2);
  assert.deepEqual(merged.feedback.flatMap(({ items }) => items), [approval]);
  assert.match(wakeMessage(merged), /merged[\s\S]*sam: approved \("Fix the leak in a follow-up"\)/);
  const later = await poll(routes, merged.state, 3);
  assert.deepEqual([later.feedback, later.closed], [[], []]);
});

test('a closed pull request that cannot be read does not stop the others', async () => {
  const state = { ...start, ownOpen: Object.fromEntries([1, 2].map(number => [`acme/app#${number}`, { repo: 'acme/app', number, title: `PR ${number}`, ref: null }])) };
  const gh = fakeGh({ 'repos/acme/app/pulls/2': [{ state: 'closed', merged_at: '2026-12-08T10:00:00Z' }] });
  const read = previous => check({
    config, me: 'me', state: previous, now: () => '2026-12-08T10:01:00Z',
    gh: url => {
      if (url.endsWith('/pulls/1')) throw new Error('HTTP 404');
      return gh(url);
    },
  });
  let result = await read(state);
  assert.deepEqual(result.closed.map(({ pull: { number } }) => number), [2]);
  assert.deepEqual(Object.keys(result.state.ownOpen), ['acme/app#1']);
  result = await read(result.state);
  result = await read(result.state);
  assert.deepEqual(result.attention.map(({ pull: { number } }) => number), [1]);
  assert.deepEqual([result.state.ownOpen, result.state.unread], [{}, {}]);
});

test('a title or description changed on the same head is reported, and a new commit is not', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(2, 'h1')], 'repos/acme/app/pulls/2': [{}], ...runs('h1', 'success') };
  const first = await poll(routes, start, 1);
  routes['repos/acme/app/pulls?'] = [pull(2, 'h1', { title: 'Renamed' })];
  const retitled = await poll(routes, first.state, 2);
  routes['repos/acme/app/pulls?'] = [pull(2, 'h1', { title: 'Renamed', body: 'Rewritten' })];
  const rewritten = await poll(routes, retitled.state, 3);
  routes['repos/acme/app/pulls?'] = [pull(2, 'h2', { title: 'Renamed again' })];
  Object.assign(routes, runs('h2', 'success'));
  const pushed = await poll(routes, rewritten.state, 4);

  assert.deepEqual(kinds(first), []);
  assert.deepEqual(retitled.updates.map(({ text }) => text), ['the title changed without a new commit']);
  assert.deepEqual(rewritten.updates.map(({ text }) => text), ['the description changed without a new commit']);
  assert.deepEqual(kinds(pushed), []);
});

test('saved state keeps a hash of the description, and still compares a description saved in full', async () => {
  const described = body => ({ 'repos/acme/app/pulls?': [pull(2, 'h1', { body })], ...runs('h1', 'success') });
  const saved = { ...start, editsSeen: { 'acme/app#2': { head: 'h1', title: 'PR 2', body: 'Long text' } } };
  const same = await poll(described('Long text'), saved, 1);
  assert.deepEqual(same.updates, []);
  assert.doesNotMatch(JSON.stringify(same.state), /Long text/);
  const text = result => result.updates.map(update => update.text);
  assert.deepEqual(text(await poll(described('New text'), saved, 1)), ['the description changed without a new commit']);
  assert.deepEqual(text(await poll(described('New text'), same.state, 2)), ['the description changed without a new commit']);
});

test('state for closed pull requests is dropped, while cursors stay for a reopened one', async () => {
  const key = 'acme/app#1';
  const comment = { user: { login: 'sam' }, id: 1, body: 'Look', created_at: '2026-12-08T10:00:30Z' };
  const teammate = pull(3, 't1', { user: { login: 'sam' }, updated_at: '2026-12-08T10:00:00Z' });
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1'), teammate], 'repos/acme/app/issues/1/comments': [comment], ...runs('h1', 'failure') };
  const open = await poll(routes, { ...start, announcedHeads: { 'other/app#9': 'x9' } }, 1);
  Object.assign(routes, { 'repos/acme/app/pulls?': [], 'repos/acme/app/pulls/1': [{ state: 'closed', head: { sha: 'h1' } }] });
  const closed = await poll(routes, JSON.parse(JSON.stringify(open.state)), 2);
  const holding = name => Object.entries(closed.state).filter(([, entries]) => entries?.[name]).map(([field]) => field);
  assert.deepEqual([holding(key), holding('acme/app#3'), holding('other/app#9')], [['feedbackSeen'], [], ['announcedHeads']]);
  routes['repos/acme/app/pulls?'] = [pull(1, 'h1')];
  assert.deepEqual((await poll(routes, closed.state, 3)).feedback, []);
  routes['repos/acme/app/pulls?'] = [];
  const later = await check({ config, gh: fakeGh(routes), me: 'me', state: closed.state, now: () => '2027-03-20T10:00:00Z' });
  assert.deepEqual(later.state.feedbackSeen, {});
});

test('a minimal config reads state saved by an older version, or with empty and scalar fields, on every poll', async () => {
  const minimal = { repos: ['acme/app'], ignoreAuthors: [], ignoreCommenters: [], watchOwnPullRequests: true, watchReviewQueue: true };
  const fields = ['feedbackSeen', 'announcedHeads', 'announcedAt', 'reviewActions', 'reviewInputs', 'attentionSeen', 'eventsSeen', 'ownOpen',
    'checksSeen', 'cancellations', 'ciClaims', 'reviewCI', 'waitingCI', 'reviewHolds', 'readiness', 'threadsSeen', 'editsSeen', 'stances', 'unchanged', 'unread'];
  const filled = value => ({ started: start.started, ...Object.fromEntries(fields.map(field => [field, value])) });
  const at = '2026-12-08T09:30:00Z';
  const older = {
    ...start, feedbackSeen: { 'acme/app#1': at, 'acme/app#8': at, 'acme/app#9': null }, eventsSeen: { 'acme/app#1': at, 'acme/app#8': null },
    announcedHeads: { 'acme/app#3': 't0' }, attentionSeen: { 'acme/app#1': null },
    ownOpen: { 'acme/app#8': { repo: 'acme/app', number: 8, title: 'PR 8' } },
    editsSeen: { 'acme/app#1': { head: 'h1', title: 'PR 1', body: 'What it does' } },
  };
  const everything = { reviewRules: [{ name: 'all', when: { authors: ['sam'] }, action: 'review' }], watchReviewCI: true, flagCancelledRuns: true, watchReviewThreads: false };
  const teammate = pull(3, 't1', { user: { login: 'sam' }, updated_at: '2026-12-08T10:00:00Z' });
  const comment = { user: { login: 'sam' }, id: 1, body: 'Look', created_at: '2026-12-08T10:00:30Z' };
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'h1'), pull(2, 'h2'), teammate], 'repos/acme/app/issues/1/comments': [comment],
    'repos/acme/app/pulls/8': [{ state: 'closed', head: { sha: 'h8' } }], ...runs('h1', 'success'), ...runs('h2', 'success'),
  };
  const gh = url => {
    if (url.includes('commits/h2/check-runs')) throw new Error('HTTP 502');
    return fakeGh(routes)(url);
  };
  const states = [{}, start, older, filled(null), filled(0), filled('old'), filled(true), filled([])];
  for (const settings of [minimal, { ...minimal, ...everything }]) {
    for (const saved of states) {
      const read = (state, minute) => check({ config: settings, gh, me: 'me', state: JSON.parse(JSON.stringify(state)), now: () => `2026-12-08T10:0${minute}:00Z` });
      const first = await read(saved, 1);
      assert.deepEqual(first.feedback.map(({ pull: { number } }) => number), [1], JSON.stringify(saved));
      assert.deepEqual([first.state.unread['acme/app#1'], first.state.unread['acme/app#2'], first.state.unread['acme/app#3']], [undefined, 1, undefined]);
      const second = await read(first.state, 2);
      assert.deepEqual([second.feedback, second.state.unread['acme/app#2']], [[], 2]);
      const fieldsKept = Object.entries(second.state).filter(([field]) => field !== 'started');
      assert.ok(fieldsKept.every(([, entries]) => entries && typeof entries === 'object'), JSON.stringify(second.state));
    }
  }
});

test('a review you have not submitted does not count as your review of that head', async () => {
  const teammate = pull(3, 's1', { user: { login: 'sam' }, updated_at: '2026-12-08T10:00:00Z' });
  const routes = { 'repos/acme/app/pulls?': [teammate], 'repos/acme/app/pulls/3/reviews': [{ user: { login: 'me' }, state: 'PENDING', commit_id: 's1' }] };
  assert.deepEqual((await poll(routes, start, 1)).toReview.map(({ reason }) => reason), ['new']);
  routes['repos/acme/app/pulls/3/reviews'][0].state = 'COMMENTED';
  assert.deepEqual((await poll(routes, start, 1)).toReview, []);
});

test('review threads are read only when watchReviewThreads is on, and report a resolve or unresolve since the last poll', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(3, 'h1')], 'repos/acme/app/pulls/3': [{}], ...runs('h1', 'success') };
  const threads = [{ id: 't1', isResolved: false, path: 'a.ts' }];
  const gh = fakeGh(routes);
  let queries = 0;
  gh.graphql = (_query, variables) => {
    queries += 1;
    assert.deepEqual(variables, { owner: 'acme', name: 'app', number: 3 });
    return { data: { repository: { pullRequest: { reviewThreads: { nodes: threads.map(thread => ({ ...thread })) } } } } };
  };
  const at = minute => () => `2026-12-08T10:0${minute}:00Z`;

  const off = await check({ config, gh, me: 'me', state: start, now: at(1) });
  assert.equal(queries, 0);
  assert.equal(readConfig(writeConfig({ repos: ['acme/app'] })).watchReviewThreads, false);

  const on = { ...config, watchReviewThreads: true };
  const baseline = await check({ config: on, gh, me: 'me', state: off.state, now: at(2) });
  threads[0].isResolved = true;
  const resolved = await check({ config: on, gh, me: 'me', state: baseline.state, now: at(3) });
  threads[0].isResolved = false;
  const reopened = await check({ config: on, gh, me: 'me', state: resolved.state, now: at(4) });

  assert.deepEqual(kinds(baseline), []);
  assert.deepEqual(resolved.updates.map(({ text }) => text), ['a review thread on a.ts was resolved']);
  assert.deepEqual(reopened.updates.map(({ text }) => text), ['a review thread on a.ts was unresolved']);
});

function writeConfig(value) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'updates-')), 'github.json');
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
}

test('callers that read only the old fields see the same shapes, and quiet polls add no update lines', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(4, 'h1'), { ...pull(5, 's1'), user: { login: 'sam' }, updated_at: '2026-12-08T09:30:00Z' }],
    'repos/acme/app/pulls/4/reviews': [{ user: { login: 'sam' }, state: 'APPROVED', submitted_at: '2026-12-08T09:40:00Z' }],
    'repos/acme/app/pulls/4': [{ mergeable_state: 'dirty' }],
    'repos/acme/app/pulls/5/reviews': [],
    ...runs('h1', 'success'),
  };
  const result = await poll(routes, start, 1);

  assert.deepEqual(Object.keys(result).sort(), ['attention', 'closed', 'feedback', 'state', 'toReview', 'updates']);
  assert.deepEqual(result.feedback.map(({ repo, pull: { number }, items }) => [repo, number, items.length]), [['acme/app', 4, 1]]);
  assert.deepEqual(result.attention.map(({ reasons }) => reasons), [['merge conflict with the base branch']]);
  assert.deepEqual(result.toReview.map(({ pull: { number }, reason }) => [number, reason]), [[5, 'new']]);
  assert.deepEqual(result.updates, []);
  assert.doesNotMatch(wakeMessage(result), /changes on your pull requests/);
});

test('without a profile, green after red wakes while thread and edit changes wait for the end of the turn', () => {
  const store = routingStore(fs.mkdtempSync(path.join(os.tmpdir(), 'updates-')));
  const update = (number, kind) => ({ repo: 'acme/app', pull: pull(number, `h${number}`), kind, text: kind });
  const result = { feedback: [], toReview: [], attention: [], closed: [], updates: [update(1, 'green'), update(2, 'thread'), update(3, 'edited')] };

  const own = deliver({ result, store, session: 'a', scope: true, now: '2026-12-08T10:00:00Z' });

  assert.deepEqual(own.updates.map(({ kind }) => kind), ['green']);
  assert.deepEqual(store.takeBatch('a').updates.map(({ kind }) => kind), ['thread', 'edited']);
});

test('a bound pull request wakes no session until it is unbound or its time passes, and leaves one digest line', () => {
  const store = routingStore(fs.mkdtempSync(path.join(os.tmpdir(), 'updates-')));
  const result = () => ({
    feedback: [{ repo: 'acme/app', pull: pull(6, 'h6'), items: [{ user: { login: 'sam' }, state: 'APPROVED' }] }],
    toReview: [],
    attention: [{ repo: 'acme/app', pull: pull(6, 'h6'), reasons: ['failing checks: unit'] }],
    closed: [],
    updates: [{ repo: 'acme/app', pull: pull(7, 'h7'), kind: 'green', text: 'green' }],
  });
  assert.equal(bindPull(store, 'acme/app#6', '2026-12-08T11:00:00Z'), 'bound acme/app#6 until 2026-12-08T11:00:00Z');

  const held = deliver({ result: result(), store, session: 'a', scope: false, now: '2026-12-08T10:00:00Z' });
  const expired = deliver({ result: result(), store, session: 'a', scope: false, now: '2026-12-08T11:01:00Z' });
  bindPull(store, 'acme/app#6', '2026-12-09T00:00:00Z');
  assert.equal(unbindPull(store, 'acme/app#6'), 'unbound acme/app#6');
  const unbound = deliver({ result: result(), store, session: 'a', scope: false, now: '2026-12-08T11:05:00Z' });

  assert.deepEqual([held.feedback.length, held.attention.length, held.updates.length], [0, 0, 1]);
  assert.equal(store.takePending('a'), null);
  assert.deepEqual(digestLines(store.dir, { now: '2026-12-08T12:00:00Z' }), [
    '2026-12-08 off: bound acme/app#6 (2 events held while bound until 2026-12-08T11:00:00Z)',
  ]);
  assert.deepEqual([expired.feedback.length, expired.attention.length], [1, 1]);
  assert.deepEqual([unbound.feedback.length, unbound.attention.length], [1, 1]);
});

function reviewFixture(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-tabs-'));
  const calls = [];
  const logs = [];
  const settings = readConfig(writeConfig({ repos: config.repos, openReviewTabs: true, ...options }));
  const request = pull(7, 'a', { user: { login: 'teammate' }, requested_reviewers: [{ login: 'ME' }], updated_at: start.started });
  const routes = { 'repos/acme/app/pulls?': [request] };
  const session = (overrides = {}) => reviewTabNotifier({
    config: settings, store: routingStore(dir), env: {}, platform: 'darwin',
    run: (command, args) => calls.push([command, ...args]), reporter: { reportOnce: (...args) => logs.push(args) }, ...overrides,
  });
  const scan = (notifyReview, state = start, options = {}) => check({
    config: settings, gh: fakeGh(routes), me: 'me', state, notifyReview,
    now: () => new Date(2026, 11, 8, 10, 30).toISOString(), ...options,
  });
  return { dir, request, routes, session, scan, calls, logs };
}

test('review tabs require explicit opt-in and never launch on CI', async () => {
  for (const openReviewTabs of [undefined, false, 'true']) {
    const { scan, session, calls } = reviewFixture({ openReviewTabs });
    await scan(session());
    assert.deepEqual(calls, []);
  }
  const { scan, session, calls } = reviewFixture();
  await scan(session({ env: { CI: 'true' } }));
  await scan(session({ env: { GITHUB_ACTIONS: 'true' } }));
  assert.deepEqual(calls, []);
});

test('a direct request after the ordinary announcement opens changes once across sessions, reminders and returning heads', async () => {
  const { scan, session, request, calls, dir } = reviewFixture();
  request.requested_reviewers = [{ login: 'someone-else' }];
  const first = await scan(session());
  assert.deepEqual(calls, []);
  request.requested_reviewers = [{ login: 'me' }];
  const second = await scan(session(), first.state);
  assert.deepEqual(second.toReview, []);
  await scan(session());
  await scan(session(), second.state, { now: () => new Date(2026, 11, 8, 11, 30).toISOString() });
  assert.deepEqual(calls, [['open', 'https://github.com/acme/app/pull/7/changes']]);
  request.head.sha = 'b';
  await scan(session({ platform: 'linux' }));
  request.head.sha = 'a';
  await scan(session());
  assert.deepEqual(calls.slice(1), [['xdg-open', 'https://github.com/acme/app/pull/7/changes']]);
  assert.deepEqual(routingStore(dir).claims(), {});
  assert.equal(fs.existsSync(path.join(dir, 'github-handled.json')), false);
});

test('handled, claimed, muted and batched reviews do not open tabs', async () => {
  const { scan, session, routes, calls } = reviewFixture();
  await scan(session(), start, { handled: { 'acme/app#7': 'a' } });
  for (const review of ['off', 'batch']) {
    await scan(session({ profile: { overrides: { review } } }));
  }
  routes['repos/acme/app/issues/7/reactions'] = [{ content: 'eyes', user: { login: 'another' }, created_at: new Date(2026, 11, 8, 10, 25).toISOString() }];
  await scan(session());
  assert.deepEqual(calls, []);
});

test('quiet hours use the configured time zone and discard heads across midnight', async () => {
  const { scan, session, request, calls } = reviewFixture({
    openReviewTabsQuietHours: { start: '23:30', end: '05:45', timeZone: 'America/Phoenix' },
  });
  const at = time => ({ now: () => `2026-12-09T${time}:00Z` });
  await scan(session(), start, at('06:29'));
  assert.equal(calls.length, 1);
  request.head.sha = 'b';
  await scan(session(), start, at('06:30'));
  await scan(session(), start, at('12:45'));
  request.head.sha = 'c';
  await scan(session(), start, at('12:44'));
  await scan(session(), start, at('12:46'));
  assert.equal(calls.length, 1);
  request.head.sha = 'd';
  await scan(session(), start, at('12:45'));
  assert.equal(calls.length, 2);
});

test('a restarted watcher with fresh poll state skips a previously opened head', async () => {
  const { scan, session, calls } = reviewFixture();
  await scan(session(), {});
  await scan(session(), {});
  assert.equal(calls.length, 1);
});

test('invalid quiet hours suppress tabs without losing the review notification', async () => {
  for (const timeZone of ['Invalid/Zone', 'UTC']) {
    const { scan, session, calls } = reviewFixture({
      openReviewTabsQuietHours: { start: timeZone === 'UTC' ? '24:01' : '01:00', end: '02:00', timeZone },
    });
    const result = await scan(session());
    assert.equal(result.toReview.length, 1);
    assert.equal(calls.length, 0);
  }
});

test('browser failure logs once and preserves the review wake', async () => {
  const { scan, session, logs } = reviewFixture();
  const notify = session({ run: () => { throw new Error('no browser'); } });
  const result = await scan(notify);
  await scan(notify);
  assert.match(wakeMessage(result), /https:\/\/github.com\/acme\/app\/pull\/7\/changes/);
  assert.equal(logs.length, 1);
  const [key, error, tags] = logs[0];
  assert.match(key, /^review-tab:/);
  assert.equal(error.message, 'no browser');
  assert.deepEqual(tags, { service: 'github' });
});

test('a daytime quiet range excludes its end and Windows opens the changes URL', async () => {
  const { scan, session, request, calls } = reviewFixture({ openReviewTabsQuietHours: { start: '10:15', end: '10:45' } });
  await scan(session());
  request.head.sha = 'b';
  await scan(session({ platform: 'win32' }), start, { now: () => new Date(2026, 11, 8, 10, 45).toISOString() });
  assert.deepEqual(calls, [['rundll32.exe', 'url.dll,FileProtocolHandler', 'https://github.com/acme/app/pull/7/changes']]);
});

test('same-second feedback survives restart, missing items, and overlapping comment and review ids', async () => {
  const at = '2026-12-08T10:00:00Z';
  const comment = { id: 7, user: { login: 'reader' }, created_at: at, body: 'One more thing' };
  const comments = [comment];
  const reviews = [];
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'h1')],
    'repos/acme/app/issues/1/comments': comments,
    'repos/acme/app/pulls/1/reviews': reviews,
  };
  const first = await poll(routes, start, 1);
  assert.deepEqual(first.feedback[0].items, [comment]);
  const second = { ...comment, id: 8 };
  comments.splice(0, 1, second);
  const next = await poll(routes, JSON.parse(JSON.stringify(first.state)), 2);
  assert.deepEqual(next.feedback.flatMap(group => group.items), [second]);
  comments.push(comment);
  reviews.push({ id: 7, user: comment.user, submitted_at: at, state: 'APPROVED' });
  const review = await poll(routes, next.state, 3);
  assert.deepEqual(review.feedback[0].items, reviews);
  assert.deepEqual((await poll(routes, review.state, 4)).feedback, []);
  const newer = { ...comment, id: 9, created_at: '2026-12-08T10:05:00Z' };
  comments.push(newer);
  const advanced = await poll(routes, review.state, 5);
  assert.deepEqual(advanced.feedback[0].items, [newer]);
  assert.equal(advanced.state.feedbackSeen['acme/app#1'].comments.ids.length, 1);
});

test('a review that lands after reviews are read but before a newer inline comment is still reported', async () => {
  const inline = { id: 5, path: 'a.ts', user: { login: 'sam' }, created_at: '2026-12-08T10:00:30Z', body: 'Here' };
  const late = { id: 6, user: { login: 'ana' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-08T10:00:20Z' };
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/pulls/1/comments': [inline], 'repos/acme/app/pulls/1/reviews': [] };
  const first = await poll(routes, start, 1);
  assert.deepEqual(first.feedback[0].items, [inline]);
  routes['repos/acme/app/pulls/1/reviews'] = [late];
  const second = await poll(routes, JSON.parse(JSON.stringify(first.state)), 2);
  assert.deepEqual(second.feedback.flatMap(({ items }) => items), [late]);
  assert.deepEqual((await poll(routes, second.state, 3)).feedback, []);
});

test('a saved cursor shared by every kind of feedback still applies to each kind', async () => {
  const at = '2026-12-08T10:00:00Z';
  const old = { id: 5, user: { login: 'sam' }, created_at: at, body: 'Seen' };
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/issues/1/comments': [old] };
  const saved = { ...start, feedbackSeen: { 'acme/app#1': { at, ids: ['comment:5'] } } };
  const first = await poll(routes, saved, 1);
  assert.deepEqual(first.feedback, []);
  const review = { id: 6, user: { login: 'ana' }, state: 'APPROVED', submitted_at: at };
  routes['repos/acme/app/pulls/1/reviews'] = [review];
  assert.deepEqual((await poll(routes, first.state, 2)).feedback.flatMap(({ items }) => items), [review]);
});

test('timeline events that share a second are each reported once, also from a saved timestamp', async () => {
  const at = '2026-12-08T10:00:00Z';
  const dismissed = { node_id: 'one', event: 'review_dismissed', created_at: at, dismissed_review: { state: 'APPROVED' } };
  const removed = { node_id: 'two', event: 'removed_from_merge_queue', created_at: at };
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/issues/1/timeline': [dismissed] };
  const reasons = result => result.attention.flatMap(entry => entry.reasons);
  const first = await poll(routes, start, 1);
  assert.deepEqual(reasons(first), ['an approval was dismissed']);
  const legacy = await poll(routes, { ...start, eventsSeen: { 'acme/app#1': at } }, 1);
  assert.deepEqual(reasons(legacy), []);
  routes['repos/acme/app/issues/1/timeline'] = [dismissed, removed];
  for (const { state } of [first, legacy]) {
    const next = await poll(routes, JSON.parse(JSON.stringify(state)), 2);
    assert.deepEqual(reasons(next), ['removed from the merge queue']);
    assert.deepEqual(reasons(await poll(routes, next.state, 3)), []);
  }
});

test('a legacy timestamp silently baselines existing feedback and admits later ids in that second', async () => {
  const at = '2026-12-08T10:00:00Z';
  const old = { id: 11, user: { login: 'reader' }, created_at: at };
  const comments = [old];
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/issues/1/comments': comments };
  const baseline = await poll(routes, { ...start, feedbackSeen: { 'acme/app#1': at } }, 1);
  assert.deepEqual(baseline.feedback, []);
  comments.push({ ...old, id: 12 }, { ...old, id: 13, user: { login: 'me' } }, { ...old, id: 14, user: { login: 'bot' } });
  const next = await poll(routes, baseline.state, 2, { ignoreCommenters: ['bot'] });
  assert.deepEqual(next.feedback.flatMap(group => group.items), [comments[1]]);
});

test('successive hook runs wake on distinct same-second comments even with identical summaries', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'github-feedback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'github.json');
  fs.writeFileSync(file, JSON.stringify({ ...config, folders: { [dir]: 'acme/app' } }));
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh
case "$4" in
  user) echo '[{"login":"me"}]' ;;
  */pulls\\?*) echo '[[${JSON.stringify(pull(1, 'h1'))}]]' ;;
  */issues/1/comments*) echo "$COMMENTS" ;;
  *) echo '[]' ;;
esac
`, { mode: 0o700 });
  const hook = fileURLToPath(new URL('../github-watcher.mjs', import.meta.url));
  const comments = [];
  const createdAt = new Date().toISOString();
  const messages = [1, 2].map(id => {
    comments.push({ id, user: { login: 'reader' }, created_at: createdAt, body: 'Another note' });
    const result = spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ session_id: 's', cwd: dir }),
      encoding: 'utf8',
      cwd: dir,
      timeout: 5000,
      env: {
        PATH: dir + path.delimiter + process.env.PATH, HOME: dir, REPLY_WAITER_STATE_DIR: dir,
        REPLY_WAITER_GITHUB_CONFIG: file, COMMENTS: JSON.stringify([comments]),
      },
    });
    assert.equal(result.status, 2, result.error?.message ?? result.stderr);
    return result.stderr;
  });
  assert.match(messages[0], /new feedback/);
  assert.equal(messages[1], messages[0]);
});

test('an approval wait stays separate from a real failure and cannot turn the head green', async () => {
  const jobs = [
    { name: 'Lint', conclusion: 'failure' },
    { name: 'Build', conclusion: 'action_required', html_url: 'https://example.org/build' },
  ];
  const routes = { 'repos/acme/app/pulls?': [pull(1, 'h1')], 'repos/acme/app/commits/h1/check-runs': jobs };
  const mixed = await poll(routes, start, 1);
  assert.deepEqual(mixed.attention[0].reasons, ['failing checks: Lint', 'waiting for maintainer approval: Build (https://example.org/build)']);
  jobs[0].conclusion = 'success';
  const waiting = await poll(routes, mixed.state, 2);
  assert.deepEqual(kinds(waiting), []);
  jobs[1].conclusion = 'success';
  assert.deepEqual(kinds(await poll(routes, waiting.state, 3)), ['green #1']);
});
