import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { liveThreads } from '../codex-reply-waiter.mjs';
import { eventKinds } from '../presets.mjs';
import { activeSnooze, afterSnooze, claimAbandoned, claimHeld, confirmSent, heldFor, holdWakes, kindsFrom, returnUnsent, runSnooze } from '../snooze.mjs';
import { nextThreadEvent, stopTracking, threadStore, trackAgain } from '../thread-routing.mjs';
import { registerPeerSession, peerStore, sendPeer } from '../peer-messages.mjs';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'cli.mjs');
const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;
const project = 'gitlab.example/acme/app';

const until = async (check, what) => {
  for (let tries = 0; tries < 600; tries += 1) {
    const found = check();
    if (found) return found;
    await pause(25);
  }
  assert.fail(`timed out waiting for ${what}`);
};

const folder = t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snooze-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
};

const lockHolders = dir => fs.readdirSync(dir, { recursive: true })
  .filter(name => /\.(lock|pid)$|^codex-pid$|worker-session\.json$/.test(name))
  .map(name => { try { return Number(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { return 0; } })
  .filter(pid => pid > 1 && pid !== process.pid);

async function stopWorkers(dir) {
  for (let quiet = 0; quiet < 3; quiet += 1) {
    for (const pid of lockHolders(dir)) {
      try { process.kill(pid, 'SIGKILL'); quiet = 0; } catch { continue; }
    }
    await pause(100);
  }
}

function machine(t, extra = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'snooze-')));
  const children = [];
  t.after(async () => {
    for (const child of children.filter(({ exitCode, signalCode }) => exitCode === null && signalCode === null)) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    await stopWorkers(dir);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const file = name => path.join(dir, name);
  const write = (name, value) => fs.writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value));
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  write('fast.mjs', `import fs from 'node:fs';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
const pause = timers.setTimeout;
timers.setTimeout = ms => pause(ms > 5000 && process.env.LONG_PAUSES ? ms : Math.min(ms, 40));
syncBuiltinESMExports();
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  stream.write = text => {
    const done = write(text);
    if (fs.existsSync(${JSON.stringify(file('stop-writing'))})) {
      fs.writeFileSync(${JSON.stringify(file('writing'))}, '');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    }
    return done;
  };
}
fs.appendFileSync(${JSON.stringify(file('started'))}, process.argv.slice(1, 3).join(' ') + '\\n');
const realNow = Date.now;
Date.now = () => realNow() + (fs.existsSync(${JSON.stringify(file('ahead'))}) ? Number(fs.readFileSync(${JSON.stringify(file('ahead'))}, 'utf8')) : 0);
globalThis.fetch = async url => {
  const { pathname } = new URL(url);
  if (fs.existsSync(${JSON.stringify(file('hang'))})) return new Promise(() => {});
  fs.appendFileSync(${JSON.stringify(file('calls'))}, pathname + '\\n');
  const name = ${JSON.stringify(dir)} + '/answer-' + pathname.split('/').at(-1) + '.json';
  if (!fs.existsSync(name)) return Response.json([]);
  const { status = 200, body } = JSON.parse(fs.readFileSync(name, 'utf8'));
  return Response.json(body, { status });
};
`);
  fs.writeFileSync(file('codex'), `#!${process.execPath}
const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(file('refuse'))})) process.exit(1);
if (fs.existsSync(${JSON.stringify(file('stuck'))})) {
  fs.writeFileSync(${JSON.stringify(file('codex-pid'))}, String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
  process.exit(1);
}
if (fs.existsSync(${JSON.stringify(file('slow'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
fs.appendFileSync(${JSON.stringify(file('queued'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
`, { mode: 0o700 });
  const env = {
    HOME: dir, PATH: dir, REPLY_WAITER_STATE_DIR: dir, REPLY_WAITER_CODEX_BIN: file('codex'), REPLY_WAITER_PEER_POLL_MS: '40',
    GITLAB_TOKEN: 'fixture', LINEAR_API_KEY: 'fixture', GRANOLA_API_KEY: 'fixture', SLACK_TOKEN: 'fixture', REPLY_WAITER_MAIN_TOKEN: 'fixture',
    NODE_OPTIONS: `--import=${JSON.stringify(file('fast.mjs'))}`,
    ...extra,
  };
  const start = (args, input = {}) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end(JSON.stringify({ session_id: 'a', cwd: dir, ...input }));
    children.push(child);
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', data => (stderr += data));
    child.stdout.on('data', data => (stdout += data));
    const ended = once(child, 'close').then(([code]) => ({ code, stderr, stdout }));
    return { child, ended, running: () => child.exitCode === null };
  };
  const configure = (name, value) => {
    fs.mkdirSync(file('.config/reply-waiter'), { recursive: true });
    write(`.config/reply-waiter/${name}.json`, value);
  };
  const snooze = (...args) => execFileSync(process.execPath, [cli, 'snooze', ...args], { env, encoding: 'utf8' }).trim();
  const held = (session = 'a') => heldFor(session, dir);
  const queued = () => (fs.existsSync(file('queued')) ? fs.readFileSync(file('queued'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  const started = pattern => fs.readFileSync(file('started'), 'utf8').split('\n').filter(line => pattern.test(line)).length;
  const holdFor = (session, record) => {
    holdWakes(session, [record], dir);
    const saved = read(`snooze-held-${session}.json`);
    const queuedAt = new Date(Date.now() - 3 * hour).toISOString();
    write(`snooze-held-${session}.json`, { ...saved, items: saved.items.map(item => ({ ...item, queuedAt })) });
  };
  const peer = (session, body, options = {}) => peerStore(dir).add(session, { id: 'pm-00000001', from: { session: 'z', tool: 'codex', folder: '/z' }, body, ack: false, sentAt: new Date().toISOString(), ...options });
  const ended = ago => write('snooze.json', { since: new Date(Date.now() - ago - hour).toISOString(), until: new Date(Date.now() - ago).toISOString(), except: [] });
  const gitlab = () => configure('gitlab', { projects: [{ host: 'gitlab.example', project: 'acme/app', folder: dir }] });
  const pending = (events, session = 'a') => write(`gitlab-pending-${session}.json`, { events, session });
  return { dir, env, file, write, read, start, configure, snooze, held, queued, started, holdFor, peer, ended, gitlab, pending };
}

const event = (kind, title) => ({ kind, project, ref: '!4', title, detail: 'new', queuedAt: new Date().toISOString() });
const hits = (text, pattern) => text.split(pattern).length - 1;
const linearPost = {
  hook_event_name: 'PostToolUse', tool_name: 'mcp__linear__save_comment', tool_input: { issueId: 'ENG-42', body: 'Which color?' },
  tool_response: { id: 'c1', body: 'Which color?', createdAt: new Date(Date.now() - minute).toISOString() },
};
const linearAnswer = (...replies) => ({ body: { data: { comment: {
  id: 'c1', body: 'Which color?', createdAt: new Date(Date.now() - minute).toISOString(), user: { name: 'Agent' },
  children: { nodes: replies.map((body, index) => ({ id: `r${index}`, body, createdAt: new Date().toISOString(), user: { name: 'Sam' } })) },
} } } });

test('a snooze takes a duration or a time, and exceptions from the event kinds', t => {
  const dir = folder(t);
  const now = new Date(2026, 11, 23, 14, 0).getTime();
  const run = (...args) => runSnooze(args, { dir, now });
  assert.equal(run('status'), 'No snooze is on.');
  assert.equal(run('off'), 'No snooze is on.');
  for (const [length, ms] of [['30m', 30 * minute], ['2h', 2 * hour], ['1d', day], ['7d', 7 * day]]) {
    assert.match(run(length), /^Snoozed until .* Nothing gets through\. Held so far: 0\./);
    assert.equal(activeSnooze(dir, now).until, now + ms);
  }
  run('--until', '16:30', '--except', 'deploy,reply');
  assert.deepEqual(activeSnooze(dir, now), { since: now, until: now + 2.5 * hour, except: ['deploy', 'reply'] });
  run('--until', '9:15');
  assert.equal(activeSnooze(dir, now).until, new Date(2026, 11, 24, 9, 15).getTime());
  assert.match(run('status'), /^Snoozed until Thu 09:15\./);
  assert.match(run('off'), /^Snooze ended\./);
  assert.equal(activeSnooze(dir, now), null);
});

test('bad input is refused with a reason and leaves the snooze as it was', t => {
  const dir = folder(t);
  const run = (...args) => runSnooze(args, { dir });
  run('2h', '--except', 'deploy');
  const before = fs.readFileSync(path.join(dir, 'snooze.json'), 'utf8');
  for (const [args, reason] of [
    [['8d'], /7 days at most/], [['169h'], /7 days at most/], [['0m'], /Invalid duration/], [['soon'], /Invalid duration/], [['1.5h'], /Invalid duration/],
    [['--until', '25:00'], /24-hour time/], [['--until'], /24-hour time/], [['1h', '--except', 'deploys'], /Invalid --except "deploys"\. Use one or more of feedback/],
    [['1h', '--except'], /Invalid --except/], [['1h', '--except', 'constructor'], /Invalid --except/], [['1h', '2h'], /usage/], [['1h', '--until', '10:00'], /usage/],
    [['1h', '--session', 'a'], /usage/], [[], /usage/], [['--except', 'deploy'], /usage/],
  ]) assert.throws(() => run(...args), reason, args.join(' '));
  assert.equal(fs.readFileSync(path.join(dir, 'snooze.json'), 'utf8'), before);
});

test('a new snooze over a running one keeps when it began, so deadlines passed during it still count', t => {
  const dir = folder(t);
  const now = Date.now();
  runSnooze(['1d'], { dir, now });
  runSnooze(['7d'], { dir, now: now + 20 * hour });
  assert.deepEqual(activeSnooze(dir, now + 21 * hour), { since: now, until: now + 20 * hour + 7 * day, except: [] });
});

test('the installed command works, and refuses bad input with exit code 1', t => {
  const { dir, env } = machine(t);
  execFileSync(process.execPath, [cli, 'install'], { env });
  const run = (...args) => spawnSync(process.execPath, [path.join(dir, '.claude/hooks/cli.mjs'), 'snooze', ...args], { env, encoding: 'utf8' });
  assert.match(run('2h', '--except', 'deploy').stdout, /Only deploy gets through/);
  assert.match(run('status').stdout, /^Snoozed until/);
  const refused = run('9d');
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /7 days at most/);
  assert.match(run('off').stdout, /^Snooze ended/);
});

test('every kind that can be excepted has a source, and unknown sources match none', () => {
  assert.deepEqual(kindsFrom('slack'), ['reply']);
  assert.deepEqual(kindsFrom('linear'), ['reply']);
  assert.deepEqual(kindsFrom('deploy'), ['deploy']);
  assert.ok(kindsFrom('gitlab').includes('opened'));
  assert.deepEqual(kindsFrom('nothing'), []);
});

for (const [what, content] of Object.entries({
  'an expired snooze': () => ({ since: new Date(Date.now() - hour).toISOString(), until: new Date(Date.now() - 1000).toISOString(), except: [] }),
  'an unreadable snooze file': () => '{"until":',
  'a snooze without exceptions listed': () => ({ since: new Date().toISOString(), until: new Date(Date.now() + hour).toISOString() }),
  'a snooze longer than the limit': () => ({ since: new Date().toISOString(), until: new Date(Date.now() + 8 * day).toISOString(), except: [] }),
  'a snooze with a broken time': () => ({ since: 'x', until: 'tomorrow', except: [] }),
  'a snooze file that is a number': () => '7',
})) {
  test(`${what} silences nothing`, { timeout: 30000 }, async t => {
    const m = machine(t);
    m.write('snooze.json', content());
    m.peer('a', 'The build is green.');
    const { code, stderr } = await m.start(['peer-messages.mjs']).ended;
    assert.equal(code, 2);
    assert.match(stderr, /The build is green/);
    assert.doesNotMatch(stderr, /snooze/i);
  });
}

test('a snooze file that is a folder silences nothing', { timeout: 30000 }, async t => {
  const m = machine(t);
  fs.mkdirSync(m.file('snooze.json'));
  m.peer('a', 'The build is green.');
  assert.equal((await m.start(['peer-messages.mjs']).ended).code, 2);
});

test('held updates from several hooks arrive as one wake when the snooze is switched off', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.gitlab();
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  m.snooze('2h');
  m.pending([event('opened', 'Change color')]);
  m.peer('a', 'The schema moved.');
  const hooks = [m.start(['gitlab-watcher.mjs']), m.start(['peer-messages.mjs']), m.start(['reply-waiter.mjs'], linearPost)];
  await until(() => m.held().length === 3, 'three held updates');
  await pause(500);
  assert.ok(hooks.every(hook => hook.running()));
  assert.equal(m.held().length, 3);
  assert.match(m.snooze('status'), /Held so far: 3/);
  assert.match(m.snooze('off'), /3 held updates will arrive/);
  const woken = await Promise.race(hooks.map(hook => hook.ended));
  assert.equal(woken.code, 2);
  assert.match(woken.stderr, /A snooze held 3 updates for this session/);
  for (const text of [/Change color/, /The schema moved/, /Blue, please/]) assert.equal(hits(woken.stderr, text), 1);
  assert.deepEqual(m.held(), []);
  await pause(500);
  assert.equal(hooks.filter(hook => !hook.running()).length, 1);
  assert.equal(hooks.map(({ child }) => child.exitCode).filter(code => code === 2).length, 1);
});

