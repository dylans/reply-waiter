import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digestLines } from '../presets.mjs';
import { check, deliver, dryRun, gitlabStore, hostToken, isMine, projectEvents, readConfig, routeEvents, wakeMessage } from '../gitlab-watcher.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gitlab-watcher-'));

const allOn = { opened: true, ready: true, issue: true, comment: true, review: true, pipeline: true };
const project = { host: 'gitlab.com', project: 'acme/web', folder: '/work/web', repo: null, mineOnly: false };
const base = 'https://gitlab.com/api/v4/projects/acme%2Fweb';
const since = '2026-12-14T10:00:00.000Z';
const now = '2026-12-14T10:05:00.000Z';
const before = '2026-12-14T09:00:00Z';
const fresh = '2026-12-14T10:02:00Z';

const request = (iid, overrides = {}) => ({
  iid,
  title: `Change ${iid}`,
  web_url: `https://gitlab.com/acme/web/-/merge_requests/${iid}`,
  author: { username: 'sam' },
  assignees: [],
  reviewers: [],
  draft: false,
  created_at: before,
  ...overrides,
});

const note = (id, overrides = {}) => ({ id, body: 'Looks good', system: false, author: { username: 'sam' }, created_at: fresh, ...overrides });

const api = ({ requests = [], issues = [], notes = {}, pipelines = {} }) => {
  const calls = [];
  const get = async url => {
    calls.push(url);
    const pathOnly = url.split('?')[0];
    if (pathOnly === `${base}/merge_requests`) return requests;
    if (pathOnly === `${base}/issues`) return issues;
    const notesMatch = /merge_requests\/(\d+)\/notes$/.exec(pathOnly);
    if (notesMatch) {
      const query = new URL(url).searchParams;
      const first = (Number(query.get('page') ?? 1) - 1) * 100;
      const all = notes[notesMatch[1]] ?? [];
      return (query.get('sort') === 'desc' ? all.toReversed() : all).slice(first, first + 100);
    }
    const pipesMatch = /merge_requests\/(\d+)\/pipelines$/.exec(pathOnly);
    if (pipesMatch) return pipelines[pipesMatch[1]] ?? [];
    throw new Error(`unexpected ${url}`);
  };
  return { get, calls };
};

const run = (data, state, overrides = {}) => projectEvents({ project, get: data && api(data).get, me: 'me', state, events: allOn, now, ...overrides });

const kinds = result => result.events.map(event => `${event.kind} ${event.ref}`);

test('readConfig keeps projects with a folder, expands ~ and reads the mine-only switch', () => {
  const file = path.join(scratch(), 'gitlab.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      projects: [
        { project: 'acme/web', folder: '~/code/web' },
        { host: 'https://gitlab.example.com/', project: 'acme/api', folder: '/srv/api', mineOnly: true },
        { project: 'acme/nowhere' },
      ],
      events: { issue: false },
    }),
  );
  const config = readConfig(file, '/home/me');
  assert.deepEqual(config.projects, [
    { host: 'gitlab.com', project: 'acme/web', folder: '/home/me/code/web', repo: null, mineOnly: false },
    { host: 'gitlab.example.com', project: 'acme/api', folder: '/srv/api', repo: null, mineOnly: true },
  ]);
  assert.equal(config.events.issue, false);
  assert.equal(config.events.pipeline, true);
  assert.equal(readConfig(path.join(scratch(), 'missing.json')), null);
});

test('the first look only remembers what is open, so an existing backlog never wakes anyone', async () => {
  const result = await run(
    { requests: [request(1, { created_at: fresh }), request(2, { author: { username: 'me' } })], issues: [{ iid: 7, created_at: fresh, author: { username: 'sam' } }], notes: { 1: [note(11)] }, pipelines: { 2: [{ id: 90, status: 'failed' }] } },
    undefined,
  );
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.state.requests['1'].notes, [11]);
  assert.equal(result.state.requests['2'].failedPipeline, 90);
  assert.deepEqual(result.state.issues, ['7']);
});

test('a new merge request wakes; a draft waits until it is marked ready; my own never wakes', async () => {
  const state = { since, requests: {}, issues: [] };
  const first = await run(
    { requests: [request(3, { created_at: fresh }), request(4, { created_at: fresh, draft: true }), request(5, { created_at: fresh, author: { username: 'me' } })] },
    state,
  );
  assert.deepEqual(kinds(first), ['opened !3']);
  const second = await run(
    { requests: [request(4, { created_at: fresh, draft: false })], notes: { 4: [note(41, { system: true, body: 'marked this merge request as **ready**' })] } },
    first.state,
  );
  assert.deepEqual(kinds(second), ['ready !4']);
});

