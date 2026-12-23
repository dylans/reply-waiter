import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { check, deliver, verifyClaim, wakeMessage } from '../github-watcher.mjs';
import { applyClaim, bindPull, movedNotice, pullsIn, recordToolUse, routingStore, toolActions, touchSession, unbindPull } from '../github-routing.mjs';

const config = { repos: ['acme/app'], ignoreAuthors: [], ignoreCommenters: [], watchOwnPullRequests: true, watchReviewQueue: true };

const pull = (number, author, sha, ref, extra = {}) => ({
  number,
  title: `PR ${number}`,
  user: { login: author },
  head: { sha, ref },
  draft: true,
  ...extra,
});

const fakeGh = routes => apiPath => {
  const route = Object.keys(routes).find(prefix => apiPath.startsWith(prefix));
  return route ? routes[route] : [];
};

const review = (who, at) => ({ user: { login: who }, state: 'COMMENTED', submitted_at: at });

const fresh = () => routingStore(fs.mkdtempSync(path.join(os.tmpdir(), 'gh-routing-')));

const clockAt = iso => () => iso;

const tool = (session, command, output, cwd = '/work/app') => ({
  session_id: session,
  cwd,
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout: output },
});

const branches = { '/work/a': 'feat-a', '/work/b': 'feat-b', '/work/c': 'feat-c', '/work/d': 'feat-a' };
const deps = (store, at) => ({ store, now: clockAt(at), branchOf: cwd => branches[cwd] ?? null, repoOf: () => 'acme/app' });

const started = { started: '2026-12-08T09:00:00Z', feedbackSeen: {}, announcedHeads: {} };

const numbers = entries => entries.map(({ pull: { number } }) => number);

test('a pull request URL in command output is read once per pull request', () => {
  assert.deepEqual(pullsIn('https://github.com/acme/app/pull/12\nsee https://github.com/acme/app/pull/12/files and https://github.com/acme/site/pull/3'), [
    { repo: 'acme/app', number: 12 },
    { repo: 'acme/site', number: 3 },
  ]);
  assert.deepEqual(toolActions(tool('a', 'git status', 'https://github.com/acme/app/pull/12')), []);
});

test('two sessions with open pull requests each hear only about the one they opened', async () => {
  const store = fresh();
  recordToolUse(tool('a', 'gh pr create --fill', 'https://github.com/acme/app/pull/1\n', '/work/a'), deps(store, '2026-12-08T10:00:00Z'));
  recordToolUse(tool('b', 'gh pr create --fill', 'https://github.com/acme/app/pull/2\n', '/work/b'), deps(store, '2026-12-08T10:01:00Z'));
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'me', 'h1', 'feat-a'), pull(2, 'me', 'h2', 'feat-b')],
    'repos/acme/app/pulls/1/reviews': [review('sam', '2026-12-08T10:30:00Z')],
    'repos/acme/app/pulls/2/reviews': [review('ana', '2026-12-08T10:31:00Z')],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:40:00Z') });

  const own = deliver({ result, store, session: 'a', scope: false, now: '2026-12-08T10:40:00Z' });

  assert.deepEqual(numbers(own.feedback), [1]);
  assert.deepEqual(numbers(store.takePending('b').feedback), [2]);
  assert.equal(store.takePending('a'), null);
});

test('after a claim, the old session hears only that it moved, and the new one gets the feedback', async () => {
  const store = fresh();
  recordToolUse(tool('a', 'gh pr create --fill', 'https://github.com/acme/app/pull/1\n', '/work/a'), deps(store, '2026-12-08T10:00:00Z'));
  recordToolUse(tool('b', 'node github-watcher.mjs claim acme/app#1', 'claimed acme/app#1\n', '/work/b'), deps(store, '2026-12-08T10:05:00Z'));
  assert.match(wakeMessage(store.takePending('a')), /acme\/app#1 moved to another session \(b\)/);
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'me', 'h1', 'feat-a')],
    'repos/acme/app/pulls/1/reviews': [review('sam', '2026-12-08T10:30:00Z')],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:40:00Z') });

  const own = deliver({ result, store, session: 'a', scope: false, now: '2026-12-08T10:40:00Z' });

  assert.deepEqual(own.feedback, []);
  assert.deepEqual(numbers(store.takePending('b').feedback), [1]);
});