test('a snooze that runs out by itself releases what it held', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.write('snooze.json', { since: new Date().toISOString(), until: new Date(Date.now() + 2500).toISOString(), except: [] });
  m.peer('a', 'The schema moved.');
  const hook = m.start(['peer-messages.mjs']);
  await until(() => m.held().length === 1, 'a held message');
  const { code, stderr } = await hook.ended;
  assert.equal(code, 2);
  assert.match(stderr, /A snooze held 1 update .*[\s\S]*The schema moved/);
});

test('an excepted kind wakes at once and leaves the rest of the same check held', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.gitlab();
  m.snooze('2h', '--except', 'feedback');
  m.pending([event('opened', 'Change color'), event('comment', 'Fix title')]);
  const { code, stderr } = await m.start(['gitlab-watcher.mjs']).ended;
  assert.equal(code, 2);
  assert.match(stderr, /Fix title/);
  assert.doesNotMatch(stderr, /Change color|snooze/);
  assert.equal(m.held().length, 1);
  assert.match(m.held()[0].text, /Change color/);
  assert.doesNotMatch(m.held()[0].text, /Fix title/);
  assert.deepEqual(m.held()[0].kinds, ['opened']);
});

test('GitHub splits one check by kind, and the held part arrives later', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.configure('github', { repos: ['acme/app'], folders: { [m.dir]: 'acme/app' } });
  fs.writeFileSync(m.file('gh'), '#!/bin/sh\ncase "$*" in *user*) echo \'[{"login":"reader"}]\' ;; *) echo "[]" ;; esac\n', { mode: 0o700 });
  const pull = number => ({ number, title: `Change ${number}`, head: { ref: 'topic', sha: 'abc' } });
  m.write('github-pending-a.json', {
    session: 'a', toReview: [], updates: [], notices: [], feedback: [], closed: [{ repo: 'acme/app', pull: pull(4), merged: true }],
    attention: [{ repo: 'acme/app', pull: pull(5), reasons: ['checks failed'] }],
  });
  m.snooze('2h', '--except', 'attention');
  const first = await m.start(['github-watcher.mjs']).ended;
  assert.equal(first.code, 2);
  assert.match(first.stderr, /Change 5/);
  assert.doesNotMatch(first.stderr, /Change 4/);
  m.snooze('off');
  const second = await m.start(['github-watcher.mjs']).ended;
  assert.equal(second.code, 2);
  assert.match(second.stderr, /Change 4/);
  assert.doesNotMatch(second.stderr, /Change 5/);
});