test('comments and reviews from others wake once; system noise and my own notes do not', async () => {
  const state = { since, requests: { 6: { notes: [60], failedPipeline: null } }, issues: [] };
  const data = {
    requests: [request(6)],
    notes: {
      6: [
        note(60),
        note(61, { body: 'Can this handle an empty list?\nMore detail' }),
        note(62, { system: true, body: 'approved this merge request' }),
        note(63, { system: true, body: 'added 1 commit' }),
        note(64, { author: { username: 'me' } }),
        note(65, { system: true, body: 'requested review from @me' }),
        note(66, { system: true, body: 'requested review from @ana' }),
      ],
    },
  };
  const result = await run(data, state);
  assert.deepEqual(kinds(result), ['comment !6', 'review !6', 'review !6']);
  assert.match(result.events[0].detail, /^sam: Can this handle an empty list\?$/);
  assert.deepEqual(kinds(await run(data, result.state)), []);
});

const many = (count, first, created_at) => Array.from({ length: count }, (_, index) => note(first + index, { created_at, body: `Note ${first + index}` }));

test('new comments on a merge request with more than 100 notes are raised once, across pages', async () => {
  const old = many(110, 1, before);
  const first = await run({ requests: [request(6)], notes: { 6: old } }, undefined);
  const added = many(150, 1000, fresh);
  const data = { requests: [request(6)], notes: { 6: [...old, ...added] } };
  const second = await run(data, first.state);
  assert.deepEqual(second.events.map(event => event.detail), added.map(({ body }) => `sam: ${body}`));
  assert.deepEqual(kinds(await run(data, JSON.parse(JSON.stringify(second.state)))), []);
});

test('state saved from the oldest 100 notes raises only what is newer than the last look', async () => {
  const old = many(260, 1, before);
  const saved = { since, requests: { 6: { notes: old.slice(0, 100).map(({ id }) => id), failedPipeline: null } }, issues: [] };
  const source = api({ requests: [request(6)], notes: { 6: [...old, note(999)] } });
  const result = await run(null, saved, { get: source.get });
  assert.deepEqual(result.events.map(event => event.detail), ['sam: Looks good']);
  assert.equal(source.calls.filter(url => url.includes('/notes?')).length, 1);
});

test('one merge request that cannot be read leaves the others alone and catches up later', async () => {
  const errors = [];
  const saved = (await run({ requests: [request(6), request(7)], notes: { 6: [note(60, { created_at: before })], 7: [] } }, undefined)).state;
  const data = { requests: [request(6), request(7)], notes: { 6: [note(60, { created_at: before }), note(61, { body: 'Missed' })], 7: [note(70)] } };
  const broken = api(data);
  const poll = (get, state, at) => run(null, JSON.parse(JSON.stringify(state)), { get, now: at, onError: (error, _, key) => errors.push([key, error.message]) });
  const refused = url => (url.includes('/6/notes') ? Promise.reject(new Error('GitLab answered 500')) : broken.get(url));
  const first = await poll(refused, saved, '2026-12-14T10:05:00Z');
  assert.deepEqual(kinds(first), ['comment !7']);
  assert.deepEqual(errors, [['request:6', 'GitLab answered 500']]);
  const second = await poll(refused, first.state, '2026-12-14T10:10:00Z');
  assert.deepEqual(kinds(second), []);
  const third = await poll(refused, second.state, '2026-12-14T10:15:00Z');
  assert.deepEqual(kinds(third), ['pipeline !6']);
  assert.match(wakeMessage(third.events), /unavailable: could not be read in 3 checks in a row \(GitLab answered 500\)/);
  assert.deepEqual(kinds(await poll(refused, third.state, '2026-12-14T10:20:00Z')), []);
  const recovered = await poll(async url => {
    if (url.includes('/merge_requests?')) return [];
    if (/merge_requests\/6$/.test(url)) return { ...request(6), state: 'opened' };
    return broken.get(url);
  }, third.state, '2026-12-14T10:25:00Z');
  assert.deepEqual(recovered.events.map(event => event.detail), ['sam: Missed']);
  assert.equal(recovered.state.requests[6].unread, undefined);
});

