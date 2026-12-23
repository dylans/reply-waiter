import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digestLines } from '../presets.mjs';
import {
  check,
  deliver,
  instanceToken,
  issueEvents,
  issuesUrl,
  readConfig,
  routeEvents,
  sentryStore,
  sessionPlace,
  tokenEnvName,
  waitForSignal,
  wakeMessage,
  wakeTargets,
} from '../sentry-watcher.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-watcher-'));

const writeConfig = config => {
  const file = path.join(scratch(), 'sentry.json');
  fs.writeFileSync(file, JSON.stringify(config));
  return file;
};

const instances = {
  glitchtip: { url: 'https://errors.example.com/', org: 'acme' },
  sentry: { url: 'https://sentry.example.com', org: 'acme' },
};

const baseConfig = {
  instances,
  projects: [
    { instance: 'glitchtip', project: 'web', repo: 'acme/web' },
    { instance: 'sentry', project: 'api', folder: '~/code/api' },
  ],
};

const allEvents = { new: true, regression: true, spike: { events: 10, minutes: 60 }, assigned: true };

const issue = (id, { count = 1, firstSeen = '2026-12-10T05:00:00Z', ...rest } = {}) => ({
  id,
  shortId: `WEB-${id}`,
  title: `TypeError ${id}`,
  culprit: 'app/page.tsx',
  count: String(count),
  firstSeen,
  permalink: `https://errors.example.com/acme/issues/${id}/`,
  ...rest,
});

const web = { instance: 'glitchtip', project: 'web' };

test('the config keeps only projects whose instance has a URL and organization, and every event type is on by default', () => {
  const config = readConfig(
    writeConfig({ ...baseConfig, projects: [...baseConfig.projects, { instance: 'missing', project: 'x' }, { instance: 'glitchtip' }] }),
    '/home/sam',
  );
  assert.deepEqual(config.projects, [
    { instance: 'glitchtip', project: 'web', repo: 'acme/web', folder: null },
    { instance: 'sentry', project: 'api', folder: '/home/sam/code/api', repo: null },
  ]);
  assert.deepEqual(config.events, { new: true, regression: true, spike: { events: 100, minutes: 60 }, assigned: true });
  assert.equal(config.source, 'poll');
  assert.equal(config.pollSeconds, 120);
  assert.equal(readConfig(writeConfig({ instances, projects: [] })), null);
  assert.equal(readConfig(path.join(scratch(), 'absent.json')), null);
});

test('each event type can be switched off, the spike threshold changed, and the source set to Wake', () => {
  const config = readConfig(
    writeConfig({ ...baseConfig, events: { new: false, regression: false, spike: { events: 25 }, assigned: false }, source: 'wake', me: 'Sam@Example.com', pollSeconds: 30 }),
  );
  assert.deepEqual(config.events, { new: false, regression: false, spike: { events: 25, minutes: 60 }, assigned: false });
  assert.equal(config.source, 'wake');
  assert.deepEqual(config.me, ['sam@example.com']);
  assert.equal(config.pollSeconds, 30);
  assert.equal(readConfig(writeConfig({ ...baseConfig, events: { spike: false } })).events.spike, false);
  assert.equal(readConfig(writeConfig({ ...baseConfig, source: 'webhooks' })).source, 'poll');
});

test('a token comes from the instance environment variable first, then its Keychain item', () => {
  assert.equal(tokenEnvName('glitchtip'), 'REPLY_WAITER_GLITCHTIP_TOKEN');
  assert.equal(tokenEnvName('self-hosted sentry'), 'REPLY_WAITER_SELF_HOSTED_SENTRY_TOKEN');
  const asked = [];
  const keychain = item => {
    asked.push(item);
    return 'from-keychain';
  };
  assert.equal(instanceToken('glitchtip', { REPLY_WAITER_GLITCHTIP_TOKEN: 'from-env' }, keychain), 'from-env');
  assert.deepEqual(asked, []);
  assert.equal(instanceToken('glitchtip', {}, keychain), 'from-keychain');
  assert.deepEqual(asked, ['reply-waiter-glitchtip']);
});

test('issues are read from the project issues endpoint, unresolved, in the default last-seen order', () => {
  assert.equal(
    issuesUrl(instances.glitchtip, web),
    'https://errors.example.com/api/0/projects/acme/web/issues/?query=is%3Aunresolved&limit=100',
  );
});

