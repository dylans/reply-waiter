import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { check, deliver, explainReview, readConfig, refreshReviews, watcherConfig, wakeMessage } from '../github-watcher.mjs';
import { errorReporter } from '../error-report.mjs';
import { routingStore } from '../github-routing.mjs';
import { reviewRules } from '../review-policy.mjs';

const repo = 'example/app';
const now = '2026-12-10T12:00:00Z';
const rule = (when, action, name = Object.keys(when).join('-') || 'fallback') => ({ name, when, action });

function fixture(rules) {
  const pull = {
    number: 9,
    head: { sha: 'abc' },
    base: { ref: 'main' },
    title: 'Change',
    user: { login: 'author' },
    labels: [],
    updated_at: now,
    state: 'open',
  };
  const config = { repos: [repo], watchReviewQueue: true, ignoreAuthors: [], reviewRules: reviewRules(rules) };
  const routes = { user: [{ login: 'reader' }], 'pulls/9': [pull] };
  const calls = [];
  const gh = (route) => {
    calls.push(route);
    if (route.includes('/pulls?')) return [pull];
    return routes[route.replace('repos/example/app/', '').split('?')[0]] ?? [];
  };
  const tabs = [];
  const poll = (state = {}) => check({ config, gh, me: 'reader', state, now: () => now, notifyReview: (item) => tabs.push(item) });
  const store = routingStore(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-')));
  const send = (result, profile = null) => deliver({ result, store, session: 's', now, scope: true, profile });
  return { pull, config, routes, gh, calls, poll, tabs, store, send };
}

test('unknown or invalid criteria cannot silently match everything', () => {
  for (const invalid of [
    rule({ lables: ['bot'] }, 'ignore'),
    rule({ authors: [] }, 'queue'),
    rule({}, 'approve'),
    rule({ minLines: -1 }, 'notify'),
  ]) {
    assert.throws(() => reviewRules([invalid]), /reviewRules/);
  }
});

test('ordered rules ignore bots and matching labels without file reads or browser tabs', async () => {
  const { pull, poll, calls, tabs } = fixture([
    rule({ bot: true }, 'ignore'),
    rule({ repos: [repo], labels: ['skip'] }, 'ignore'),
    rule({ onlyPaths: ['docs/**'] }, 'notify'),
  ]);
  pull.requested_reviewers = [{ login: 'reader' }];
  pull.user.type = 'Bot';
  assert.deepEqual((await poll()).toReview, []);
  pull.user.type = 'User';
  pull.labels = [{ name: 'Skip' }];
  assert.deepEqual((await poll()).toReview, []);
  assert.equal(
    calls.some((url) => url.includes('/files')),
    false,
  );
  assert.deepEqual(tabs, []);
});

test('a named team queues a review, direct requests take precedence and notify never asks for a review', async () => {
  const { pull, poll, tabs, send, store } = fixture([
    rule({ requested: 'direct' }, 'notify', 'human'),
    rule({ teams: ['design'] }, 'queue'),
    rule({}, 'ignore'),
  ]);
  pull.requested_teams = [{ slug: 'design' }];
  const first = await poll();
  assert.equal(send(first).toReview.length, 0);
  assert.equal(store.takeBatch('s').toReview.length, 1);
  pull.requested_reviewers = [{ login: 'Reader' }];
  const message = wakeMessage(send(await poll(first.state)));
  assert.match(message, /human/);
  assert.match(message, /abc/);
  assert.doesNotMatch(message, /review the new ones|pull requests to review:/i);
  assert.equal(tabs.length, 1);
});

test('file rules consider every file and renames, and size rules can require human attention', async () => {
  const { poll, routes, pull, send } = fixture([
    rule({ onlyPaths: ['docs/**', '*.md'] }, 'ignore'),
    rule({ minLines: 500, authors: ['author'] }, 'notify'),
    rule({ paths: ['src/**'] }, 'queue'),
  ]);
  Object.assign(pull, { changed_files: 2, additions: 320, deletions: 180 });
  routes['pulls/9/files'] = [{ filename: 'README.md' }, { filename: 'docs/a.md' }];
  assert.equal((await poll()).toReview.length, 0);
  routes['pulls/9/files'][1].previous_filename = 'src/code.js';
  assert.match(wakeMessage(send(await poll())), /notification/i);
  pull.deletions = 0;
  assert.equal(send(await poll()).toReview.length, 0);
});

test('a pending head becomes eligible on green without a push, and profile mute still wins', async () => {
  const { poll, gh, send } = fixture([rule({ ci: 'success' }, 'review'), rule({}, 'ignore')]);
  let state = 'PENDING';
  gh.graphql = () => ({ data: { repository: { object: { statusCheckRollup: { state } } } } });
  const first = await poll();
  assert.deepEqual(first.toReview, []);
  state = 'SUCCESS';
  const green = await poll(first.state);
  assert.equal(green.toReview.length, 1);
  assert.equal(send(green, { overrides: { review: 'off' } }).toReview.length, 0);
  assert.match(wakeMessage(send(green)), /pull requests to review/);
});

test('only merges since a previous review can be ignored', async () => {
  const { poll, routes } = fixture([rule({ mergeOnly: true }, 'ignore')]);
  routes['pulls/9/reviews'] = [{ user: { login: 'reader' }, state: 'COMMENTED', commit_id: 'old' }];
  const commits = [{ sha: 'abc', parents: [{}, {}] }];
  routes['compare/old...abc'] = routes['compare/main...abc'] = [{ commits }];
  assert.deepEqual((await poll()).toReview, []);
  commits[0].parents.pop();
  assert.equal((await poll()).toReview.length, 1);
});

test('explain identifies the matched rule and head without writing or opening a tab', () => {
  const { config, gh, calls, store, tabs } = fixture([rule({ requested: 'none' }, 'queue', 'inbox')]);
  const result = explainReview('https://github.com/example/app/pull/9/changes', { config, gh, profile: null, handled: {} });
  assert.match(result, /example\/app#9@abc queue \(batched\).*inbox.*none/);
  assert.deepEqual(tabs, []);
  assert.deepEqual(fs.readdirSync(store.dir), []);
  assert.deepEqual(calls, [
    'user',
    'repos/example/app/pulls/9',
    'repos/example/app/pulls/9/reviews?per_page=100',
    'repos/example/app/issues/9/reactions?content=eyes&per_page=100',
  ]);
});

test('queued decisions expire when labels or the head change before delivery', async () => {
  const { config, gh, pull, poll, send, store } = fixture([rule({ labels: ['skip'] }, 'ignore'), rule({}, 'queue')]);
  send(await poll());
  const share = store.takeBatch('s');
  const current = () => refreshReviews(structuredClone(share), { gh, config, me: 'reader', handled: {}, now });
  assert.equal((await current()).toReview.length, 1);
  pull.labels = [{ name: 'skip' }];
  assert.equal((await current()).toReview.length, 0);
  pull.labels = [];
  pull.head.sha = 'next';
  assert.equal((await current()).toReview.length, 0);
});

test('a queued review that cannot be checked is kept, and one whose pull request is gone is dropped', async () => {
  const { config, gh, poll, send, store } = fixture([rule({}, 'queue')]);
  send(await poll());
  const [entry] = store.takeBatch('s').toReview;
  const refresh = async message => {
    const kept = [];
    const broken = url => {
      if (message) throw new Error(message);
      return gh(url);
    };
    const share = await refreshReviews({ toReview: [structuredClone(entry)] }, { gh: broken, config, me: 'reader', handled: {}, now, reporter: recordingReporter([]), keep: item => kept.push(item) });
    return { shown: share.toReview.length, kept };
  };
  assert.deepEqual(await refresh('gh: Bad gateway (HTTP 502)'), { shown: 0, kept: [entry] });
  assert.deepEqual(await refresh('gh: Not Found (HTTP 404)'), { shown: 0, kept: [] });
  assert.deepEqual(await refresh(), { shown: 1, kept: [] });
});

test('incomplete file data reports the affected head and preserves both reviews', async () => {
  const { config, gh, pull } = fixture([rule({ authors: ['author'], onlyPaths: ['docs/**'] }, 'ignore')]);
  const errors = [];
  pull.changed_files = 2;
  const other = { ...pull, number: 10, user: { login: 'other' } };
  const result = await check({
    config,
    me: 'reader',
    state: {},
    now: () => now,
    reporter: { reportOnce: (key, error) => errors.push([key, error.message]) },
    gh: (url) => (url.includes('/pulls?') ? [pull, other] : gh(url)),
  });
  assert.deepEqual(
    result.toReview.map((entry) => entry.pull.number),
    [9, 10],
  );
  assert.deepEqual(errors, [['review-policy:example/app#9@abc', 'Incomplete changed-file list']]);
  assert.equal(result.toReview[0].decision.action, 'review');
});

test('no policy preserves an ordinary review wake with no extra API calls', async () => {
  const { poll, calls } = fixture([]);
  const result = await poll();
  assert.match(wakeMessage(result), /review the new ones/);
  assert.equal(result.toReview.length, 1);
  assert.deepEqual(calls, [
    'repos/example/app/pulls?state=open&per_page=100',
    'repos/example/app/pulls/9/reviews?per_page=100',
    'repos/example/app/issues/9/reactions?content=eyes&per_page=100',
  ]);
});

function recordingReporter(events) {
  return errorReporter({
    hook: 'github-watcher',
    env: { REPLY_WAITER_SENTRY_DSN: 'https://key@example.org/123' },
    fetchImpl: async (_, { body }) => {
      events.push(body);
      return { ok: true };
    },
  });
}

test('invalid review rules leave shared config readable and the watcher uses the normal queue', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'invalid-rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'github.json');
  fs.writeFileSync(file, JSON.stringify({ repos: [repo], reviewRules: [rule({ lables: ['skip'] }, 'ignore')] }));
  assert.deepEqual(readConfig(file).repos, [repo]);
  const events = [];
  const config = await watcherConfig(file, null, recordingReporter(events));
  assert.equal(events.length, 1);
  assert.match(events[0], /invalid criterion lables/);
  assert.deepEqual(config.reviewRules, []);
  const result = await check({ config, gh: fixture([]).gh, state: {}, me: 'reader', now: () => now });
  assert.equal(result.toReview.length, 1);
  assert.equal(result.toReview[0].decision, undefined);
});

test('CI failures fall back to review and report once per head across queued and live reads', async () => {
  const { pull, config, gh, send, store, poll } = fixture([rule({ ci: 'success' }, 'queue')]);
  gh.graphql = () => ({ data: { repository: { object: { statusCheckRollup: { state: 'SUCCESS' } } } } });
  send(await poll());
  const events = [];
  const reporter = recordingReporter(events);
  gh.graphql = () => ({ errors: [{ message: 'unavailable' }] });
  const queued = await refreshReviews(store.takeBatch('s'), { gh, config, reporter, me: 'reader', handled: {}, now });
  assert.equal(queued.toReview[0].decision.action, 'review');
  const run = () => check({ config, gh, state: {}, me: 'reader', now: () => now, reporter });
  assert.equal((await run()).toReview[0].decision.action, 'review');
  assert.equal(events.length, 1);
  assert.match(events[0], /CI status unavailable/);
  pull.head.sha = 'next';
  await run();
  assert.equal(events.length, 2);
});

test('unchanged announcements skip policy reads and reminders reuse only the current diff', async () => {
  const { pull, config, gh, calls, routes } = fixture([rule({ minLines: 1, paths: ['src/**'], ci: 'success' }, 'notify')]);
  routes['pulls/9'] = [{ ...pull, changed_files: 1, additions: 1, deletions: 0 }];
  routes['pulls/9/files'] = [{ filename: 'src/app.js' }];
  let checks = 0;
  gh.graphql = () => {
    checks++;
    return { data: { repository: { object: { statusCheckRollup: { state: 'SUCCESS' } } } } };
  };
  const diffCache = new Map();
  const run = (state, time = now) => check({ config, gh, state, diffCache, me: 'reader', now: () => time });
  const reads = () => [
    calls.filter((url) => url.endsWith('/pulls/9')).length,
    calls.filter((url) => url.includes('/files?')).length,
    checks,
  ];
  const first = await run({});
  assert.equal(first.toReview[0].decision.action, 'notify');
  const silent = await run(first.state);
  assert.deepEqual(silent.toReview, []);
  assert.deepEqual(reads(), [1, 1, 1]);
  const later = '2026-12-10T12:31:00Z';
  const reminder = await run(silent.state, later);
  assert.equal(reminder.toReview.length, 1);
  assert.deepEqual(reads(), [1, 1, 2]);
  pull.head.sha = 'next';
  await run(reminder.state, later);
  assert.deepEqual(reads(), [2, 2, 3]);
});