test('a new merge request that could not be read at first is still announced', async () => {
  const data = { requests: [request(9, { created_at: fresh })], notes: { 9: [note(90)] } };
  const failed = await run(null, { since, requests: {}, issues: [] }, { get: url => (url.includes('/notes') ? Promise.reject(new Error('GitLab answered 502')) : api(data).get(url)) });
  const next = await run(data, failed.state, { now: '2026-12-14T10:10:00.000Z' });
  assert.deepEqual(kinds(next), ['opened !9', 'comment !9']);
});

test('an old merge request newly in view only raises notes written since the last look', async () => {
  const result = await run({ requests: [request(8)], notes: { 8: [note(80, { created_at: before }), note(81)] } }, { since, requests: {}, issues: [] });
  assert.deepEqual(result.events.map(event => event.detail), ['sam: Looks good']);
});

test('a failed pipeline wakes only on my merge requests, once per pipeline', async () => {
  const state = { since, requests: { 9: { notes: [], failedPipeline: null }, 10: { notes: [], failedPipeline: null } }, issues: [] };
  const data = {
    requests: [request(9, { author: { username: 'me' } }), request(10)],
    pipelines: { 9: [{ id: 91, status: 'failed', ref: 'feature' }], 10: [{ id: 101, status: 'failed' }] },
  };
  const first = await run(data, state);
  assert.deepEqual(kinds(first), ['pipeline !9']);
  assert.deepEqual(kinds(await run(data, first.state)), []);
  const next = await run({ ...data, pipelines: { 9: [{ id: 92, status: 'failed' }] } }, first.state);
  assert.deepEqual(kinds(next), ['pipeline !9']);
  const recorder = api(data);
  await projectEvents({ project, get: recorder.get, me: 'me', state, events: allOn, now });
  const { calls } = recorder;
  assert.ok(calls.some(url => url.includes('/merge_requests/9/pipelines')));
  assert.ok(!calls.some(url => url.includes('/merge_requests/10/pipelines')));
});

test('new issues wake once, not my own and not old ones', async () => {
  const state = { since, requests: {}, issues: ['1'] };
  const data = {
    issues: [
      { iid: 1, created_at: fresh, author: { username: 'sam' } },
      { iid: 2, created_at: fresh, title: 'Broken link', author: { username: 'sam' }, web_url: 'https://gitlab.com/acme/web/-/issues/2' },
      { iid: 3, created_at: fresh, author: { username: 'me' } },
      { iid: 4, created_at: before, author: { username: 'sam' } },
    ],
  };
  const result = await run(data, state);
  assert.deepEqual(kinds(result), ['issue #2']);
  assert.deepEqual(kinds(await run(data, result.state)), []);
});

test('a mine-only project wakes only for merge requests I wrote, am assigned or am asked to review', async () => {
  const mineOnly = { ...project, mineOnly: true };
  const state = { since, requests: {}, issues: [] };
  const data = {
    requests: [
      request(20, { created_at: fresh }),
      request(21, { created_at: fresh, assignees: [{ username: 'me' }] }),
      request(22, { created_at: fresh, reviewers: [{ username: 'me' }] }),
      request(23, { author: { username: 'me' } }),
    ],
    issues: [
      { iid: 30, created_at: fresh, author: { username: 'sam' } },
      { iid: 31, created_at: fresh, author: { username: 'sam' }, assignees: [{ username: 'me' }] },
    ],
    notes: { 20: [note(200)], 23: [note(230)] },
  };
  const result = await projectEvents({ project: mineOnly, get: api(data).get, me: 'me', state, events: allOn, now });
  assert.deepEqual(kinds(result), ['opened !21', 'opened !22', 'comment !23', 'issue #31']);
  assert.equal(isMine(request(1, { reviewers: [{ username: 'me' }] }), 'me'), true);
  assert.equal(isMine(request(1), 'me'), false);
});

test('switched-off kinds stay quiet', async () => {
  const result = await projectEvents({
    project,
    get: api({ requests: [request(40, { created_at: fresh })] }).get,
    me: 'me',
    state: { since, requests: {}, issues: [] },
    events: { ...allOn, opened: false },
    now,
  });
  assert.deepEqual(result.events, []);
});