test('a kind the preset switched off stays off, even when it is excepted', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.configure('profile', { preset: 'engineer', overrides: { peer: 'off' } });
  m.snooze('2h', '--except', 'peer');
  m.peer('a', 'The schema moved.');
  const { code, stderr } = await m.start(['peer-messages.mjs']).ended;
  assert.equal(code, 0);
  assert.equal(stderr, '');
  assert.deepEqual(m.held(), []);
});

test('replies are held, the thread is still checked, and no other session gets them', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.snooze('2h');
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  const hook = m.start(['reply-waiter.mjs'], linearPost);
  await until(() => m.held().length === 1, 'the first reply');
  m.write('answer-graphql.json', linearAnswer('Blue, please.', 'Correction: green.'));
  await until(() => m.held().length === 2, 'the second reply');
  await until(() => !fs.existsSync(m.file('thread-pending-a.json')), 'the thread to leave the unread list');
  m.write('seen-a.json', String(Date.now() - 2 * hour));
  const other = m.start(['reply-waiter.mjs'], { session_id: 'b', hook_event_name: 'Stop' });
  assert.deepEqual(await other.ended, { code: 0, stderr: '', stdout: '' });
  m.snooze('off');
  const { code, stderr } = await hook.ended;
  assert.equal(code, 2);
  assert.equal(hits(stderr, 'Blue, please.'), 1);
  assert.equal(hits(stderr, 'Correction: green.'), 1);
  assert.equal(m.read('thread-pending-a.json').replies.length, 2);
  const next = m.start(['reply-waiter.mjs'], { hook_event_name: 'Stop' });
  await pause(500);
  assert.ok(next.running());
  assert.equal(fs.existsSync(m.file('thread-pending-a.json')), false);
});

test('a reply that comes through a Wake server is held once, and the wait goes on', { timeout: 30000 }, async t => {
  const m = machine(t, { WAKE_URL: 'https://wake.example' });
  fs.writeFileSync(m.file('cloudflared'), '#!/bin/sh\necho token\n', { mode: 0o700 });
  const fired = (item, summary) => m.write('answer-w1.json', { body: { status: 'fired', change: { item, summary } } });
  m.write('answer-waits.json', { body: { wait_id: 'w1' } });
  fired('r1', 'Blue, please.');
  m.snooze('2h');
  const hook = m.start(['reply-waiter.mjs'], linearPost);
  await until(() => m.held().length === 1, 'the first reply');
  await pause(400);
  assert.equal(m.held().length, 1);
  assert.equal(fs.existsSync(m.file('thread-pending-a.json')), false);
  fired('r2', 'Correction: green.');
  await until(() => m.held().length === 2, 'the second reply');
  m.snooze('off');
  const { code, stderr } = await hook.ended;
  assert.equal(code, 2);
  assert.match(stderr, /held 2 updates[\s\S]*Blue, please[\s\S]*Correction: green/);
});

test('a Wake server that repeats a change without an id has it held once', { timeout: 30000 }, async t => {
  const m = machine(t, { WAKE_URL: 'https://wake.example' });
  fs.writeFileSync(m.file('cloudflared'), '#!/bin/sh\necho token\n', { mode: 0o700 });
  const fired = (at, summary) => m.write('answer-w1.json', { body: { status: 'fired', change: { at, summary } } });
  const calls = () => hits(fs.readFileSync(m.file('calls'), 'utf8'), 'api/waits');
  m.write('answer-waits.json', { body: { wait_id: 'w1' } });
  fired('2026-01-01T00:00:00Z', 'Blue, please.');
  m.snooze('2h');
  const hook = m.start(['reply-waiter.mjs'], linearPost);
  await until(() => m.held().length > 0, 'the first change');
  const before = calls();
  await until(() => calls() >= before + 3, 'more answers');
  assert.equal(m.held().length, 1);
  fired('2026-01-01T00:05:00Z', 'Blue, please.');
  await until(() => m.held().length === 2, 'the later change');
  m.snooze('off');
  assert.match((await hook.ended).stderr, /held 2 updates/);
});

test('a change from a Wake watch is held as a reply', { timeout: 30000 }, async t => {
  const input = { hook_event_name: 'PostToolUse', tool_name: 'mcp__wake__watch', tool_input: {}, tool_response: { wait_id: 'w1', targets: ['github:acme/app'] } };
  const wake = (m, ...args) => {
    fs.writeFileSync(m.file('cloudflared'), '#!/bin/sh\necho token\n', { mode: 0o700 });
    m.write('answer-w1.json', { body: { status: 'fired', change: { source: 'github', kind: 'merged', keys: ['acme/app#4'] } } });
    m.snooze('2h', ...args);
    return m.start(['reply-waiter.mjs'], input);
  };
  const m = machine(t, { WAKE_URL: 'https://wake.example' });
  const hook = wake(m);
  await until(() => m.held().length === 1, 'the change');
  m.snooze('off');
  assert.match((await hook.ended).stderr, /snooze held[\s\S]*merged on acme\/app#4/);
  const { stderr } = await wake(machine(t, { WAKE_URL: 'https://wake.example' }), '--except', 'reply').ended;
  assert.match(stderr, /^GitHub: merged/);
});

test('an excepted reply wakes as usual', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.snooze('2h', '--except', 'reply');
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  const { code, stderr } = await m.start(['reply-waiter.mjs'], linearPost).ended;
  assert.equal(code, 2);
  assert.match(stderr, /^Linear: Sam replied[\s\S]*Blue, please/);
  assert.equal(m.read('thread-pending-a.json').replies.length, 1);
});

test('holding a reply counts as the session being around, so its work is not handed over early', t => {
  const store = threadStore(folder(t));
  const now = Date.now();
  store.json.writeSince('a', now - 2 * hour, 'seen');
  stopTracking(store, 'a', [{ id: 'x' }], now);
  assert.equal(Number(store.json.readSince('a', 0, 'seen')), now);
});

test('a released reply gets a full day before it can go to the digest', t => {
  const dir = folder(t);
  const store = threadStore(dir);
  const now = Date.now();
  trackAgain(store, 'a', [{ id: 'x', queuedAt: new Date(now - 3 * day).toISOString(), firstQueuedAt: new Date(now - 3 * day).toISOString() }], now);
  const [entry] = store.json.readJson('thread-pending', 'a').replies;
  assert.deepEqual([entry.queuedAt, entry.firstQueuedAt], [now, now].map(at => new Date(at).toISOString()));
});

test('a missing sign-in is held, unless what it covers is excepted', { timeout: 30000 }, async t => {
  const m = machine(t, { LINEAR_API_KEY: '' });
  m.snooze('2h');
  const hook = m.start(['reply-waiter.mjs'], linearPost);
  await until(() => m.held().length === 1, 'the notice');
  await pause(300);
  assert.ok(hook.running());
  m.snooze('off');
  assert.match((await hook.ended).stderr, /A snooze held[\s\S]*No Linear key/);
  const other = machine(t, { LINEAR_API_KEY: '' });
  other.snooze('2h', '--except', 'reply');
  assert.match((await other.start(['reply-waiter.mjs'], linearPost).ended).stderr, /^reply-waiter: replies[\s\S]*No Linear key/);
});

test('a watcher that keeps failing is held, unless its kind is excepted', { timeout: 30000 }, async t => {
  for (const [args, silent] of [[['2h', '--except', 'deploy'], true], [['2h', '--except', 'meeting'], false]]) {
    const m = machine(t);
    m.configure('granola', { titles: ['planning'], pollSeconds: 1 });
    m.write('answer-notes.json', { status: 401, body: {} });
    m.snooze(...args);
    const hook = m.start(['granola-watcher.mjs']);
    if (silent) {
      await until(() => m.held().length === 1, 'the failure notice');
      assert.ok(hook.running());
      continue;
    }
    assert.match((await hook.ended).stderr, /^Granola: every check/);
  }
});

