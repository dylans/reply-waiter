import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { check, deliver, readConfig } from '../github-watcher.mjs';
import { routingStore } from '../github-routing.mjs';
import { digestLines } from '../presets.mjs';
import {
  claimLine,
  claimReview,
  githubEyes,
  gitlabEyes,
  othersClaims,
  parseTarget,
  readClaims,
  releaseReview,
  runReview,
  tokenFor,
} from '../review-claims.mjs';

const gitlabConfig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-gitlab-hosts-')), 'gitlab.json');
fs.writeFileSync(gitlabConfig, JSON.stringify({ projects: [{ host: 'gitlab.example.com' }] }));
process.env.REPLY_WAITER_GITLAB_CONFIG = gitlabConfig;

const now = '2026-12-11T12:00:00Z';
const minutesAgo = minutes => new Date(Date.parse(now) - minutes * 60 * 1000).toISOString();

const githubReaction = (id, login, minutes, extra = {}) => ({
  id,
  content: 'eyes',
  created_at: minutesAgo(minutes),
  user: { login, type: 'User', ...extra },
});

const gitlabAward = (id, username, minutes, extra = {}) => ({
  id,
  name: 'eyes',
  created_at: minutesAgo(minutes),
  user: { username, ...extra },
});

const fakeFetch = routes => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url, body: init.body ? JSON.parse(init.body) : null });
    const route = routes.find(([routeMethod, prefix]) => routeMethod === method && url.startsWith(prefix));
    const [, , status = 200, body = null] = route ?? ['', '', 404, null];
    return { ok: status < 400, status, json: async () => (typeof body === 'function' ? body(url) : body) };
  };
  return { fetchImpl, calls };
};

const pagedOnce = items => url => (/[?&]page=1(&|$)/.test(url) ? items : []);

test('a pull request or merge request URL names its service and place', () => {
  assert.deepEqual(parseTarget('https://github.com/acme/app/pull/12/changes'), { service: 'github', repo: 'acme/app', number: 12 });
  assert.deepEqual(parseTarget('https://gitlab.example.com/acme/tools/app/-/merge_requests/7'), {
    service: 'gitlab',
    host: 'https://gitlab.example.com',
    project: 'acme/tools/app',
    iid: 7,
  });
  assert.equal(parseTarget('https://github.com/acme/app/issues/3'), null);
  assert.equal(parseTarget(''), null);
});

test('only fresh 👀 from other people count, newest per person, oldest first', () => {
  const eyes = [
    ...githubEyes([
      githubReaction(1, 'alex', 30),
      githubReaction(2, 'alex', 10),
      githubReaction(3, 'sam', 90),
      githubReaction(4, 'me', 5),
      githubReaction(5, 'octocat', 20),
      githubReaction(6, 'review-helper[bot]', 5),
      githubReaction(7, 'ci-runner', 5, { type: 'Bot' }),
      githubReaction(8, 'robin', 5 * 60),
      { id: 9, content: '+1', created_at: minutesAgo(1), user: { login: 'kim', type: 'User' } },
    ]),
  ];
  assert.deepEqual(othersClaims(eyes, { me: 'me', author: 'octocat', now, hours: 4 }), [
    { login: 'sam', at: minutesAgo(90) },
    { login: 'alex', at: minutesAgo(10) },
  ]);
  assert.deepEqual(othersClaims(eyes, { me: 'me', now, hours: 1 }).map(claim => claim.login), ['octocat', 'alex']);
});

test('GitLab bots never count as reviewers', () => {
  const eyes = gitlabEyes([gitlabAward(1, 'sam', 10), gitlabAward(2, 'merge-bot', 10, { bot: true }), { id: 3, name: 'thumbsup', user: { username: 'alex' } }]);
  assert.deepEqual(othersClaims(eyes, { me: 'me', now }).map(claim => claim.login), ['sam']);
});

test('the claim line says who started and when', () => {
  assert.equal(claimLine([{ login: 'alex', at: minutesAgo(25) }], now), 'alex started reviewing 25 minutes ago');
  assert.equal(claimLine([{ login: 'sam', at: minutesAgo(130) }, { login: 'alex', at: now }], now), 'sam started reviewing about 2 hours ago, alex started reviewing just now');
});