const live = '2026-12-14T10:05:00Z';
const config = { projects: [project, { ...project, project: 'acme/api', folder: '/work/api' }], events: allOn, pollSeconds: 120 };
const event = (kind, projectName = 'acme/web') => ({ kind, project: `gitlab.com/${projectName}`, ref: '!1', title: 'Change', url: `https://gitlab.com/${projectName}/-/merge_requests/1`, detail: 'opened by sam' });

test('each event goes to the newest live session inside its project folder, or to the digest', () => {
  const sessions = { web: { seenAt: live, cwd: '/work/web/src' }, other: { seenAt: live, cwd: '/work/webapp' } };
  const { routed, unrouted } = routeEvents({ events: [event('opened'), event('opened', 'acme/api')], projects: config.projects, sessions, now: live });
  assert.deepEqual([...routed.keys()], ['web']);
  assert.equal(unrouted.length, 1);
});

test('deliver wakes this session for its own, leaves others theirs, and digests what has no session', () => {
  const store = gitlabStore(scratch());
  store.saveSessions({ web: { seenAt: live, cwd: '/work/web' }, idle: { seenAt: live, cwd: '/home/me' } });
  const own = deliver({ events: [event('comment'), event('pipeline', 'acme/api')], config, store, session: 'web', profile: null, now: live });
  assert.deepEqual(own.map(item => item.kind), ['comment']);
  assert.deepEqual(digestLines(store.dir, { now: live }), ['2026-12-14 off: attention https://gitlab.com/acme/api/-/merge_requests/1 (gitlab.com/acme/api !1: pipeline failed)']);
  const elsewhere = deliver({ events: [event('opened')], config, store, session: 'idle', profile: null, now: live });
  assert.deepEqual(elsewhere, []);
  assert.deepEqual(store.box.take('pending', 'web').events.map(item => item.kind), ['opened']);
});

test('a profile can batch or switch off a kind', () => {
  const store = gitlabStore(scratch());
  store.saveSessions({ web: { seenAt: live, cwd: '/work/web' } });
  const profile = { preset: 'engineer', overrides: { opened: 'off', feedback: 'batch' } };
  assert.deepEqual(deliver({ events: [event('opened'), event('comment')], config, store, session: 'web', profile, now: live }), []);
  assert.match(digestLines(store.dir, { now: live })[0], /off: opened/);
  const later = new Date(Date.parse(live) + 31 * 60 * 1000).toISOString();
  assert.deepEqual(deliver({ events: [], config, store, session: 'web', profile, now: later }).map(item => item.kind), ['comment']);
});

test('check reads each host once for who I am, and reports refused projects and missing tokens', async () => {
  const urls = [];
  const fetchImpl = async (url, options) => {
    urls.push(url);
    assert.equal(options.headers.authorization, 'Bearer glpat-test');
    if (url.endsWith('/api/v4/user')) return { ok: true, json: async () => ({ username: 'me' }) };
    if (url.includes('acme%2Fapi')) return { ok: false, status: 404 };
    if (url.includes('/merge_requests?')) return { ok: true, json: async () => [request(80, { created_at: fresh })] };
    return { ok: true, json: async () => [] };
  };
  const errors = [];
  const result = await check({
    config: { ...config, ignoreAuthors: ['sam'], projects: [...config.projects, { ...project, host: 'gitlab.example.com' }] },
    state: { 'gitlab.com/acme/web': { since, requests: {}, issues: [] } },
    now,
    tokenFor: host => (host === 'gitlab.com' ? 'glpat-test' : undefined),
    fetchImpl,
    onError: (error, failed) => errors.push(`${failed.project}: ${error.message}`),
  });
  assert.equal(urls.filter(url => url.endsWith('/user')).length, 1);
  assert.deepEqual(errors, ['acme/api: GitLab answered 404', 'acme/web: no GitLab token for gitlab.example.com']);
  assert.ok(result.state['gitlab.com/acme/web']);
  assert.deepEqual(result.events, []);
  assert.ok(!urls.some(url => url.includes('gitlab.example.com')));
});

test('the token comes from the environment, then Keychain, then glab for that host', () => {
  assert.equal(hostToken('gitlab.com', { GITLAB_TOKEN: 'env' }, () => 'kc', () => 'glab'), 'env');
  assert.equal(hostToken('gitlab.com', {}, () => undefined, host => `glab-${host}`), 'glab-gitlab.com');
  assert.equal(hostToken('gitlab.com', {}, () => undefined, () => undefined), undefined);
});