test('a deploy result is held even after its watcher has nothing left to watch', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.snooze('2h');
  m.write('deploy-pending-a.json', { session: 'a', deploys: [{ outcome: 'succeeded', ref: 'abc', provider: 'github' }] });
  const hook = m.start(['deploy-watcher.mjs']);
  await until(() => m.held().length === 1, 'the deploy');
  await pause(300);
  assert.ok(hook.running());
  m.snooze('off');
  const { code, stderr } = await hook.ended;
  assert.equal(code, 2);
  assert.match(stderr, /deploy of abc finished/);
});

test('a Slack request is held as a reply and polling goes on', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.configure('slack', { ownerUserId: 'U1', channels: ['C1'], folder: m.dir, pollSeconds: 1 });
  m.write('slack-handled-T1-U1-C1.json', { latest: ((Date.now() - minute) / 1000).toFixed(6), threads: {} });
  m.write('answer-auth.test.json', { body: { ok: true, user_id: 'U1', team_id: 'T1' } });
  const says = (...texts) => m.write('answer-conversations.history.json', { body: { ok: true, messages: texts.map((text, index) => ({ user: 'U1', text, ts: (Date.now() / 1000 + index).toFixed(6) })) } });
  says('check report');
  m.snooze('2h');
  const hook = m.start(['slack-watcher.mjs']);
  await until(() => m.held().length === 1, 'the request');
  assert.deepEqual(m.held()[0].kinds, ['reply']);
  await pause(100);
  says('ship it');
  await until(() => m.held().length === 2, 'the next request');
  m.snooze('off');
  assert.match((await hook.ended).stderr, /check report[\s\S]*ship it/);
});

test('Sentry issues are held', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.configure('sentry', { instances: { main: { url: 'https://errors.example', org: 'org' } }, projects: [{ instance: 'main', project: 'app', folder: m.dir }] });
  m.write('sentry-pending-a.json', { session: 'a', issues: [{ project: 'main:app', detail: 'new', issue: { title: 'missing table', count: 1 } }] });
  m.snooze('2h');
  const hook = m.start(['sentry-watcher.mjs']);
  await until(() => m.held().length === 1, 'the issue');
  m.snooze('off');
  assert.match((await hook.ended).stderr, /missing table/);
});

const heldRecord = (text, extra = {}) => ({ text, kinds: ['opened'], source: 'gitlab', tool: 'claude', ...extra });

test('held updates of a session that ended go to one other session, half an hour after the snooze', { timeout: 60000 }, async t => {
  const wakes = async (setUp, extra, hook = 'gitlab-watcher.mjs') => {
    const m = machine(t);
    m.gitlab();
    m.holdFor('a', heldRecord('Change color', extra));
    setUp(m);
    const other = m.start([hook], { session_id: 'b' });
    const result = await Promise.race([other.ended, pause(900)]);
    return { woke: result?.code === 2, stderr: result?.stderr, left: m.held('a').length };
  };
  const taken = await wakes(m => m.ended(31 * minute));
  assert.ok(taken.woke);
  assert.match(taken.stderr, /for a session that has ended or gone quiet[\s\S]*Change color/);
  assert.equal(taken.left, 0);
  for (const [why, setUp, extra, hook] of [
    ['too early', m => m.ended(20 * minute)],
    ['held moments ago, with no snooze on record', m => m.write('snooze-held-a.json', { session: 'a', items: [{ ...heldRecord('Change color'), queuedAt: new Date().toISOString() }] })],
    ['still snoozed', m => m.snooze('1h')],
    ['addressed to that session', m => m.ended(31 * minute), { personal: true }],
    ['held for Codex', m => m.ended(31 * minute), { tool: 'codex' }],
    ['another source', m => m.ended(31 * minute), {}, 'peer-messages.mjs'],
  ]) {
    const { woke, left } = await wakes(setUp, extra, hook);
    assert.deepEqual([woke, left], [false, 1], why);
  }
});

test('held replies go only to a hook that follows their service, and stay unread until its session is seen', { timeout: 30000 }, async t => {
  const m = machine(t);
  const thread = { service: 'linear', threadId: 'c1', commentId: 'c1', postedAt: new Date(Date.now() - 3 * hour).toISOString() };
  const entry = { id: 'linear:c1:r1:a', thread, reply: { id: 'r1', author: 'Sam', body: 'Blue, please.' }, owner: 'a', queuedAt: new Date().toISOString() };
  m.holdFor('a', heldRecord('Blue, please.', { source: 'replies', kinds: ['reply'], threads: [entry] }));
  m.ended(31 * minute);
  const elsewhere = { service: 'linear', threadId: 'c2', commentId: 'c2', postedAt: new Date().toISOString() };
  const gitlabThread = { service: 'gitlab', host: 'gitlab.example', project: 'acme/app', threadId: 'g1', noteId: '1', postedAt: new Date().toISOString() };
  for (const session of ['b', 'd']) m.write(`watch-${session}-w.json`, { id: `${session}-w`, session, thread: session === 'b' ? gitlabThread : elsewhere, giveUpAt: Date.now() + hour });
  const stop = (session, services) => m.start(['reply-waiter.mjs', '--only', services], { session_id: session, hook_event_name: 'Stop' });
  stop('b', 'gitlab');
  await pause(900);
  assert.equal(m.held().length, 1);
  const { code, stderr } = await stop('d', 'linear').ended;
  assert.equal(code, 2);
  assert.match(stderr, /has ended or gone quiet[\s\S]*Blue, please/);
  assert.equal(m.read('thread-pending-d.json').replies.length, 1);
});

test('two finished hooks of one session leave only one waiting for the snooze to end', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.snooze('2h');
  m.write('deploy-pending-a.json', { session: 'a', deploys: [{ outcome: 'succeeded', ref: 'abc', provider: 'github' }] });
  const first = m.start(['deploy-watcher.mjs']);
  await until(() => fs.existsSync(m.file('snooze-wait-a.lock')), 'the first hook to wait');
  const second = m.start(['deploy-watcher.mjs']);
  await until(() => !first.running() || !second.running(), 'one hook to leave');
  await pause(300);
  assert.equal([first, second].filter(hook => hook.running()).length, 1);
  assert.equal(m.held().length, 1);
});

test('a Codex check leaves held updates to the process that started it', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.gitlab();
  holdWakes('c', [heldRecord('Change color', { tool: 'codex' })], m.dir);
  await m.start(['gitlab-watcher.mjs', 'codex-poll', 'c', 'gitlab'], { session_id: 'c' }).ended;
  assert.equal(m.held('c').length, 1);
  assert.equal(fs.existsSync(m.file('codex-wakes/c/ready-gitlab.json')), false);
});

test('a peer message held for an idle Codex session is released by one background worker', { timeout: 30000 }, async t => {
  const m = machine(t);
  const store = peerStore(m.dir);
  registerPeerSession({ session: 'c', cwd: m.dir, tool: 'codex', mode: 'queue', store });
  registerPeerSession({ session: 'z', cwd: '/z', tool: 'claude', store });
  const send = body => execFileSync(process.execPath, [cli, 'send', '--to', 'c', '--from-session', 'z', body], { env: m.env, encoding: 'utf8' });
  m.snooze('2h');
  send('The schema moved.');
  await until(() => m.started(/wake-gate\.mjs release/) === 1, 'the worker');
  await pause(300);
  send('The build is green.');
  await pause(500);
  assert.equal(m.started(/wake-gate\.mjs release/), 1);
  m.snooze('off');
  await until(() => m.queued().length === 1, 'the queued message');
  assert.match(m.queued()[0][4], /held 2 updates[\s\S]*The schema moved[\s\S]*The build is green/);
});

