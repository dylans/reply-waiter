import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  attentionFor,
  folderRepo,
  check,
  feedbackSince,
  headlineOf,
  needsReview,
  newCommitsReason,
  pollFailureNotice,
  readConfig,
  repoSlugOf,
  reposForSession,
  sessionRepo,
  summarizeFeedback,
  wakeMessage,
} from '../github-watcher.mjs';

const config = {
  repos: ['acme/app'],
  ignoreAuthors: ['bot-author'],
  ignoreCommenters: ['noisy-bot'],
  pollSeconds: 300,
  watchOwnPullRequests: true,
  watchReviewQueue: true,
};

const pull = (number, author, sha, extra = {}) => ({
  number,
  title: `PR ${number}`,
  user: { login: author },
  head: { sha },
  draft: false,
  ...extra,
});

const fakeGh = routes => apiPath => {
  const route = Object.keys(routes).find(prefix => apiPath.startsWith(prefix));
  return route ? routes[route] : [];
};

test('a config without repos turns the watcher off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-watch-'));
  const file = path.join(dir, 'github.json');
  assert.equal(readConfig(file), null);
  fs.writeFileSync(file, JSON.stringify({ repos: [] }));
  assert.equal(readConfig(file), null);
  fs.writeFileSync(file, JSON.stringify({ repos: ['acme/app'] }));
  assert.equal(readConfig(file).pollSeconds, 300);
});

test('feedback counts other people after the last seen time, oldest first', () => {
  const items = [
    { user: { login: 'me' }, created_at: '2026-12-01T10:05:00Z' },
    { user: { login: 'sam' }, submitted_at: '2026-12-01T10:07:00Z', state: 'APPROVED' },
    { user: { login: 'noisy-bot' }, created_at: '2026-12-01T10:08:00Z' },
    { user: { login: 'ana' }, created_at: '2026-12-01T10:06:00Z', path: 'a.ts' },
    { user: { login: 'ana' }, created_at: '2026-12-01T09:00:00Z' },
  ];
  assert.deepEqual(
    feedbackSince(items, { me: 'me', since: '2026-12-01T10:00:00Z', ignore: ['noisy-bot'] }).map(item => item.user.login),
    ['ana', 'sam'],
  );
});

test('a pull request needs review when it is new or has moved since my review, once per head', () => {
  const base = { me: 'me', ignore: ['bot-author'], myLastReviewedHead: undefined, announcedHead: undefined };
  assert.equal(needsReview(pull(1, 'sam', 'a1'), base), 'new');
  assert.equal(needsReview(pull(1, 'sam', 'a2'), { ...base, myLastReviewedHead: 'a1' }), 'new commits since your review');
  assert.equal(needsReview(pull(1, 'sam', 'a1'), { ...base, myLastReviewedHead: 'a1' }), null);
  assert.equal(needsReview(pull(1, 'sam', 'a1'), { ...base, announcedHead: 'a1' }), null);
  assert.equal(needsReview(pull(1, 'sam', 'a1', { draft: true }), base), null);
  assert.equal(needsReview(pull(1, 'bot-author', 'a1'), base), null);
  assert.equal(needsReview(pull(1, 'me', 'a1'), base), null);
});