test('a claim command that failed its ownership check claims nothing', () => {
  const store = fresh();
  recordToolUse(tool('b', 'node github-watcher.mjs claim acme/app#5', "acme/app#5 is sam's pull request; only your own can be claimed\n"), deps(store, '2026-12-08T10:05:00Z'));
  assert.deepEqual(store.claims(), {});
  const gh = fakeGh({ 'repos/acme/app/pulls/5': [{ user: { login: 'sam' } }], 'repos/acme/app/pulls/6': [{ user: { login: 'me' } }] });
  assert.match(verifyClaim(gh, 'me', 'acme/app', 5), /only your own can be claimed/);
  assert.equal(verifyClaim(gh, 'me', 'acme/app', 6), null);
});

test('a push from another session on the claimed branch moves the claim and tells the old session', () => {
  const store = fresh();
  recordToolUse(tool('a', 'gh pr create --fill', 'https://github.com/acme/app/pull/1\n', '/work/a'), deps(store, '2026-12-08T10:00:00Z'));
  recordToolUse(tool('d', 'git push origin feat-a', 'Everything up-to-date', '/work/d'), deps(store, '2026-12-08T11:00:00Z'));
  assert.equal(store.claims()['acme/app#1'].session, 'd');
  assert.match(wakeMessage(store.takePending('a')), /acme\/app#1 moved to another session \(d\)/);
});

test('a push moves only the expired Codex claim when two PRs share a branch', () => {
  const store = fresh();
  const at = '2026-12-06T10:00:00Z';
  const first = applyClaim({}, { key: 'acme/app#1', session: 'a', branch: 'feat-a', at });
  const second = applyClaim(first.claims, { key: 'acme/app#2', session: 'b', branch: 'feat-a', at });
  store.saveClaims(second.claims);
  store.saveSessions({ a: { agent: 'codex', seenAt: '2026-12-08T10:00:00Z' }, b: { agent: 'codex', seenAt: at } });

  const moved = recordToolUse(tool('d', 'git push origin feat-a', 'feat-a -> feat-a', '/work/d'), deps(store, '2026-12-08T11:00:00Z'));

  assert.deepEqual(moved, ['acme/app#2']);
  assert.equal(store.claims()['acme/app#1'].session, 'a');
  assert.equal(store.claims()['acme/app#2'].session, 'd');
  assert.equal(store.takePending('a'), null);
  const notices = store.takePending('b').notices.map(({ key, text }) => ({ key, text }));
  assert.deepEqual(notices, [movedNotice('acme/app#2', 'd')]);
});

test('a merged pull request is reported to its claimant once, and its claim ends', async () => {
  const store = fresh();
  recordToolUse(tool('b', 'gh pr create --fill', 'https://github.com/acme/app/pull/2\n', '/work/b'), deps(store, '2026-12-08T10:00:00Z'));
  const routes = { 'repos/acme/app/pulls?': [pull(2, 'me', 'h2', 'feat-b')] };
  const open = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:10:00Z') });
  deliver({ result: open, store, session: 'a', scope: false, now: '2026-12-08T10:10:00Z' });
  routes['repos/acme/app/pulls?'] = [];
  routes['repos/acme/app/pulls/2'] = [{ state: 'closed', merged_at: '2026-12-08T10:20:00Z' }];
  const merged = await check({ config, gh: fakeGh(routes), me: 'me', state: open.state, now: clockAt('2026-12-08T10:25:00Z') });

  const own = deliver({ result: merged, store, session: 'a', scope: false, now: '2026-12-08T10:25:00Z' });

  assert.deepEqual(own.closed, []);
  assert.deepEqual(store.takePending('b').closed.map(({ merged: wasMerged }) => wasMerged), [true]);
  assert.equal(store.claims()['acme/app#2'], undefined);
});

test('a claim from a session idle for more than a day falls back to the starting session', async () => {
  const store = fresh();
  recordToolUse(tool('b', 'gh pr create --fill', 'https://github.com/acme/app/pull/2\n', '/work/b'), deps(store, '2026-12-06T10:00:00Z'));
  const routes = {
    'repos/acme/app/pulls?': [pull(2, 'me', 'h2', 'feat-b')],
    'repos/acme/app/pulls/2/reviews': [review('ana', '2026-12-08T10:31:00Z')],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:40:00Z') });

  const own = deliver({ result, store, session: 'a', scope: false, now: '2026-12-08T10:40:00Z' });

  assert.deepEqual(numbers(own.feedback), [2]);
  assert.equal(store.takePending('b'), null);
});

test('with scope on, a session hears about the pull request on its branch and not an unrelated one', async () => {
  const store = fresh();
  store.saveSessions(touchSession({}, 'c', { at: '2026-12-08T10:00:00Z', repo: 'acme/app', branch: 'feat-c' }));
  const routes = {
    'repos/acme/app/pulls?': [pull(3, 'me', 'h3', 'feat-c'), pull(4, 'me', 'h4', 'other')],
    'repos/acme/app/pulls/3/reviews': [review('sam', '2026-12-08T10:30:00Z')],
    'repos/acme/app/pulls/4/reviews': [review('ana', '2026-12-08T10:31:00Z')],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:40:00Z') });

  const own = deliver({ result, store, session: 'a', scope: true, now: '2026-12-08T10:40:00Z' });

  assert.deepEqual(numbers(store.takePending('c').feedback), [3]);
  assert.deepEqual(numbers(own.feedback), [4]);
});

test('with scope off, an unclaimed pull request on a session branch still goes to the starting session', async () => {
  const store = fresh();
  store.saveSessions(touchSession({}, 'c', { at: '2026-12-08T10:00:00Z', repo: 'acme/app', branch: 'feat-c' }));
  const routes = {
    'repos/acme/app/pulls?': [pull(3, 'me', 'h3', 'feat-c')],
    'repos/acme/app/pulls/3/reviews': [review('sam', '2026-12-08T10:30:00Z')],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:40:00Z') });

  const own = deliver({ result, store, session: 'a', scope: false, now: '2026-12-08T10:40:00Z' });

  assert.deepEqual(numbers(own.feedback), [3]);
  assert.equal(store.takePending('c'), null);
});

test('with scope on, a pull request a session commented on wakes that session', async () => {
  const store = fresh();
  recordToolUse(tool('e', 'gh pr comment 7 --body done', 'https://github.com/acme/app/pull/7#issuecomment-1\n', '/work/e'), deps(store, '2026-12-08T10:00:00Z'));
  const routes = {
    'repos/acme/app/pulls?': [pull(7, 'me', 'h7', 'feat-z')],
    'repos/acme/app/pulls/7/reviews': [review('sam', '2026-12-08T10:30:00Z')],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:40:00Z') });

  deliver({ result, store, session: 'a', scope: true, now: '2026-12-08T10:40:00Z' });

  assert.deepEqual(numbers(store.takePending('e').feedback), [7]);
});

test('with scope on, a closed pull request waits for the end of the turn instead of waking', async () => {
  const store = fresh();
  const routes = { 'repos/acme/app/pulls?': [pull(8, 'me', 'h8', 'feat-y')] };
  const open = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:10:00Z') });
  deliver({ result: open, store, session: 'a', scope: true, now: '2026-12-08T10:10:00Z' });
  routes['repos/acme/app/pulls?'] = [];
  routes['repos/acme/app/pulls/8'] = [{ state: 'closed', merged_at: '2026-12-08T10:20:00Z' }];
  const merged = await check({ config, gh: fakeGh(routes), me: 'me', state: open.state, now: clockAt('2026-12-08T10:25:00Z') });

  const own = deliver({ result: merged, store, session: 'a', scope: true, now: '2026-12-08T10:25:00Z' });

  assert.deepEqual(own.closed, []);
  assert.deepEqual(numbers(store.takeBatch('a').closed), [8]);
});

test('teammate pull requests to review always go to the starting session', async () => {
  const store = fresh();
  store.saveSessions(touchSession({}, 'c', { at: '2026-12-08T10:00:00Z', repo: 'acme/app', branch: 'feat-c' }));
  const routes = {
    'repos/acme/app/pulls?': [pull(9, 'sam', 's9', 'feat-c', { draft: false, updated_at: '2026-12-08T10:30:00Z' })],
    'repos/acme/app/pulls/9/reviews': [],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: clockAt('2026-12-08T10:40:00Z') });

  const own = deliver({ result, store, session: 'a', scope: true, now: '2026-12-08T10:40:00Z' });

  assert.deepEqual(numbers(own.toReview), [9]);
  assert.equal(store.takePending('c'), null);
});

test('claims, comments and bound pull requests match the configured repository in any letter case', () => {
  const store = fresh();
  const at = '2026-12-08T10:00:00Z';
  store.saveSessions(touchSession(touchSession({}, 'a', { at }), 'b', { at, commented: ['Acme/App#2'] }));
  fs.writeFileSync(store.claimsFile, JSON.stringify({
    'Acme/App#1': { session: 'b', branch: 'feat-b', at },
    'acme/app#1': { session: 'a', branch: 'feat-a', at: '2026-12-08T09:00:00Z' },
  }));
  const entry = number => ({ repo: 'acme/App', pull: pull(number, 'me', `h${number}`, 'other'), items: [] });
  const send = (fields, now = at) => {
    deliver({ result: { feedback: [], toReview: [], attention: [], closed: [], ...fields }, store, session: 'a', scope: true, now });
    return store.takePending('b');
  };
  assert.deepEqual(numbers(send({ feedback: [entry(1), entry(2)] }).feedback), [1, 2]);
  recordToolUse({ session_id: 'b', tool_input: { command: 'gh pr create' }, tool_response: { stdout: 'https://github.com/ACME/app/pull/3' } }, deps(store, at));
  assert.deepEqual(numbers(send({ feedback: [entry(3)] }).feedback), [3]);
  bindPull(store, 'ACME/app#3', '2026-12-08T11:00:00Z');
  assert.equal(send({ feedback: [entry(3)] }), null);
  unbindPull(store, 'acme/APP#3');
  assert.deepEqual(numbers(send({ feedback: [entry(3)] }).feedback), [3]);
  send({ closed: [entry(1), entry(3)] });
  assert.deepEqual(store.claims(), {});
});

test('only a publish script being run claims the pull requests it prints', () => {
  const actions = command => toolActions({ tool_input: { command }, tool_response: { stdout: 'https://github.com/acme/app/pull/3' } }).map(({ kind }) => kind);
  for (const command of [
    'node scripts/publish.mjs', 'cd /work && ./publish.sh --draft', 'npm run publish:docs', 'yarn docs:publish',
    'DRAFT=1 bash "tools/publish-pr.sh"', 'make publish', '/opt/bin/publish-pr',
  ]) assert.deepEqual(actions(command), ['claim'], command);
  for (const command of [
    'cat docs/publish.md', 'gh pr list --search publish', 'grep -rn publish .', 'git log --grep=publish', 'node build.mjs publish.md', 'ls publish',
  ]) assert.deepEqual(actions(command), [], command);
});

const noEvents = () => ({ feedback: [], toReview: [], attention: [], closed: [] });

const event = (number, ref, extra = {}) => ({ repo: 'acme/app', pull: pull(number, 'me', `h${number}`, ref), ...extra });

const at = minutes => new Date(Date.parse('2026-12-08T10:00:00Z') + minutes * 60 * 1000).toISOString();

test('an item routed to a session that leaves it unread for 30 minutes is taken over by the starting session', () => {
  const store = fresh();
  recordToolUse(tool('b', 'gh pr create --fill', 'https://github.com/acme/app/pull/1\n', '/work/b'), deps(store, at(0)));
  deliver({ result: { ...noEvents(), feedback: [event(1, 'feat-b', { items: [review('sam', at(1))] })] }, store, session: 'a', scope: false, now: at(1) });

  const early = deliver({ result: noEvents(), store, session: 'a', scope: false, now: at(20) });
  const late = deliver({ result: noEvents(), store, session: 'a', scope: false, now: at(32) });

  assert.deepEqual(early.feedback, []);
  assert.deepEqual(numbers(late.feedback), [1]);
  assert.equal(store.takePending('b'), null);
});

test('an item routed to a session that stops being live is taken over at once', () => {
  const store = fresh();
  recordToolUse(tool('b', 'gh pr create --fill', 'https://github.com/acme/app/pull/1\n', '/work/b'), deps(store, '2026-12-07T10:02:00Z'));
  deliver({ result: { ...noEvents(), feedback: [event(1, 'feat-b', { items: [review('sam', at(0))] })] }, store, session: 'a', scope: false, now: at(0) });

  const own = deliver({ result: noEvents(), store, session: 'a', scope: false, now: at(3) });

  assert.deepEqual(numbers(own.feedback), [1]);
});

test('a closure held for the end of a turn is delivered after 30 minutes when the turn never ends', () => {
  const store = fresh();
  const held = deliver({ result: { ...noEvents(), closed: [event(5, 'feat-q', { merged: true })] }, store, session: 'a', scope: true, now: at(0) });
  const later = deliver({ result: noEvents(), store, session: 'a', scope: true, now: at(31) });
  assert.deepEqual(held.closed, []);
  assert.deepEqual(numbers(later.closed), [5]);
});

test('with scope on, the starting session is told in one line what it sent to another session', () => {
  const store = fresh();
  store.saveSessions(touchSession({}, 'c', { at: at(0), repo: 'acme/app', branch: 'feat-c' }));
  deliver({
    result: { ...noEvents(), feedback: [event(3, 'feat-c', { items: [review('sam', at(1))] })], attention: [event(3, 'feat-c', { reasons: ['failing checks: unit'] })] },
    store,
    session: 'a',
    scope: true,
    now: at(1),
  });
  assert.deepEqual(store.takeBatch('a').notices.map(({ text }) => text), ['acme/app#3 sent to session c']);
});

function forwardReview(store, sessions) {
  store.saveSessions({ ...sessions, starter: { agent: 'codex', seenAt: at(2), repo: 'acme/app' } });
  deliver({
    result: { ...noEvents(), toReview: [event(9, 'feature', { reason: 'new' })] },
    store,
    session: 'starter',
    scope: true,
    now: at(2),
  });
}

test('a review-only handoff names its pull request in the starting session', () => {
  const store = fresh();
  forwardReview(store, { reviewer: { agent: 'claude', seenAt: at(1), repo: 'acme/app' } });
  assert.deepEqual(store.takeBatch('starter').notices.map(({ text }) => text), ['acme/app#9 sent to session reviewer']);
});

test('an unowned review goes to the most recently active eligible session for that repo', () => {
  const store = fresh();
  forwardReview(store, {
    older: { seenAt: at(-1100), repo: 'acme/app' },
    reviewer: { agent: 'claude', seenAt: at(1), repo: 'Acme/App' },
    other: { agent: 'claude', seenAt: at(2), repo: 'acme/another' },
  });
  assert.equal(store.takePending('older'), null);
  assert.deepEqual(numbers(store.takePending('reviewer').toReview), [9]);
});

test('every event in a mixed batch reaches exactly one session within 30 minutes', () => {
  const store = fresh();
  recordToolUse(tool('b', 'gh pr create --fill', 'https://github.com/acme/app/pull/1\n', '/work/b'), deps(store, at(0)));
  store.saveSessions(touchSession(store.sessions(), 'c', { at: at(0), repo: 'acme/app', branch: 'feat-c' }));
  const result = {
    feedback: [event(1, 'feat-b', { items: [review('sam', at(1))] }), event(2, 'feat-z', { items: [review('ana', at(1))] }), event(3, 'feat-c', { items: [review('jo', at(1))] })],
    attention: [event(1, 'feat-b', { reasons: ['failing checks: unit'] }), event(3, 'feat-c', { reasons: ['merge conflict with the base branch'] })],
    closed: [event(5, 'feat-q', { merged: true }), event(6, 'feat-c', { merged: false })],
    toReview: [{ repo: 'acme/app', pull: pull(9, 'sam', 's9', 'feat-c'), reason: 'new' }],
  };
  const identity = share =>
    ['feedback', 'attention', 'closed', 'toReview'].flatMap(field => (share?.[field] ?? []).map(({ repo, pull: { number } }) => `${field}:${repo}#${number}`));
  const delivered = [
    ...identity(deliver({ result, store, session: 'a', scope: true, now: at(2) })),
    ...identity(store.takePending('b')),
    ...identity(deliver({ result: noEvents(), store, session: 'a', scope: true, now: at(33) })),
  ];
  assert.deepEqual([...delivered].sort(), identity(result).sort());
});