test('the wake message names each update and the dry run reports routing without saving anything', async () => {
  assert.equal(wakeMessage([]), null);
  assert.match(wakeMessage([event('opened')]), /^GitLab: an update in a project this session works on:\n- gitlab\.com\/acme\/web !1 Change \(new merge request: opened by sam\)/);
  const fetchImpl = async url => ({
    ok: true,
    json: async () => (url.endsWith('/user') ? { username: 'me' } : url.includes('/merge_requests?') ? [request(50, { created_at: fresh })] : []),
  });
  const result = await dryRun({ config: { ...config, projects: [project] }, hours: 1, now, tokenFor: () => 'glpat-test', fetchImpl, sessions: { web: { seenAt: live, cwd: '/work/web' } } });
  assert.deepEqual(result.events.map(item => item.ref), ['!50']);
  assert.deepEqual(Object.keys(result.routed), ['web']);
});

test('ignored authors never wake, and a comment headline drops HTML', async () => {
  const state = { since, requests: { 70: { notes: [], failedPipeline: null } }, issues: [] };
  const data = {
    requests: [request(70), request(71, { created_at: fresh, author: { username: 'Deploy-Bot' } })],
    issues: [{ iid: 72, created_at: fresh, author: { username: 'deploy-bot' } }],
    notes: {
      70: [note(700, { author: { username: 'deploy-bot' } }), note(701, { body: '<!-- marker --><details><summary>Plan</summary>\nRan plan for 3 projects' })],
    },
  };
  const result = await run(data, state, { ignoreAuthors: ['deploy-bot'] });
  assert.deepEqual(kinds(result), ['comment !70']);
  assert.equal(result.events[0].detail, 'sam: Plan');
  const file = path.join(scratch(), 'gitlab.json');
  fs.writeFileSync(file, JSON.stringify({ projects: [{ project: 'acme/web', folder: '/work/web' }], ignoreAuthors: ['Deploy-Bot'] }));
  assert.deepEqual(readConfig(file).ignoreAuthors, ['deploy-bot']);
});

const rule = (name, when, action) => ({ name, when, action });
const opened = request(101, { created_at: fresh, sha: 'abc', labels: ['Docs'] });
const asked = note(102, { system: true, body: 'requested review from @me' });
const initial = { since, requests: {}, issues: [] };

test('ignoring incoming reviews preserves feedback, own work, pipelines and issues', async () => {
  const data = {
    requests: [opened, request(2, { author: { username: 'me' } })],
    notes: {
      101: [asked, note(103, { system: true, body: 'marked this merge request as **ready**' }), note(104)],
      2: [note(105, { system: true, body: 'requested changes' }), note(106, { system: true, body: 'approved this merge request' })],
    },
    pipelines: { 2: [{ id: 1, status: 'failed' }] },
    issues: [{ iid: 3, created_at: fresh, author: { username: 'other' } }],
  };
  const rules = [rule('skip', {}, 'ignore')];
  const result = await run(data, initial, { rules });
  assert.deepEqual(kinds(result), ['comment !101', 'review !2', 'review !2', 'pipeline !2', 'issue #3']);
  assert.deepEqual((await run(data, result.state, { rules })).events, []);
  assert.deepEqual(await run(data, initial, { rules: [] }), await run(data, initial));
});

test('the first matching rule produces one human notification for a new direct request', async () => {
  const rules = [
    rule('other', { repos: ['other/web'], paths: ['**'] }, 'ignore'),
    rule('direct', { repos: ['acme/web'], authors: ['Sam'], labels: ['docs'], requested: 'direct', draft: false }, 'notify'),
    rule('default', {}, 'ignore'),
  ];
  const data = { requests: [opened], notes: { 101: [asked] } };
  const result = await run(data, initial, { rules });
  assert.deepEqual(kinds(result), ['review !101']);
  assert.deepEqual(result.events[0].decision, { rule: 'direct', action: 'notify', sha: 'abc' });
  assert.match(wakeMessage(result.events), /Human notification only. Do not review or act/);
  assert.deepEqual((await run(data, initial, { rules, events: { ...allOn, review: false } })).events, []);
  assert.deepEqual((await run(data, initial, { rules, ignoreAuthors: ['sam'] })).events, []);
});