test('the first check sets a baseline and reports nothing; later checks report what changed', async () => {
  const pulls = [pull(1, 'me', 'm1'), pull(2, 'sam', 's1')];
  const routes = {
    'repos/acme/app/pulls?': pulls,
    'repos/acme/app/pulls/1/reviews': [{ user: { login: 'sam' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-03T12:00:00Z' }],
    'repos/acme/app/pulls/2/reviews': [],
  };
  const first = await check({ config, gh: fakeGh(routes), me: 'me', state: { feedbackSeen: {}, announcedHeads: {} }, now: () => '2026-12-03T11:00:00Z' });
  assert.deepEqual(first.toReview, []);
  assert.equal(first.feedback.length, 1);
  assert.equal(first.state.announcedHeads['acme/app#2'], 's1');

  const quiet = await check({ config, gh: fakeGh(routes), me: 'me', state: first.state });
  assert.deepEqual([quiet.feedback.length, quiet.toReview.length], [0, 0]);

  routes['repos/acme/app/pulls?'] = [pull(1, 'me', 'm1'), pull(2, 'sam', 's2'), pull(3, 'ana', 'n1')];
  routes['repos/acme/app/pulls/3/reviews'] = [];
  const moved = await check({ config, gh: fakeGh(routes), me: 'me', state: quiet.state });
  assert.deepEqual(
    moved.toReview.map(({ pull: { number }, reason }) => [number, reason]),
    [
      [2, 'new'],
      [3, 'new'],
    ],
  );
});

test('the wake message lists feedback and pull requests to review, or nothing', () => {
  assert.equal(wakeMessage({ feedback: [], toReview: [] }), null);
  const message = wakeMessage({
    feedback: [{ repo: 'acme/app', pull: pull(1, 'me', 'm1'), items: [{ user: { login: 'sam' }, state: 'APPROVED' }] }],
    toReview: [{ repo: 'acme/app', pull: pull(2, 'ana', 'n1'), reason: 'new' }],
  });
  assert.match(message, /#1 PR 1 \(https:\/\/github.com\/acme\/app\/pull\/1\/changes\): sam: approved/);
  assert.match(message, /#2 PR 2 by ana, new/);
});

test('feedback is summed up once per person', () => {
  assert.equal(
    summarizeFeedback([
      { user: { login: 'sam' }, state: 'APPROVED' },
      { user: { login: 'sam' }, state: 'COMMENTED' },
      { user: { login: 'sam' }, path: 'a.ts' },
      { user: { login: 'sam' }, path: 'b.ts' },
      { user: { login: 'bot' } },
    ]),
    'sam: approved, 2 inline, 1 comment; bot: 1 comment',
  );
});

test('the first check still reports pull requests opened or pushed in the last day', async () => {
  const routes = {
    'repos/acme/app/pulls?': [
      pull(4, 'sam', 'r1', { updated_at: '2026-12-01T10:40:00Z' }),
      pull(5, 'ana', 'o1', { updated_at: '2026-11-20T10:00:00Z' }),
    ],
  };
  const first = await check({ config, gh: fakeGh(routes), me: 'me', state: { feedbackSeen: {}, announcedHeads: {} }, now: () => '2026-12-01T11:00:00Z' });
  assert.deepEqual(first.toReview.map(({ pull: { number } }) => number), [4]);
  assert.equal(first.state.announcedHeads['acme/app#5'], 'o1');
});

test('the repository comes from the origin remote, whatever the host or SSH alias', () => {
  assert.equal(repoSlugOf('git@github.com:acme/app.git'), 'acme/app');
  assert.equal(repoSlugOf('git@github-work:acme/app.git'), 'acme/app');
  assert.equal(repoSlugOf('https://github.com/acme/app'), 'acme/app');
  assert.equal(repoSlugOf('https://github.com/acme/app.git/'), 'acme/app');
  assert.equal(repoSlugOf(''), null);
});

test('a session watches only its own repository, and nothing outside the list', () => {
  const repos = ['acme/app', 'acme/site'];
  assert.deepEqual(reposForSession(repos, 'Acme/App'), ['acme/app']);
  assert.deepEqual(reposForSession(repos, 'other/project'), []);
  assert.deepEqual(reposForSession(repos, null), []);
});

test('a directory without a git remote matches no repository', () => {
  const failing = () => {
    throw new Error('not a git repository');
  };
  assert.equal(sessionRepo('/tmp', failing), null);
  assert.equal(
    sessionRepo('/work/app', () => 'git@github.com:acme/app.git\n'),
    'acme/app',
  );
});

test('a pull request needs attention for a merge conflict or a failing check, not for a pending or passing one', () => {
  const runs = [
    { name: 'lint', conclusion: 'success' },
    { name: 'unit', conclusion: 'failure' },
    { name: 'e2e', conclusion: null },
    { name: 'unit', conclusion: 'failure' },
  ];
  assert.deepEqual(attentionFor({ mergeable_state: 'dirty' }, runs), ['merge conflict with the base branch', 'failing checks: unit']);
  assert.deepEqual(attentionFor({ mergeable_state: 'clean' }, [{ name: 'lint', conclusion: 'success' }]), []);
  assert.deepEqual(attentionFor(undefined, []), []);
});

test('my conflicted pull request is reported once per head, and again after a push that still conflicts', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(7, 'me', 'h1')],
    'repos/acme/app/pulls/7': [{ mergeable_state: 'dirty' }],
    'repos/acme/app/commits/h1/check-runs': [{ check_runs: [{ name: 'unit', conclusion: 'success' }] }],
  };
  const start = { feedbackSeen: {}, announcedHeads: {} };
  const first = await check({ config, gh: fakeGh(routes), me: 'me', state: start, now: () => '2026-12-01T11:00:00Z' });
  assert.deepEqual(first.attention.map(({ pull: { number }, reasons }) => [number, reasons]), [[7, ['merge conflict with the base branch']]]);
  const again = await check({ config, gh: fakeGh(routes), me: 'me', state: first.state });
  assert.deepEqual(again.attention, []);
  routes['repos/acme/app/pulls?'] = [pull(7, 'me', 'h2')];
  routes['repos/acme/app/commits/h2/check-runs'] = [{ check_runs: [{ name: 'unit', conclusion: 'failure' }] }];
  const pushed = await check({ config, gh: fakeGh(routes), me: 'me', state: again.state });
  assert.deepEqual(pushed.attention[0].reasons, ['merge conflict with the base branch', 'failing checks: unit']);
});

test('the first check reports feedback on my pull requests from the day before the watcher started', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(8, 'me', 'm8')],
    'repos/acme/app/pulls/8/reviews': [
      { user: { login: 'jo' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-01T08:00:00Z' },
      { user: { login: 'old' }, state: 'COMMENTED', submitted_at: '2026-11-28T08:00:00Z' },
    ],
  };
  const first = await check({ config, gh: fakeGh(routes), me: 'me', state: { feedbackSeen: {}, announcedHeads: {} }, now: () => '2026-12-01T11:00:00Z' });
  assert.deepEqual(first.feedback[0].items.map(item => item.user.login), ['jo']);
});

test('the wake message puts what needs attention first', () => {
  const message = wakeMessage({ feedback: [], toReview: [], attention: [{ repo: 'acme/app', pull: pull(7, 'me', 'h1'), reasons: ['merge conflict with the base branch'] }] });
  assert.match(message, /^GitHub: your pull requests that need attention:\n- #7 PR 7 \(https:\/\/github.com\/acme\/app\/pull\/7\/changes\): merge conflict/);
});

test('an unreviewed pull request is reported again once the reminder window passes', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(9, 'sam', 'h9', { updated_at: '2026-12-01T09:30:00Z' })], 'repos/acme/app/pulls/9/reviews': [] };
  const start = { started: '2026-12-01T09:00:00Z', feedbackSeen: {}, announcedHeads: {} };
  const first = await check({ config: { ...config, remindMinutes: 30 }, gh: fakeGh(routes), me: 'me', state: start, now: () => '2026-12-01T10:00:00Z' });
  assert.deepEqual(first.toReview.map(({ reason }) => reason), ['new']);
  const soon = await check({ config: { ...config, remindMinutes: 30 }, gh: fakeGh(routes), me: 'me', state: first.state, now: () => '2026-12-01T10:20:00Z' });
  assert.deepEqual(soon.toReview, []);
  const later = await check({ config: { ...config, remindMinutes: 30 }, gh: fakeGh(routes), me: 'me', state: soon.state, now: () => '2026-12-01T10:31:00Z' });
  assert.deepEqual(later.toReview.map(({ reason }) => reason), ['new, still not reviewed']);
  routes['repos/acme/app/pulls/9/reviews'] = [{ user: { login: 'me' }, state: 'COMMENTED', commit_id: 'h9' }];
  const reviewed = await check({ config: { ...config, remindMinutes: 30 }, gh: fakeGh(routes), me: 'me', state: later.state, now: () => '2026-12-01T12:00:00Z' });
  assert.deepEqual(reviewed.toReview, []);
});