test('held updates arrive within seconds of the end, even between slow checks, and the watcher frees its lock', { timeout: 30000 }, async t => {
  const m = machine(t, { LONG_PAUSES: '1' });
  m.gitlab();
  m.pending([event('opened', 'Change color')]);
  m.snooze('2h');
  const hook = m.start(['gitlab-watcher.mjs']);
  await until(() => m.held().length === 1 && fs.existsSync(m.file('gitlab-watcher.lock')), 'the held update');
  await pause(500);
  m.snooze('off');
  const result = await Promise.race([hook.ended, pause(8000)]);
  assert.equal(result?.code, 2);
  assert.equal(fs.existsSync(m.file('gitlab-watcher.lock')), false);
});

test('a Wake server that stays silent does not delay held replies', { timeout: 30000 }, async t => {
  const m = machine(t, { WAKE_URL: 'https://wake.example' });
  fs.writeFileSync(m.file('cloudflared'), '#!/bin/sh\necho token\n', { mode: 0o700 });
  m.write('answer-waits.json', { body: { wait_id: 'w1' } });
  m.write('answer-w1.json', { body: { status: 'fired', change: { item: 'r1', summary: 'Blue, please.' } } });
  m.snooze('2h');
  const hook = m.start(['reply-waiter.mjs'], linearPost);
  await until(() => m.held().length === 1, 'the reply');
  m.write('hang', '');
  await pause(300);
  m.snooze('off');
  const { code, stderr } = await hook.ended;
  assert.equal(code, 2);
  assert.match(stderr, /Blue, please/);
});

test('Sentry checks by itself while snoozed instead of waiting on a Wake server', { timeout: 30000 }, async t => {
  const m = machine(t, { WAKE_URL: 'https://wake.example' });
  fs.writeFileSync(m.file('cloudflared'), '#!/bin/sh\necho token\n', { mode: 0o700 });
  m.configure('sentry', { source: 'wake', instances: { main: { url: 'https://errors.example', org: 'org' } }, projects: [{ instance: 'main', project: 'app', folder: m.dir }] });
  m.write('answer-waits.json', { body: { wait_id: 'w1' } });
  m.write('answer-w1.json', { body: { status: 'pending' } });
  const calls = () => (fs.existsSync(m.file('calls')) ? fs.readFileSync(m.file('calls'), 'utf8') : '');
  m.snooze('2h');
  m.start(['sentry-watcher.mjs']);
  await until(() => hits(calls(), '/issues/') > 3, 'several checks');
  assert.doesNotMatch(calls(), /api\/waits/);
  m.snooze('off');
  await until(() => calls().includes('api/waits'), 'the Wake server to be used again');
});

test('GitHub says after the snooze that it is signed out, though its watcher has stopped', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.configure('github', { repos: ['acme/app'], folders: { [m.dir]: 'acme/app' } });
  fs.writeFileSync(m.file('gh'), '#!/bin/sh\necho "HTTP 401" >&2\nexit 4\n', { mode: 0o700 });
  m.snooze('2h');
  const hook = m.start(['github-watcher.mjs']);
  await until(() => m.held().length === 1, 'the notice');
  await pause(300);
  assert.ok(hook.running());
  m.snooze('off');
  assert.match((await hook.ended).stderr, /gh is missing or signed out/);
});

test('batched peer messages held at the end of a turn arrive when the snooze ends', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.configure('profile', { preset: 'engineer', overrides: { peer: 'batch' } });
  m.peer('a', 'The schema moved.');
  m.snooze('2h');
  const hook = m.start(['peer-messages.mjs']);
  await until(() => m.held().length === 1, 'the message');
  await pause(300);
  assert.ok(hook.running());
  m.snooze('off');
  assert.match((await hook.ended).stderr, /The schema moved/);
});

test('the end of a Codex turn starts a release worker again if the first one died', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.snooze('2h');
  holdWakes('c', [heldRecord('Change color', { tool: 'codex' })], m.dir);
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.started(/wake-gate\.mjs release/) === 1, 'the worker');
  m.snooze('off');
  await until(() => m.queued().length === 1, 'the queued message');
});

test('a claimed update is offered once, and comes back only if it was not sent', t => {
  const dir = folder(t);
  const names = () => claimHeld('a', dir).map(({ text, interrupted }) => [text, interrupted]);
  const locked = () => fs.readdirSync(dir).some(name => name.endsWith('.lock'));
  holdWakes('a', [heldRecord('Change color')], dir);
  assert.deepEqual(names(), [['Change color', undefined]]);
  assert.deepEqual(names(), []);
  assert.ok(locked());
  returnUnsent();
  assert.equal(locked(), false);
  assert.deepEqual(names(), [['Change color', undefined]]);
  confirmSent();
  assert.equal(locked(), false);
  assert.deepEqual(names(), []);
});

test('a session never treats its own held updates as those of an ended session', t => {
  const dir = folder(t);
  holdWakes('a', [heldRecord('Change color', { queuedAt: new Date(Date.now() - 3 * hour).toISOString() })], dir);
  assert.deepEqual(claimAbandoned('a', () => true, dir), []);
  assert.equal(claimAbandoned('b', () => true, dir).length, 1);
  confirmSent();
});

test('only updates a snooze held are counted as held', t => {
  const dir = folder(t);
  runSnooze(['2h'], { dir });
  holdWakes('c', [heldRecord('Change color'), heldRecord('The schema moved.', { fresh: true })], dir);
  assert.match(runSnooze(['status'], { dir }), /Held so far: 1\./);
});

test('an ordinary handover keeps the time a reply first arrived', { timeout: 30000 }, async t => {
  const m = machine(t);
  const ago = ms => new Date(Date.now() - ms).toISOString();
  const thread = { service: 'linear', threadId: 'c1', commentId: 'c1', postedAt: ago(21 * hour) };
  const firstQueuedAt = ago(20 * hour);
  m.write('thread-pending-a.json', { session: 'a', replies: [{ id: 'linear:c1:r1:a:1', thread, reply: { id: 'r1', author: 'Sam', body: 'Blue, please.' }, owner: 'a', handovers: 1, queuedAt: ago(hour), firstQueuedAt }] });
  const { code, stderr } = await m.start(['reply-waiter.mjs'], { session_id: 'b', hook_event_name: 'Stop' }).ended;
  assert.equal(code, 2);
  assert.match(stderr, /Blue, please/);
  assert.equal(m.read('thread-pending-b.json').replies[0].firstQueuedAt, firstQueuedAt);
});

test('a refused reply is delivered once when the queue works again', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.write('refuse', '');
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  await m.start(['codex-reply-waiter.mjs', 'post'], codexPost).ended;
  await until(() => fs.existsSync(m.file('codex-sent-c.json')), 'the refusal');
  assert.deepEqual(m.held('c'), []);
  fs.rmSync(m.file('refuse'));
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.queued().length > 0, 'the queued reply');
  await pause(800);
  assert.equal(m.queued().filter(args => args[4].includes('Blue, please')).length, 1);
});

test('Codex says once that it lost a thread, and stops watching it', { timeout: 30000 }, async t => {
  const m = machine(t);
  let ahead = 0;
  const nextCheck = () => m.write('ahead', String(ahead += minute));
  const watched = () => m.read('codex-pending-c.json').length;
  m.write('answer-graphql.json', { status: 404, body: {} });
  await m.start(['codex-reply-waiter.mjs', 'post'], codexPost).ended;
  assert.equal(watched(), 1);
  await until(() => {
    nextCheck();
    return m.queued().length > 0;
  }, 'the notice');
  await until(() => watched() === 0, 'the wait to end');
  assert.match(m.queued()[0][4], /Linear/);
  assert.deepEqual(m.held('c'), []);
});