test('the issues request names no sort, since GlitchTip refuses sort=date with a 422 and Sentry rejects -last_seen', () => {
  assert.equal(new URL(issuesUrl(instances.glitchtip, web)).searchParams.has('sort'), false);
});

test('the first look only remembers what is already open, so a backlog never wakes anyone', () => {
  const first = issueEvents({ project: web, issues: [issue('1'), issue('2')], state: undefined, events: allEvents, now: '2026-12-10T06:00:00Z' });
  assert.deepEqual(first.events, []);
  assert.equal(first.state.since, '2026-12-10T06:00:00Z');
  assert.deepEqual(Object.keys(first.state.issues), ['1', '2']);
});

test('an issue first seen after watching began is new, and an older one appearing is not', () => {
  const { state } = issueEvents({ project: web, issues: [], state: undefined, events: allEvents, now: '2026-12-10T06:00:00Z' });
  const next = issueEvents({
    project: web,
    issues: [issue('3', { firstSeen: '2026-12-10T06:01:00Z' }), issue('4', { firstSeen: '2026-11-01T00:00:00Z' })],
    state,
    events: allEvents,
    now: '2026-12-10T06:02:00Z',
  });
  assert.deepEqual(next.events.map(event => [event.kind, event.issue.id, event.project]), [['new', '3', 'glitchtip:web']]);
  const quiet = issueEvents({ project: web, issues: [issue('5', { firstSeen: '2026-12-10T06:03:00Z' })], state, events: { ...allEvents, new: false }, now: '2026-12-10T06:04:00Z' });
  assert.deepEqual(quiet.events, []);
});

test('an issue that left the open list and comes back is a regression, and so is one Sentry marks regressed', () => {
  let state = issueEvents({ project: web, issues: [issue('1')], state: undefined, events: allEvents, now: '2026-12-10T06:00:00Z' }).state;
  state = issueEvents({ project: web, issues: [], state, events: allEvents, now: '2026-12-10T06:05:00Z' }).state;
  assert.equal(state.issues['1'].open, false);
  const back = issueEvents({ project: web, issues: [issue('1'), issue('9', { firstSeen: '2026-10-01T00:00:00Z', substatus: 'regressed' })], state, events: allEvents, now: '2026-12-10T06:10:00Z' });
  assert.deepEqual(back.events.map(event => [event.kind, event.issue.id]), [['regression', '1'], ['regression', '9']]);
  const off = issueEvents({ project: web, issues: [issue('1')], state, events: { ...allEvents, regression: false }, now: '2026-12-10T06:10:00Z' });
  assert.deepEqual(off.events, []);
});

test('a jump in events inside the window is a spike, reported once per window', () => {
  const events = { ...allEvents, spike: { events: 10, minutes: 60 } };
  let state = issueEvents({ project: web, issues: [issue('1', { count: 5 })], state: undefined, events, now: '2026-12-10T06:00:00Z' }).state;
  const small = issueEvents({ project: web, issues: [issue('1', { count: 12 })], state, events, now: '2026-12-10T06:10:00Z' });
  assert.deepEqual(small.events, []);
  const spike = issueEvents({ project: web, issues: [issue('1', { count: 20 })], state: small.state, events, now: '2026-12-10T06:20:00Z' });
  assert.deepEqual(spike.events.map(event => [event.kind, event.detail]), [['spike', '15 events in the last 60 minutes']]);
  const again = issueEvents({ project: web, issues: [issue('1', { count: 40 })], state: spike.state, events, now: '2026-12-10T06:30:00Z' });
  assert.deepEqual(again.events, []);
  const later = issueEvents({ project: web, issues: [issue('1', { count: 80 })], state: again.state, events, now: '2026-12-10T07:25:00Z' });
  assert.deepEqual(later.events.map(event => event.kind), ['spike']);
  state = issueEvents({ project: web, issues: [issue('1', { count: 500 })], state: later.state, events: { ...events, spike: false }, now: '2026-12-10T09:00:00Z' }).state;
  assert.equal(state.issues['1'].samples.at(-1)[1], 500);
});