test('a folder that is not a checkout maps to its repository, the longest match winning', () => {
  const folders = { '/work/gs': 'acme/app', '/work/gs/other': 'acme/other' };
  assert.equal(folderRepo('/work/gs', folders), 'acme/app');
  assert.equal(folderRepo('/work/gs/notes', folders), 'acme/app');
  assert.equal(folderRepo('/work/gs/other/x', folders), 'acme/other');
  assert.equal(folderRepo('/work/gsx', folders), null);
});

test('a pull request marked handled at its head is not reported, and is again after a new push', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(11, 'sam', 'k1', { updated_at: '2026-12-01T10:00:00Z' })], 'repos/acme/app/pulls/11/reviews': [] };
  const state = { started: '2026-12-01T09:00:00Z', feedbackSeen: {}, announcedHeads: {} };
  const handled = { 'acme/app#11': 'k1' };
  const quiet = await check({ config, gh: fakeGh(routes), me: 'me', state, handled, now: () => '2026-12-01T11:00:00Z' });
  assert.deepEqual(quiet.toReview, []);
  routes['repos/acme/app/pulls?'] = [pull(11, 'sam', 'k2', { updated_at: '2026-12-01T11:30:00Z' })];
  const pushed = await check({ config, gh: fakeGh(routes), me: 'me', state: quiet.state, handled, now: () => '2026-12-01T12:00:00Z' });
  assert.deepEqual(pushed.toReview.map(({ pull: { number } }) => number), [11]);
});