test('GitHub claims are read from the pull request body, and only my 👀 is released', async () => {
  const target = parseTarget('https://github.com/acme/app/pull/12');
  const base = 'https://api.github.com/repos/acme/app/issues/12/reactions';
  const reactions = [githubReaction(41, 'alex', 15), githubReaction(42, 'me', 3), githubReaction(43, 'me', 2)];
  const { fetchImpl, calls } = fakeFetch([
    ['GET', 'https://api.github.com/user', 200, { login: 'me' }],
    ['GET', 'https://api.github.com/repos/acme/app/pulls/12', 200, { user: { login: 'ana' } }],
    ['GET', base, 200, pagedOnce(reactions)],
    ['DELETE', `${base}/`, 204],
  ]);

  const read = await readClaims(target, { token: 't', fetchImpl, now });
  assert.deepEqual(read, { me: 'me', claims: [{ login: 'alex', at: minutesAgo(15) }] });
  assert.ok(calls.some(call => call.url.includes('content=eyes')));

  assert.equal(await releaseReview(target, { token: 't', fetchImpl }), 'released');
  assert.deepEqual(
    calls.filter(call => call.method === 'DELETE').map(call => call.url),
    [`${base}/42`, `${base}/43`],
  );
});

test('GitHub claim adds 👀 once', async () => {
  const target = parseTarget('https://github.com/acme/app/pull/12');
  const base = 'https://api.github.com/repos/acme/app/issues/12/reactions';
  const fresh = fakeFetch([
    ['GET', 'https://api.github.com/user', 200, { login: 'me' }],
    ['GET', base, 200, pagedOnce([githubReaction(1, 'alex', 5)])],
    ['POST', base, 201, { id: 2 }],
  ]);
  assert.equal(await claimReview(target, { token: 't', fetchImpl: fresh.fetchImpl }), 'claimed');
  assert.deepEqual(fresh.calls.filter(call => call.method === 'POST').map(call => call.body), [{ content: 'eyes' }]);

  const mine = fakeFetch([
    ['GET', 'https://api.github.com/user', 200, { login: 'me' }],
    ['GET', base, 200, pagedOnce([githubReaction(1, 'me', 5)])],
  ]);
  assert.equal(await claimReview(target, { token: 't', fetchImpl: mine.fetchImpl }), 'already claimed by you');
  assert.equal(mine.calls.some(call => call.method === 'POST'), false);
});

test('GitLab claims use the merge request award emoji, and only my 👀 is released', async () => {
  const target = parseTarget('https://gitlab.example.com/acme/tools/app/-/merge_requests/7');
  const base = 'https://gitlab.example.com/api/v4/projects/acme%2Ftools%2Fapp/merge_requests/7/award_emoji';
  const awards = [gitlabAward(51, 'sam', 30), gitlabAward(52, 'me', 1), gitlabAward(53, 'merge-bot', 1, { bot: true })];
  const { fetchImpl, calls } = fakeFetch([
    ['GET', 'https://gitlab.example.com/api/v4/user', 200, { username: 'me' }],
    ['GET', base, 200, pagedOnce(awards)],
    ['POST', base, 201, { id: 54 }],
    ['GET', 'https://gitlab.example.com/api/v4/projects/acme%2Ftools%2Fapp/merge_requests/7', 200, { author: { username: 'ana' } }],
    ['DELETE', `${base}/`, 204],
  ]);

  assert.deepEqual((await readClaims(target, { token: 't', fetchImpl, now })).claims, [{ login: 'sam', at: minutesAgo(30) }]);
  assert.equal(await claimReview(target, { token: 't', fetchImpl }), 'already claimed by you');
  assert.equal(await releaseReview(target, { token: 't', fetchImpl }), 'released');
  assert.deepEqual(calls.filter(call => call.method === 'DELETE').map(call => call.url), [`${base}/52`]);
  assert.ok(calls.every(call => call.method !== 'POST'));

  const empty = fakeFetch([
    ['GET', 'https://gitlab.example.com/api/v4/user', 200, { username: 'me' }],
    ['GET', base, 200, pagedOnce([gitlabAward(51, 'sam', 30)])],
    ['POST', base, 201, { id: 54 }],
  ]);
  assert.equal(await claimReview(target, { token: 't', fetchImpl: empty.fetchImpl }), 'claimed');
  assert.deepEqual(empty.calls.filter(call => call.method === 'POST').map(call => call.body), [{ name: 'eyes' }]);
  assert.equal(await releaseReview(target, { token: 't', fetchImpl: empty.fetchImpl }), 'nothing to release');
});