test('an issue newly assigned to me wakes once, matched by email, user name or id', () => {
  const me = ['sam@example.com'];
  const state = issueEvents({ project: web, issues: [issue('1')], state: undefined, events: allEvents, me, now: '2026-12-10T06:00:00Z' }).state;
  const assigned = issueEvents({ project: web, issues: [issue('1', { assignedTo: { type: 'user', email: 'Sam@Example.com', name: 'Sam' } })], state, events: allEvents, me, now: '2026-12-10T06:05:00Z' });
  assert.deepEqual(assigned.events.map(event => event.kind), ['assigned']);
  const still = issueEvents({ project: web, issues: [issue('1', { assignedTo: { email: 'sam@example.com' } })], state: assigned.state, events: allEvents, me, now: '2026-12-10T06:10:00Z' });
  assert.deepEqual(still.events, []);
  const someoneElse = issueEvents({ project: web, issues: [issue('1', { assignedTo: { email: 'alex@example.com' } })], state, events: allEvents, me, now: '2026-12-10T06:05:00Z' });
  assert.deepEqual(someoneElse.events, []);
  const noMe = issueEvents({ project: web, issues: [issue('1', { assignedTo: { email: 'sam@example.com' } })], state, events: allEvents, now: '2026-12-10T06:05:00Z' });
  assert.deepEqual(noMe.events, []);
});

test('check reads each project with its own token, skips projects without one, and reports a failing project without stopping the rest', async () => {
  const config = readConfig(writeConfig(baseConfig));
  const asked = [];
  const failures = [];
  const result = await check({
    config,
    state: { 'glitchtip:web': { since: '2026-12-10T05:30:00Z', issues: {} } },
    now: '2026-12-10T06:00:00Z',
    tokenFor: instance => (instance === 'glitchtip' ? 'gt-token' : 'sentry-token'),
    fetchImpl: async (url, init) => {
      asked.push([url.split('?')[0], init.headers.authorization]);
      if (url.includes('sentry.example.com')) {
        return { ok: false, status: 500 };
      }
      return { ok: true, json: async () => [issue('7', { firstSeen: '2026-12-10T05:45:00Z' })] };
    },
    onError: (error, project) => failures.push([project.project, error.message]),
  });
  assert.deepEqual(asked, [
    ['https://errors.example.com/api/0/projects/acme/web/issues/', 'Bearer gt-token'],
    ['https://sentry.example.com/api/0/projects/acme/api/issues/', 'Bearer sentry-token'],
  ]);
  assert.deepEqual(result.events.map(event => [event.kind, event.issue.id]), [['new', '7']]);
  assert.deepEqual(failures, [['api', 'sentry answered 500']]);
  assert.equal(result.state['sentry:api'], undefined);

  const skipped = await check({ config, tokenFor: () => undefined, fetchImpl: async () => assert.fail('fetched without a token') });
  assert.deepEqual(skipped.events, []);
});

const sessionsAt = now => ({
  'web-session': { seenAt: now, repo: 'acme/web', cwd: '/work/web' },
  'api-session': { seenAt: now, repo: null, cwd: '/home/sam/code/api/server' },
  'old-session': { seenAt: '2026-12-01T00:00:00Z', repo: 'acme/web', cwd: '/work/web' },
  'stale-admin': { seenAt: '2026-12-01T00:00:00Z', repo: 'acme/admin', cwd: '/work/admin' },
});

const event = (project, id, kind = 'new') => ({ kind, project, issue: { id, title: `Error ${id}`, count: 3, permalink: `https://errors.example.com/${id}/` }, detail: 'new issue' });

test("a project's issue goes to a live session in its repo or folder, and anything else goes unrouted", () => {
  const now = '2026-12-10T06:00:00Z';
  const projects = readConfig(writeConfig({ ...baseConfig, projects: [...baseConfig.projects, { instance: 'glitchtip', project: 'admin', repo: 'acme/admin' }] }), '/home/sam').projects;
  const { routed, unrouted } = routeEvents({
    events: [event('glitchtip:web', '1'), event('sentry:api', '2'), event('glitchtip:admin', '3'), event('glitchtip:gone', '4')],
    projects,
    sessions: sessionsAt(now),
    now,
  });
  assert.deepEqual([...routed.entries()].map(([session, events]) => [session, events.map(item => item.issue.id)]), [['web-session', ['1']], ['api-session', ['2']]]);
  assert.deepEqual(unrouted.map(item => item.issue.id), ['3', '4']);
});