test('reminders skip pull requests nobody has touched for a week', async () => {
  const routes = { 'repos/acme/app/pulls?': [pull(12, 'sam', 'o1', { updated_at: '2026-11-01T10:00:00Z' })], 'repos/acme/app/pulls/12/reviews': [] };
  const state = { started: '2026-11-01T09:00:00Z', feedbackSeen: {}, announcedHeads: { 'acme/app#12': 'o1' }, announcedAt: { 'acme/app#12': '2026-11-01T11:00:00Z' } };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state, now: () => '2026-12-01T12:00:00Z' });
  assert.deepEqual(result.toReview, []);
});

test('a review line names the head it reviewed and its summary line', () => {
  const summary = summarizeFeedback([
    {
      user: { login: 'claude-gs' },
      state: 'COMMENTED',
      commit_id: 'd982fc89d2aa',
      body: '## Round 12\n\n### Advisory review\nText first.\n\n`🔴 0 blocking · ⚠️ 2 suggestions · ❓ 0 questions`',
    },
    { user: { login: 'claude-gs' }, path: 'a.md', commit_id: 'd982fc89d2aa', body: 'inline' },
  ]);
  assert.equal(summary, 'claude-gs: 1 inline, 1 comment at d982fc89d2 ("🔴 0 blocking · ⚠️ 2 suggestions · ❓ 0 questions")');
});

test('a headline skips headings, HTML comments and tables, and is cut at 100 characters', () => {
  assert.equal(headlineOf('<!-- x -->\n## Title\n| a | b |\nFirst plain line.'), 'First plain line.');
  assert.equal(headlineOf(''), null);
  assert.equal(headlineOf('x'.repeat(150)).length, 100);
});

test('new commits since my review are described as a merge only, or counted', () => {
  const merge = { sha: 'm', parents: [{}, {}] };
  const fromMain = { sha: 'b', parents: [{}] };
  const change = { sha: 'c', parents: [{}] };
  assert.equal(newCommitsReason([fromMain, merge], [merge], 'main'), 'new commits since your review: only a merge from main');
  assert.equal(newCommitsReason([fromMain, merge, change], [merge, change], 'main'), '1 new commit and a merge from main since your review');
  assert.equal(newCommitsReason([change, { sha: 'd', parents: [{}] }], [change, { sha: 'd' }], 'main'), '2 new commits since your review');
});

