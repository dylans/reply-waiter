import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { check, deliver, makeGh, readConfig, wakeMessage } from '../github-watcher.mjs';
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

test('only an explicit opt-in opens review tabs', () => {
  for (const openReviewTabs of [undefined, false, 'true', true]) {
    const settings = readConfig(writeConfig({ repos: ['acme/app'], openReviewTabs }));
    assert.equal(typeof makeGh(settings).openReview === 'function', openReviewTabs === true);
  }
});

test('review tabs follow immediate reviews once per head across polling sessions', async () => {
  const store = routingStore(fs.mkdtempSync(path.join(os.tmpdir(), 'review-tabs-')));
  const calls = [];
  const { openReview } = makeGh({ openReviewTabs: true }, (command, args) => calls.push([command, ...args]));
  const routes = { 'repos/acme/app/pulls?': [pull(7, 'a', { user: { login: 'teammate' }, updated_at: start.started })] };
  const first = await poll(routes, start, 1);
  const send = (result, session, mode) => deliver({
    result, store, session, scope: true, now: result.state.announcedAt['acme/app#7'],
    profile: { overrides: { review: mode } }, openReview,
  });
  send(first, 'one', 'wake');
  const reminder = await poll(routes, first.state, 35);
  assert.equal(send(reminder, 'two', 'wake').toReview.length, 1);
  assert.deepEqual(calls, [['gh', 'pr', 'diff', '7', '--repo', 'acme/app', '--web']]);
  routes['repos/acme/app/pulls?'][0].head.sha = 'b';
  const changed = await poll(routes, reminder.state, 36);
  send(changed, 'three', 'off');
  send(changed, 'four', 'batch');
  assert.equal(calls.length, 1);
  send(changed, 'two', 'wake');
  assert.equal(calls.length, 2);
});

test('a browser failure leaves the review link in the wake message', async () => {
  const store = routingStore(fs.mkdtempSync(path.join(os.tmpdir(), 'review-tabs-')));
  const { openReview } = makeGh({ openReviewTabs: true }, () => {
    throw new Error('no browser');
  });
  const result = await poll({ 'repos/acme/app/pulls?': [pull(8, 'a', { user: { login: 'teammate' } })] }, start, 1);
  const share = deliver({ result, store, session: 'one', scope: true, now: start.started, openReview });
  assert.match(wakeMessage(share), /https:\/\/github.com\/acme\/app\/pull\/8\/changes/);
});