test('a refused peer message waits for the next turn end, then arrives once', { timeout: 30000 }, async t => {
  const m = machine(t);
  const store = peerStore(m.dir);
  registerPeerSession({ session: 'c', cwd: m.dir, tool: 'codex', mode: 'queue', store });
  registerPeerSession({ session: 'z', cwd: '/z', tool: 'claude', store });
  m.write('refuse', '');
  assert.match((await m.start(['cli.mjs', 'send', '--to', 'c', '--from-session', 'z', 'The schema moved.']).ended).stdout, /kept for its next turn end/);
  await pause(300);
  assert.equal(m.started(/wake-gate\.mjs release/), 0);
  fs.rmSync(m.file('refuse'));
  for (let turn = 0; turn < 2; turn += 1) await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.queued().length > 0, 'the queued message');
  await pause(300);
  assert.equal(m.queued().length, 1);
  assert.doesNotMatch(m.queued()[0][4], /cut short|snooze/);
});

test('a release worker outlasts a long snooze but does not retry a refused queue forever', { timeout: 30000 }, async t => {
  const aDayLater = async snoozed => {
    const m = machine(t);
    m.write('refuse', '');
    holdWakes('c', [heldRecord('Change color', { tool: 'codex' })], m.dir);
    if (snoozed) m.snooze('2d');
    const worker = m.start(['wake-gate.mjs', 'release', 'c']);
    await until(() => fs.existsSync(m.file('snooze-release-c.lock')), 'the worker');
    m.write('ahead', String(25 * hour));
    await Promise.race([worker.ended, pause(1500)]);
    assert.equal(m.held('c').length, 1);
    return worker.running();
  };
  assert.deepEqual([await aDayLater(true), await aDayLater(false)], [true, false]);
});

const repeatWarning = /An earlier delivery was cut short before it was confirmed/;

async function killWhileQueueing(m, child) {
  await until(() => fs.existsSync(m.file('codex-pid')), 'the queue command');
  assert.equal(m.held('c').length, 1);
  const codex = Number(fs.readFileSync(m.file('codex-pid'), 'utf8'));
  process.kill(child, 'SIGKILL');
  process.kill(codex, 'SIGKILL');
  fs.rmSync(m.file('stuck'));
  assert.deepEqual(m.queued(), []);
}

test('a release worker killed while codex queue runs loses nothing', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.write('stuck', '');
  holdWakes('c', [heldRecord('Change color', { tool: 'codex' })], m.dir);
  const worker = m.start(['wake-gate.mjs', 'release', 'c']);
  await killWhileQueueing(m, worker.child.pid);
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.queued().length === 1, 'the queued message');
  assert.match(m.queued()[0][4], repeatWarning);
  assert.equal(hits(m.queued()[0][4], /Change color/), 1);
  await pause(300);
  assert.equal(m.queued().length, 1);
  assert.deepEqual(m.held('c'), []);
});

test('a running Codex watcher notices that its release worker was killed', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.gitlab();
  m.snooze('2h');
  holdWakes('c', [heldRecord('Change color', { tool: 'codex' })], m.dir);
  m.start(['codex-watchers.mjs', 'c', m.dir]);
  await until(() => m.started(/wake-gate\.mjs release/) === 1, 'the worker');
  const lock = m.file('snooze-release-c.lock');
  const worker = await until(() => fs.existsSync(lock) && Number(fs.readFileSync(lock, 'utf8')), 'its lock');
  process.kill(worker, 'SIGKILL');
  await until(() => m.started(/wake-gate\.mjs release/) === 2, 'another worker');
});

test('a peer send killed while codex queue runs keeps the message', { timeout: 30000 }, async t => {
  const m = machine(t);
  const store = peerStore(m.dir);
  registerPeerSession({ session: 'c', cwd: m.dir, tool: 'codex', mode: 'queue', store });
  registerPeerSession({ session: 'z', cwd: '/z', tool: 'claude', store });
  m.write('stuck', '');
  const send = m.start(['cli.mjs', 'send', '--to', 'c', '--from-session', 'z', 'The schema moved.']);
  await killWhileQueueing(m, send.child.pid);
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.queued().length === 1, 'the queued message');
  assert.match(m.queued()[0][4], repeatWarning);
  assert.match(m.queued()[0][4], /The schema moved/);
  assert.doesNotMatch(m.queued()[0][4], /snooze/);
});

for (const [who, session, setUp] of [
  ['of its own session', 'a', () => {}],
  ['taken over from an ended session', 'b', m => m.ended(31 * minute)],
]) {
  test(`a Claude hook killed while it writes held updates ${who} loses nothing`, { timeout: 30000 }, async t => {
    const m = machine(t);
    m.gitlab();
    m.holdFor('a', heldRecord('Change color'));
    setUp(m);
    m.write('stop-writing', '');
    const hook = m.start(['gitlab-watcher.mjs'], { session_id: session });
    await until(() => fs.existsSync(m.file('writing')), 'the hook to start writing');
    assert.equal(m.held().length, 1);
    hook.child.kill('SIGKILL');
    await hook.ended;
    fs.rmSync(m.file('stop-writing'));
    const { code, stderr } = await m.start(['gitlab-watcher.mjs'], { session_id: session }).ended;
    assert.equal(code, 2);
    assert.match(stderr, repeatWarning);
    assert.equal(hits(stderr, /Change color/), 1);
    assert.deepEqual(m.held(), []);
  });
}

test('a Codex Stop hook killed before its output is confirmed hands everything over again', { timeout: 30000 }, async t => {
  const m = machine(t, { REPLY_WAITER_CODEX_MODE: 'stop' });
  holdWakes('c', [heldRecord('Change color', { tool: 'codex' })], m.dir);
  m.peer('c', 'The schema moved.');
  const stop = () => m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' });
  m.write('stop-writing', '');
  const hook = stop();
  await until(() => fs.existsSync(m.file('writing')), 'the hook to start writing');
  assert.equal(m.held('c').length, 2);
  hook.child.kill('SIGKILL');
  await hook.ended;
  fs.rmSync(m.file('stop-writing'));
  const { reason } = JSON.parse((await stop().ended).stdout);
  for (const text of [/Change color/, /The schema moved/, repeatWarning]) assert.equal(hits(reason, text), 1);
  assert.equal((await stop().ended).stdout, '');
});

test('processes that release at the same moment deliver once', { timeout: 60000 }, async t => {
  const m = machine(t);
  m.gitlab();
  for (let round = 1; round <= 5; round += 1) {
    holdWakes('a', [heldRecord(`Change ${round}`)], m.dir);
    const hooks = ['gitlab-watcher.mjs', 'peer-messages.mjs', 'reply-waiter.mjs'].map(name => m.start([name], { hook_event_name: 'Stop' }));
    await until(() => m.held().length === 0, 'the release');
    await pause(200);
    for (const { child } of hooks.filter(hook => hook.running())) child.kill('SIGKILL');
    const results = await Promise.all(hooks.map(hook => hook.ended));
    assert.equal(results.filter(({ stderr }) => stderr.includes(`Change ${round}`)).length, 1);
  }
  holdWakes('c', [heldRecord('Change color', { tool: 'codex' })], m.dir);
  m.write('slow', '');
  const workers = [1, 2, 3].map(() => m.start(['-e', `import(${JSON.stringify(path.join(root, 'wake-gate.mjs'))}).then(({ queueWake }) => queueWake(null, { session: 'c' }))`]));
  await Promise.all(workers.map(({ ended }) => ended));
  await until(() => m.held('c').length === 0, 'the queue');
  await pause(300);
  assert.equal(m.queued().length, 1);
});