test('queue respects profile mutes and batches until the timeout', async () => {
  const rules = [rule('later', { requested: 'direct' }, 'queue')];
  const { events } = await run({ requests: [{ ...opened, reviewers: [{ username: 'me' }] }] }, initial, { rules });
  const store = gitlabStore(scratch());
  store.saveSessions({ web: { seenAt: live, cwd: '/work/web' } });
  const options = { events, config, store, session: 'web', now };
  assert.deepEqual(deliver({ ...options, profile: { overrides: { opened: 'off' } } }), []);
  assert.equal(store.box.take('batch', 'web'), null);
  assert.deepEqual(deliver(options), []);
  const due = deliver({ ...options, events: [], now: new Date(Date.parse(now) + 31 * 60000).toISOString() });
  assert.equal(due.length, 1);
  assert.equal(due[0].decision.action, 'queue');
});

const policyRun = async (rules, detail, pages = []) => {
  const { get } = api({ requests: [opened] });
  const errors = [];
  const reads = [];
  const result = await run({}, initial, {
    rules,
    get: async url => {
      if (url.endsWith('/merge_requests/101')) {
        reads.push(url);
        return detail;
      }
      if (url.includes('/diffs?')) {
        reads.push(url);
        return pages[Number(new URL(url).searchParams.get('page')) - 1];
      }
      return get(url);
    },
    onError: (error, _, key) => errors.push([key, error.message]),
  });
  return { ...result, reads, errors };
};

test('path and line rules share paginated diffs, include former names and require the head pipeline', async () => {
  const row = { new_path: 'docs/file', old_path: 'docs/file', diff: '@@ -1 +1 @@\n-before\n+after' };
  const pages = [Array(100).fill(row), [{ ...row, old_path: 'src/file' }]];
  const detail = { sha: 'abc', changes_count: '101', head_pipeline: { sha: 'abc', status: 'success' } };
  const rules = [
    rule('docs', { onlyPaths: ['docs/**'] }, 'ignore'),
    rule('code', { ci: 'success', paths: ['src/**'], minLines: 202, maxLines: 202 }, 'review'),
  ];
  const result = await policyRun(rules, detail, pages);
  assert.deepEqual(result.errors, []);
  assert.equal(result.events[0].decision.action, 'review');
  assert.equal(result.reads.length, 3);
  assert.match(result.reads[2], /page=2$/);
});

test('missing policy data retains ordinary notifications and identifies the affected head', async () => {
  const detail = { sha: 'abc', changes_count: '1' };
  for (const [when, data, pages] of [
    [{ ci: 'success' }, { ...detail, head_pipeline: { sha: 'old', status: 'success' } }],
    [{ paths: ['**'] }, { ...detail, changes_count: '1000+' }],
    [{ onlyPaths: ['**'] }, detail, [[]]],
    [{ maxLines: 5 }, detail, [[{ old_path: 'a', new_path: 'a', too_large: true }]]],
  ]) {
    const result = await policyRun([rule('skip', when, 'ignore')], data, pages);
    assert.equal(result.errors[0][0], '!101@abc');
    assert.deepEqual(kinds(result), ['opened !101']);
    assert.equal(result.events[0].decision, undefined);
  }
});

test('dry run exposes invalid GitLab rules and preserves the normal event', async () => {
  const file = path.join(scratch(), 'gitlab.json');
  fs.writeFileSync(file, JSON.stringify({ projects: [project], reviewRules: [rule('bad', { requested: 'team' }, 'ignore')] }));
  const fetchImpl = async url => ({
    ok: true,
    json: async () => (url.endsWith('/user') ? { username: 'me' } : url.includes('/merge_requests?') ? [opened] : []),
  });
  const result = await dryRun({ config: readConfig(file), now, tokenFor: () => 'token', fetchImpl });
  assert.match(result.errors[0], /invalid criterion requested/);
  assert.deepEqual(kinds(result), ['opened !101']);
});

test('draft rules apply to explicit requests without waking on draft creation', async () => {
  const rules = [rule('draft', { draft: true }, 'notify'), rule('ready', {}, 'review')];
  const requests = [{ ...opened, draft: true }];
  const first = await run({ requests }, initial, { rules });
  assert.deepEqual(first.events, []);
  const second = await run({ requests, notes: { 101: [asked] } }, first.state, { rules });
  assert.equal(second.events[0].decision.action, 'notify');
  const message = wakeMessage([...second.events, event('comment')]);
  assert.match(message, /Leave human notifications to the user/);
  assert.match(message, /comment: opened by sam/);
});