test('the review command checks, claims and releases, and explains a bad call', async () => {
  const base = 'https://api.github.com/repos/acme/app/issues/12/reactions';
  const { fetchImpl } = fakeFetch([
    ['GET', 'https://api.github.com/user', 200, { login: 'me' }],
    ['GET', base, 200, pagedOnce([githubReaction(1, 'alex', 25)])],
    ['GET', 'https://api.github.com/repos/acme/app/pulls/12', 200, { user: { login: 'ana' } }],
  ]);
  const options = { tokenOf: async () => 't', fetchImpl, now: () => now };
  assert.equal(await runReview(['check', 'https://github.com/acme/app/pull/12'], options), 'alex started reviewing 25 minutes ago');
  assert.equal(await runReview(['check', 'https://github.com/acme/app/pull/12', '--hours', '0.25'], options), 'nobody else is reviewing');
  await assert.rejects(runReview(['look', 'https://github.com/acme/app/pull/12'], options), /usage: reply-waiter review/);
  await assert.rejects(runReview(['check', 'https://example.com/x'], options), /usage: reply-waiter review/);
  await assert.rejects(runReview(['claim', 'https://github.com/acme/app/pull/12'], { ...options, tokenOf: async () => undefined }), /No GitHub token/);
});

test("the review command leaves out the author's own 👀 on both hosts", async () => {
  const github = fakeFetch([
    ['GET', 'https://api.github.com/user', 200, { login: 'me' }],
    ['GET', 'https://api.github.com/repos/acme/app/issues/12/reactions', 200, pagedOnce([githubReaction(1, 'alex', 25), githubReaction(2, 'ana', 5)])],
    ['GET', 'https://api.github.com/repos/acme/app/pulls/12', 200, { user: { login: 'ana' } }],
  ]);
  const options = { tokenOf: async () => 't', now: () => now };
  assert.equal(await runReview(['check', 'https://github.com/acme/app/pull/12'], { ...options, fetchImpl: github.fetchImpl }), 'alex started reviewing 25 minutes ago');

  const base = 'https://gitlab.example.com/api/v4/projects/acme%2Fapp/merge_requests/7';
  const gitlab = fakeFetch([
    ['GET', 'https://gitlab.example.com/api/v4/user', 200, { username: 'me' }],
    ['GET', `${base}/award_emoji`, 200, pagedOnce([gitlabAward(51, 'sam', 30)])],
    ['GET', base, 200, { author: { username: 'sam' } }],
  ]);
  assert.equal(await runReview(['check', 'https://gitlab.example.com/acme/app/-/merge_requests/7'], { ...options, fetchImpl: gitlab.fetchImpl }), 'nobody else is reviewing');
});

test('tokens come from the GitHub account in the config, then the environment, Keychain and the CLI sign-in', async () => {
  const github = parseTarget('https://github.com/acme/app/pull/1');
  const gitlab = parseTarget('https://gitlab.example.com/acme/app/-/merge_requests/1');
  const readers = {
    readKeychain: name => (name === 'reply-waiter-github' ? 'keychain-gh' : name === 'reply-waiter-gitlab' ? 'keychain-gl' : undefined),
    readGlab: host => `glab-${host}`,
    readGh: user => (user ? `gh-${user}` : 'gh-default'),
  };
  assert.equal(await tokenFor(github, { env: { GH_TOKEN: 'env' }, ghUser: 'work', ...readers }), 'gh-work');
  assert.equal(await tokenFor(github, { env: { GH_TOKEN: 'env' }, ...readers }), 'env');
  assert.equal(await tokenFor(github, { env: {}, ...readers }), 'keychain-gh');
  assert.equal(await tokenFor(github, { env: {}, ...readers, readKeychain: () => undefined }), 'gh-default');
  const hosted = parseTarget('https://gitlab.com/acme/app/-/merge_requests/1');
  assert.equal(await tokenFor(hosted, { env: { GITLAB_TOKEN: 'env-gl' }, ...readers }), 'env-gl');
  assert.equal(await tokenFor(hosted, { env: {}, ...readers }), 'keychain-gl');
  assert.equal(await tokenFor(hosted, { env: {}, ...readers, readKeychain: () => undefined }), 'glab-gitlab.com');
  assert.equal(await tokenFor(gitlab, { env: { GITLAB_TOKEN: 'env-gl' }, ...readers }), 'glab-gitlab.example.com');
  assert.equal(await tokenFor(gitlab, { env: { GITLAB_TOKEN: 'env-gl' }, ...readers, readGlab: () => undefined }), 'env-gl');
});

const config = {
  repos: ['acme/app'],
  ignoreAuthors: [],
  ignoreCommenters: [],
  pollSeconds: 300,
  watchOwnPullRequests: true,
  watchReviewQueue: true,
  reviewClaimHours: 4,
};