test('a hook whose session is gone leaves held updates alone', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.snooze('2h');
  m.peer('a', 'The schema moved.');
  const script = `const child = require('node:child_process').spawn(process.execPath, ['peer-messages.mjs'], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
    child.stdin.end(JSON.stringify({ session_id: 'a', cwd: process.env.HOME })); console.log(child.pid); setTimeout(() => {}, 60000);`;
  const parent = spawn(process.execPath, ['-e', script], { cwd: root, env: m.env, stdio: ['ignore', 'pipe', 'inherit'] });
  const [data] = await once(parent.stdout, 'data');
  const orphan = Number(String(data));
  t.after(() => { try { process.kill(orphan, 'SIGKILL'); } catch { return; } });
  await until(() => m.held().length === 1, 'the message');
  parent.kill('SIGKILL');
  await once(parent, 'exit');
  m.snooze('off');
  await pause(700);
  assert.equal(m.held().length, 1);
  const resumed = await m.start(['peer-messages.mjs']).ended;
  assert.equal(resumed.code, 2);
  assert.match(resumed.stderr, /The schema moved/);
});

test('a large backlog arrives in parts instead of failing, and loses nothing', t => {
  const dir = folder(t);
  const nextPart = () => {
    const records = claimHeld('a', dir);
    confirmSent();
    return records;
  };
  holdWakes('a', ['1', '2', '3'].map(text => heldRecord(text.repeat(40 * 1024))), dir);
  assert.deepEqual(nextPart().map(({ text }) => text[0]), ['1']);
  assert.deepEqual(nextPart().map(({ text }) => text[0]), ['2']);
  assert.deepEqual(nextPart().map(({ text }) => text[0]), ['3']);
  assert.deepEqual(nextPart(), []);
});

test('deadlines that fall inside a snooze move past its end, and others stay', async t => {
  const dir = folder(t);
  const now = Date.now();
  runSnooze(['2d'], { dir, now });
  const later = now + 2 * day + 10 * minute;
  assert.equal(afterSnooze(now + hour, dir, now), later);
  assert.equal(afterSnooze(now - 1, dir, now), now - 1);
  assert.equal(afterSnooze(now + 3 * day, dir, now), now + 3 * day);
  runSnooze(['off'], { dir, now: now + 2 * hour });
  assert.equal(afterSnooze(now + hour, dir, now + 2 * hour), now + 2 * hour + 10 * minute);

  let clock = now;
  const watch = { giveUpAt: now + day };
  const poll = async () => (clock > now + 30 * hour ? { reply: 'late' } : null);
  const wait = deadlineOf => nextThreadEvent({ watches: [watch], poll, pause: async () => { clock += hour; }, pollMs: 1, clock: () => clock, ...deadlineOf });
  assert.equal(await wait({}), null);
  clock = now;
  assert.equal((await wait({ deadlineOf: ({ giveUpAt }) => afterSnooze(giveUpAt, dir.concat('/none'), clock) ?? 0 }))?.reply, undefined);
  runSnooze(['2d'], { dir, now });
  clock = now;
  assert.equal((await wait({ deadlineOf: ({ giveUpAt }) => afterSnooze(giveUpAt, dir, clock) })).reply, 'late');
});

test('a wait that would end during the snooze still delivers its reply', { timeout: 30000 }, async t => {
  const m = machine(t);
  m.write('snooze.json', { since: new Date(Date.now() - 2 * hour).toISOString(), until: new Date(Date.now() + hour).toISOString(), except: [] });
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  const thread = { service: 'linear', threadId: 'c1', commentId: 'c1', postedAt: new Date(Date.now() - 25 * hour).toISOString() };
  m.write('watch-a-linear-c1.json', { id: 'a-linear-c1', session: 'a', thread, giveUpAt: Date.now() - hour });
  const hook = m.start(['reply-waiter.mjs'], { hook_event_name: 'Stop' });
  await until(() => m.held().length === 1, 'the reply');
  m.snooze('off');
  assert.match((await hook.ended).stderr, /Blue, please/);
});

test('Codex waits that end during a snooze stay live until it is over', t => {
  const dir = folder(t);
  const previous = process.env.REPLY_WAITER_STATE_DIR;
  process.env.REPLY_WAITER_STATE_DIR = dir;
  t.after(() => (previous === undefined ? delete process.env.REPLY_WAITER_STATE_DIR : (process.env.REPLY_WAITER_STATE_DIR = previous)));
  const now = Date.now();
  const thread = { service: 'linear', postedAt: new Date(now).toISOString() };
  const old = { service: 'linear', postedAt: new Date(now - 2 * day).toISOString() };
  assert.deepEqual(liveThreads([thread], now + 25 * hour), []);
  runSnooze(['2d'], { dir, now });
  assert.deepEqual(liveThreads([thread, old], now + 25 * hour), [thread]);
  assert.deepEqual(liveThreads([thread], now + 49 * hour), []);
});

test('a snoozed session still counts as open after a day without a turn', { timeout: 30000 }, async t => {
  const m = machine(t);
  const seenAt = new Date(Date.now() - 23 * hour).toISOString();
  m.write('sentry-sessions.json', { a: { seenAt, cwd: '/a' }, b: { seenAt, cwd: '/b' } });
  const hook = m.start(['peer-messages.mjs']);
  await until(() => fs.existsSync(m.file('peer-session-a.lock')), 'the wait');
  await pause(300);
  assert.equal(m.read('sentry-sessions.json').a.seenAt, seenAt);
  m.snooze('2d');
  await until(() => m.read('sentry-sessions.json').a.seenAt !== seenAt, 'a fresh time');
  assert.equal(m.read('sentry-sessions.json').a.cwd, '/a');
  assert.equal(m.read('sentry-sessions.json').b.seenAt, seenAt);
  assert.ok(hook.running());
});

const waiting = {
  github: { hook: 'github-watcher.mjs', config: dir => ({ repos: ['acme/app'], folders: { [dir]: 'acme/app' } }) },
  gitlab: { hook: 'gitlab-watcher.mjs', config: dir => ({ projects: [{ host: 'gitlab.example', project: 'acme/app', folder: dir }] }) },
  sentry: { hook: 'sentry-watcher.mjs', config: dir => ({ instances: { main: { url: 'https://errors.example', org: 'org' } }, projects: [{ instance: 'main', project: 'app', folder: dir }] }) },
  granola: { hook: 'granola-watcher.mjs', config: () => ({ titles: ['planning'] }) },
  slack: { hook: 'slack-watcher.mjs', config: dir => ({ ownerUserId: 'U1', channels: ['C1'], folder: dir }), prepare: m => {
    m.write('answer-auth.test.json', { body: { ok: true, user_id: 'U1', team_id: 'T1' } });
    m.write('answer-conversations.history.json', { body: { ok: true, messages: [] } });
  } },
  peers: { hook: 'peer-messages.mjs' },
  deploy: { hook: 'deploy-watcher.mjs', prepare: m => m.write('deploy-watch-w.json', { id: 'w', session: 'a', provider: 'github', target: {}, merge: { via: 'github', repo: 'acme/app', pull: '4' }, startedAt: new Date().toISOString(), giveUpAt: new Date(Date.now() + 9 * day).toISOString() }) },
  'a second session': { hook: 'gitlab-watcher.mjs', config: dir => ({ projects: [{ host: 'gitlab.example', project: 'acme/app', folder: dir }] }), prepare: m => m.write('gitlab-watcher.lock', String(process.pid)) },
  'the Codex worker': { hook: 'codex-watchers.mjs', args: dir => ['c', dir], config: dir => ({ projects: [{ host: 'gitlab.example', project: 'acme/app', folder: dir }], agents: ['codex'] }), name: 'gitlab' },
};

for (const [name, { hook, config, prepare, args, name: configName = hook.split('-')[0] }] of Object.entries(waiting)) {
  test(`${name}: waiting goes on past a day while snoozed, and ends without a snooze`, { timeout: 30000 }, async t => {
    const endsAfterADay = async snoozed => {
      const m = machine(t);
      fs.writeFileSync(m.file('gh'), '#!/bin/sh\ncase "$*" in *user*) echo \'[{"login":"reader"}]\' ;; *) echo "[]" ;; esac\n', { mode: 0o700 });
      if (config) m.configure(configName, config(m.dir));
      prepare?.(m);
      if (snoozed) m.snooze('2d');
      const wait = m.start([hook, ...(args?.(m.dir) ?? [])]);
      await pause(500);
      assert.ok(wait.running());
      m.write('ahead', String(25 * hour));
      const ended = await Promise.race([wait.ended, pause(snoozed ? 1200 : 15000)]);
      return Boolean(ended);
    };
    assert.deepEqual([await endsAfterADay(true), await endsAfterADay(false)], [false, true]);
  });
}