test('a dismissed approval and a merge-queue removal on my pull request need attention, once each', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'me', 'm1')],
    'repos/acme/app/issues/1/timeline': [
      { event: 'review_dismissed', created_at: '2026-12-03T14:07:28Z', dismissed_review: { state: 'APPROVED', dismissal_message: 'The head moved past this approval.' } },
      { event: 'removed_from_merge_queue', created_at: '2026-12-03T15:00:00Z' },
      { event: 'committed', created_at: '2026-12-03T15:01:00Z' },
    ],
  };
  const state = { started: '2026-12-03T10:00:00Z', feedbackSeen: {}, announcedHeads: {} };
  const first = await check({ config, gh: fakeGh(routes), me: 'me', state, now: () => '2026-12-03T16:00:00Z' });
  assert.deepEqual(first.attention.map(entry => entry.reasons), [
    ['an approval was dismissed (The head moved past this approval.)', 'removed from the merge queue'],
  ]);
  const again = await check({ config, gh: fakeGh(routes), me: 'me', state: first.state, now: () => '2026-12-03T16:05:00Z' });
  assert.deepEqual(again.attention, []);
});

test('my pull request that leaves the open list is reported as merged or closed, once', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'me', 'm1'), pull(2, 'me', 'm2')],
  };
  const state = { started: '2026-12-03T10:00:00Z', feedbackSeen: {}, announcedHeads: {} };
  const open = await check({ config, gh: fakeGh(routes), me: 'me', state, now: () => '2026-12-03T16:00:00Z' });
  assert.deepEqual(open.closed, []);
  routes['repos/acme/app/pulls?'] = [];
  routes['repos/acme/app/pulls/1'] = [{ state: 'closed', merged_at: '2026-12-03T17:16:39Z' }];
  routes['repos/acme/app/pulls/2'] = [{ state: 'closed', merged_at: null }];
  const gone = await check({ config, gh: fakeGh(routes), me: 'me', state: open.state, now: () => '2026-12-03T17:20:00Z' });
  assert.deepEqual(gone.closed.map(({ pull: { number }, merged }) => [number, merged]), [
    [1, true],
    [2, false],
  ]);
  assert.match(wakeMessage(gone), /your pull requests that closed:\n- #1 PR 1 \(https:\/\/github.com\/acme\/app\/pull\/1\): merged\n- #2 PR 2 .*closed without merging/);
  const later = await check({ config, gh: fakeGh(routes), me: 'me', state: gone.state, now: () => '2026-12-03T17:25:00Z' });
  assert.deepEqual(later.closed, []);
});

test('a teammate pull request that only merged main since my review says so', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(2, 'sam', 's2', { base: { ref: 'main' }, updated_at: '2026-12-03T16:00:00Z' })],
    'repos/acme/app/pulls/2/reviews': [{ user: { login: 'me' }, state: 'APPROVED', commit_id: 's1' }],
    'repos/acme/app/compare/s1...s2': [{ commits: [{ sha: 'main1', parents: [{}] }, { sha: 's2', parents: [{}, {}] }] }],
    'repos/acme/app/compare/main...s2': [{ commits: [{ sha: 's2', parents: [{}, {}] }] }],
  };
  const state = { started: '2026-12-03T10:00:00Z', feedbackSeen: {}, announcedHeads: {} };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state, now: () => '2026-12-03T16:05:00Z' });
  assert.deepEqual(result.toReview.map(({ reason }) => reason), ['new commits since your review: only a merge from main']);
});

test('a run of failed checks is reported once, and again only after a check succeeds', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'poll-failure-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'failing.json');
  const error = new Error('GitHub proxy answered 403');
  const poll = (failure, minute) => pollFailureNotice(file, failure, `2026-01-01T00:0${minute}:00.000Z`);

  assert.deepEqual([poll(error, 0), poll(error, 1)], [null, null]);
  assert.match(poll(error, 2), /every check since 2026-01-01T00:00:00\.000Z has failed \(GitHub proxy answered 403\)/);
  assert.equal(poll(error, 3), null);

  assert.equal(poll(undefined, 4), null);
  assert.deepEqual([poll(error, 5), poll(error, 6)], [null, null]);
  assert.match(poll(error, 7), /since 2026-01-01T00:05/);
});