test("delivery wakes this session with its own issues, queues another session's, and sends unmatched ones to the digest", () => {
  const dir = scratch();
  const store = sentryStore(dir);
  const now = '2026-12-10T06:00:00Z';
  store.saveSessions(sessionsAt(now));
  const config = readConfig(writeConfig(baseConfig), '/home/sam');
  const own = deliver({
    events: [event('glitchtip:web', '1'), event('sentry:api', '2'), event('glitchtip:elsewhere', '3')],
    config,
    store,
    session: 'web-session',
    profile: null,
    now,
  });
  assert.deepEqual(own.map(item => item.issue.id), ['1']);
  assert.deepEqual(store.box.take('pending', 'api-session').issues.map(item => item.issue.id), ['2']);
  assert.match(digestLines(dir, { now }).join('\n'), /glitchtip:elsewhere: Error 3/);
});

test('a profile that switches issues off sends them all to the digest, and batch holds them for the end of a turn', () => {
  const now = '2026-12-10T06:00:00Z';
  const config = readConfig(writeConfig(baseConfig), '/home/sam');
  const offDir = scratch();
  const offStore = sentryStore(offDir);
  offStore.saveSessions(sessionsAt(now));
  assert.deepEqual(deliver({ events: [event('glitchtip:web', '1')], config, store: offStore, session: 'web-session', profile: { preset: 'product' }, now }), []);
  assert.match(digestLines(offDir, { now }).join('\n'), /glitchtip:web: Error 1/);

  const batchStore = sentryStore(scratch());
  batchStore.saveSessions(sessionsAt(now));
  const held = deliver({ events: [event('glitchtip:web', '1')], config, store: batchStore, session: 'api-session', profile: { preset: 'engineer', overrides: { issue: 'batch' } }, now });
  assert.deepEqual(held, []);
  assert.deepEqual(batchStore.box.take('batch', 'web-session').issues.map(item => item.issue.id), ['1']);
});

test('the wake message names the project, issue, where it happened, why and the link', () => {
  assert.equal(wakeMessage([]), null);
  assert.equal(
    wakeMessage([{ kind: 'spike', project: 'glitchtip:web', issue: { id: '1', shortId: 'WEB-1', title: 'TypeError: x is undefined', culprit: 'app/page.tsx', count: 42, permalink: 'https://errors.example.com/1/' }, detail: '30 events in the last 60 minutes' }]),
    [
      'Error reports: an issue needs a look in a project this session works on:',
      '- glitchtip:web: WEB-1 TypeError: x is undefined in app/page.tsx (30 events in the last 60 minutes, 42 events) https://errors.example.com/1/',
      'Open each one, read its latest event and stack, and fix it if it comes from this code.',
    ].join('\n'),
  );
});

test("a session's place is its repository, else the folder a project maps to a repo", () => {
  assert.deepEqual(sessionPlace('/work/web', {}, () => 'acme/web'), { repo: 'acme/web', cwd: '/work/web' });
  assert.deepEqual(sessionPlace('/home/sam/code/api/x', { '/home/sam/code/api': 'acme/api' }, () => null), { repo: 'acme/api', cwd: '/home/sam/code/api/x' });
});

test('with Wake as the source, the watcher waits on one target per project and checks when the wait fires', async () => {
  const config = readConfig(writeConfig({ ...baseConfig, source: 'wake' }));
  assert.deepEqual(wakeTargets(config), ['sentry:errors.example.com/acme/web', 'sentry:sentry.example.com/acme/api']);
  const calls = [];
  const replies = [{ status: 'pending' }, { status: 'fired', change: { target: 'sentry:errors.example.com/acme/web' } }];
  const fired = await waitForSignal({
    wakeUrl: 'https://wake.example.com',
    token: 'cf',
    targets: wakeTargets(config),
    until: Date.now() + 60 * 1000,
    fetchImpl: async (url, init) => {
      calls.push([init?.method ?? 'GET', url, init?.headers?.['cf-access-token']]);
      if (init?.method === 'POST') {
        assert.deepEqual(JSON.parse(init.body).targets, wakeTargets(config));
        return { ok: true, json: async () => ({ wait_id: 'w1' }) };
      }
      return { ok: true, json: async () => replies.shift() };
    },
  });
  assert.equal(fired, 'fired');
  assert.deepEqual(calls, [
    ['POST', 'https://wake.example.com/api/waits', 'cf'],
    ['GET', 'https://wake.example.com/api/waits/w1?timeout=25', 'cf'],
    ['GET', 'https://wake.example.com/api/waits/w1?timeout=25', 'cf'],
  ]);
  await assert.rejects(
    waitForSignal({ wakeUrl: 'https://wake.example.com', token: 'cf', targets: [], until: Date.now() + 1000, fetchImpl: async () => ({ ok: false, status: 403 }) }),
    /Wake answered 403/,
  );
});