const codexPost = { ...linearPost, session_id: 'c' };

test('Codex queue mode holds replies, watcher updates and peer messages, then queues one message', { timeout: 40000 }, async t => {
  const m = machine(t);
  m.gitlab();
  m.pending([event('opened', 'Change color')], 'c');
  m.snooze('2h');
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  await m.start(['codex-reply-waiter.mjs', 'post'], codexPost).ended;
  await until(() => m.held('c').length === 1, 'the reply');
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.held('c').length === 2, 'the watcher update');
  const store = peerStore(m.dir);
  registerPeerSession({ session: 'c', cwd: m.dir, tool: 'codex', mode: 'queue', store });
  registerPeerSession({ session: 'z', cwd: '/z', tool: 'claude', store });
  const sent = execFileSync(process.execPath, [cli, 'send', '--to', 'c', '--from-session', 'z', 'The schema moved.'], { env: m.env, encoding: 'utf8' });
  assert.match(sent, /a snooze is on, so it arrives after/);
  assert.equal(m.held('c').length, 3);
  assert.deepEqual(m.queued(), []);
  m.write('refuse', '');
  m.snooze('off');
  await pause(6000);
  assert.deepEqual(m.queued(), []);
  await until(() => m.held('c').length === 3, 'the refused updates to be kept');
  fs.rmSync(m.file('refuse'));
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.queued().length > 0, 'the queued message');
  const [message] = m.queued().map(args => args[4]);
  assert.match(message, /A snooze held 3 updates/);
  for (const text of [/Blue, please/, /Change color/, /The schema moved/]) assert.equal(hits(message, text), 1);
  await pause(500);
  assert.equal(m.queued().length, 1);
});

test('Codex Stop mode stays silent while snoozed and hands everything over at a later turn end', { timeout: 40000 }, async t => {
  const m = machine(t, { REPLY_WAITER_CODEX_MODE: 'stop', REPLY_WAITER_CODEX_WAIT_SECONDS: '2' });
  m.gitlab();
  m.pending([event('opened', 'Change color')], 'c');
  m.peer('c', 'The schema moved.');
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  await m.start(['codex-reply-waiter.mjs', 'post'], codexPost).ended;
  m.snooze('2h');
  const stop = () => m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  assert.equal((await stop()).stdout, '');
  assert.equal(m.held('c').length, 3);
  assert.equal((await stop()).stdout, '');
  assert.equal(m.held('c').length, 3);
  m.snooze('off');
  const { reason } = JSON.parse((await stop()).stdout);
  for (const text of [/Blue, please/, /Change color/, /The schema moved/]) assert.equal(hits(reason, text), 1);
  assert.deepEqual(m.held('c'), []);
});

test('Codex Stop mode returns held updates when the snooze ends during the wait, and excepted ones at once', { timeout: 40000 }, async t => {
  const m = machine(t, { REPLY_WAITER_CODEX_MODE: 'stop', REPLY_WAITER_CODEX_WAIT_SECONDS: '15' });
  m.write('answer-graphql.json', linearAnswer('Blue, please.'));
  await m.start(['codex-reply-waiter.mjs', 'post'], codexPost).ended;
  m.snooze('2h');
  const hook = m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' });
  await until(() => m.held('c').length === 1, 'the reply');
  m.snooze('off');
  assert.match(JSON.parse((await hook.ended).stdout).reason, /A snooze held 1 update[\s\S]*Blue, please/);
  m.snooze('2h', '--except', 'peer');
  m.peer('c', 'The schema moved.');
  assert.match(JSON.parse((await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended).stdout).reason, /The schema moved/);
});

test('a Codex message kept from a refused queue is held too once a snooze starts', { timeout: 40000 }, async t => {
  const m = machine(t);
  m.gitlab();
  m.pending([event('opened', 'Change color')], 'c');
  m.write('refuse', '');
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => fs.existsSync(m.file('codex-wakes/c/ready-gitlab.json')), 'the kept message');
  await stopWorkers(m.dir);
  m.snooze('2h');
  await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended;
  await until(() => m.held('c').length === 1, 'the held message');
  fs.rmSync(m.file('refuse'));
  await pause(500);
  assert.deepEqual(m.queued(), []);
});

test('Codex notices are held', { timeout: 40000 }, async t => {
  const m = machine(t, { LINEAR_API_KEY: '' });
  await m.start(['codex-reply-waiter.mjs', 'post'], codexPost).ended;
  m.snooze('2h');
  assert.equal((await m.start(['codex-reply-waiter.mjs', 'stop'], { session_id: 'c' }).ended).stdout, '');
  assert.match(m.held('c')[0].text, /No Linear key/);
  m.snooze('off');
  await until(() => m.queued().length === 1, 'the queued notice');
});

test('doctor explains the silence', t => {
  const m = machine(t);
  const env = { ...m.env, PATH: `${m.dir}:/usr/bin:/bin` };
  const doctor = (...args) => spawnSync(process.execPath, [cli, 'doctor', ...args], { env, encoding: 'utf8' }).stdout;
  assert.doesNotMatch(doctor(), /snooze/i);
  execFileSync(process.execPath, [cli, 'install', '--only', 'peers'], { env });
  m.snooze('2d', '--except', 'deploy');
  holdWakes('a', [heldRecord('Change color')], m.dir);
  assert.match(doctor(), /Snoozed until \w+ \d\d:\d\d\. Only deploy gets through\. Held so far: 1\.\nEnd it with/);
  assert.doesNotMatch(doctor(), /stops your hooks/);
  const settings = m.file('.claude/settings.json');
  fs.writeFileSync(settings, fs.readFileSync(settings, 'utf8').replaceAll('691200', '86400'));
  assert.match(doctor(), /Claude Code stops your hooks after 24h, before the snooze ends/);
  const { snooze } = JSON.parse(doctor('--json'));
  assert.deepEqual([snooze.except, snooze.held, snooze.hooksStopAfterHours], [['deploy'], 1, 24]);
});

test('sendPeer says when an excepted message arrives as usual', t => {
  const m = machine(t);
  const store = peerStore(m.dir);
  for (const session of ['a', 'z']) registerPeerSession({ session, cwd: `/${session}`, tool: 'claude', store });
  assert.ok(sendPeer({ to: 'a', fromSession: 'z', body: 'Hello there.', store, profile: null }).message);
  const send = () => execFileSync(process.execPath, [cli, 'send', '--to', 'a', '--from-session', 'z', 'The build is green.'], { env: m.env, encoding: 'utf8' });
  m.snooze('2h', '--except', 'peer');
  assert.match(send(), /delivered when it is idle/);
  m.snooze('2h');
  assert.match(send(), /arrives after/);
});

test('only the wake gate can wake a session', () => {
  const sources = fs.readdirSync(root).filter(name => name.endsWith('.mjs'));
  const using = pattern => sources.filter(name => pattern.test(fs.readFileSync(path.join(root, name), 'utf8')));
  assert.deepEqual(using(/\bwakeSession\b|asyncRewakeExitCode|process\.exit\(2\)/), ['wake-gate.mjs']);
  assert.deepEqual(using(/spawnSync\(process\.env\.REPLY_WAITER_CODEX_BIN/), ['wake-gate.mjs']);
  assert.deepEqual(using(/\brunQueue\(/), ['wake-gate.mjs']);
  assert.ok(Object.keys(eventKinds).includes('reply'));
});