const pull = (number, author, sha, extra = {}) => ({
  number,
  title: `PR ${number}`,
  user: { login: author },
  head: { sha, ref: `b${number}` },
  draft: false,
  created_at: minutesAgo(60),
  updated_at: minutesAgo(30),
  ...extra,
});

const fakeGh = routes => apiPath => {
  const route = Object.keys(routes).find(prefix => apiPath.startsWith(prefix));
  return route ? routes[route] : [];
};

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'review-claims-'));

const noEvents = () => ({ feedback: [], toReview: [], attention: [], closed: [], updates: [] });

const started = { started: minutesAgo(600), feedbackSeen: {}, announcedHeads: {} };

test('a pull request someone else started reviewing goes to the digest instead of waking', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(2, 'octocat', 's1')],
    'repos/acme/app/pulls/2/reviews': [],
    'repos/acme/app/issues/2/reactions': [githubReaction(7, 'alex', 20), githubReaction(8, 'helper[bot]', 1)],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: () => now });
  assert.deepEqual(result.toReview.map(entry => entry.claimedBy), [[{ login: 'alex', at: minutesAgo(20) }]]);

  const store = routingStore(scratch());
  const own = deliver({ result, store, session: 'a', scope: false, now });
  assert.deepEqual(own.toReview, []);
  assert.deepEqual(digestLines(store.dir, { now }), ['2026-12-11 off: review acme/app#2 (alex started reviewing 20 minutes ago)']);
});

test('a claim older than the window, or only from bots, the author or me, still wakes', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(2, 'octocat', 's1')],
    'repos/acme/app/pulls/2/reviews': [],
    'repos/acme/app/issues/2/reactions': [
      githubReaction(7, 'alex', 5 * 60),
      githubReaction(8, 'helper[bot]', 1),
      githubReaction(9, 'octocat', 1),
      githubReaction(10, 'me', 1),
    ],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: started, now: () => now });
  assert.equal(result.toReview[0].claimedBy, undefined);

  const store = routingStore(scratch());
  const own = deliver({ result, store, session: 'a', scope: false, now });
  assert.deepEqual(own.toReview.map(({ pull: { number } }) => number), [2]);
  assert.deepEqual(digestLines(store.dir, { now }), []);
});

test('the review comes back once the claim expires, as a reminder', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(2, 'octocat', 's1')],
    'repos/acme/app/pulls/2/reviews': [],
    'repos/acme/app/issues/2/reactions': [githubReaction(7, 'alex', 20)],
  };
  const first = await check({ config: { ...config, remindMinutes: 30 }, gh: fakeGh(routes), me: 'me', state: started, now: () => now });
  const store = routingStore(scratch());
  assert.deepEqual(deliver({ result: first, store, session: 'a', scope: false, now }).toReview, []);

  const later = new Date(Date.parse(now) + 5 * 60 * 60 * 1000).toISOString();
  const second = await check({ config: { ...config, remindMinutes: 30 }, gh: fakeGh(routes), me: 'me', state: first.state, now: () => later });
  const own = deliver({ result: second, store, session: 'a', scope: false, now: later });
  assert.deepEqual(own.toReview.map(entry => [entry.pull.number, entry.reason]), [[2, 'new, still not reviewed']]);
});

test('claims never hold back events on my own pull requests', async () => {
  const routes = {
    'repos/acme/app/pulls?': [pull(1, 'me', 'm1')],
    'repos/acme/app/pulls/1/reviews': [{ user: { login: 'alex' }, state: 'CHANGES_REQUESTED', submitted_at: minutesAgo(5) }],
    'repos/acme/app/issues/1/reactions': [githubReaction(7, 'alex', 20)],
  };
  const result = await check({ config, gh: fakeGh(routes), me: 'me', state: { ...started, feedbackSeen: { 'acme/app#1': minutesAgo(60) } }, now: () => now });
  const store = routingStore(scratch());
  const own = deliver({ result: { ...noEvents(), ...result }, store, session: 'a', scope: false, now });
  assert.deepEqual(own.feedback.map(({ pull: { number } }) => number), [1]);
  assert.deepEqual(digestLines(store.dir, { now }), []);
});

test('the claim window comes from the config, four hours by default', () => {
  const dir = scratch();
  const file = path.join(dir, 'github.json');
  fs.writeFileSync(file, JSON.stringify({ repos: ['acme/app'] }));
  assert.equal(readConfig(file).reviewClaimHours, 4);
  fs.writeFileSync(file, JSON.stringify({ repos: ['acme/app'], reviewClaimHours: 2 }));
  assert.equal(readConfig(file).reviewClaimHours, 2);
});
