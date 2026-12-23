import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { amadanActivity, amadanCredential, amadanSignInProblem } from '../amadan-source.mjs';
import { addPending, readPending } from '../codex-reply-waiter.mjs';
import { watcherPolls } from '../codex-watchers.mjs';
import { failingNotice, missingKey, runThreadHook, threadCredential } from '../reply-waiter.mjs';
import { markSeen, queueDelivery, startWatch, threadStore } from '../thread-routing.mjs';

const root = path.resolve(import.meta.dirname, '..');
const dayMs = 24 * 60 * 60 * 1000;
const hub = 'https://git.example.com';
const start = Date.parse('2026-12-01T10:00:00Z');
const at = days => new Date(start + days * dayMs).toISOString();
const discussion = (id = '7', postedAt = at(0)) => ({
  service: 'amadan', hub, repo: 'acme/widgets', discussion: id, branch: null, agentSession: 'a',
  commentId: `acme/widgets#${id}`, threadId: `acme/widgets#${id}`, postedAt, where: `${hub}/acme/widgets/-/discussion/${id}`,
});
const branch = (name, postedAt = at(0)) => ({ ...discussion('12', postedAt), branch: name, threadId: `acme/widgets@${name}`, where: `${hub}/acme/widgets/-/branch/${name}` });
const linear = (postedAt = at(0)) => ({ service: 'linear', commentId: 'c1', threadId: 'c1', postedAt, where: 'ENG-42' });
const answer = createdAt => ({ id: '7:2', body: 'Use the second option', author: 'Sam', byApp: false, createdAt });

const temporary = t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'amadan-waits-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return home;
};

const withEnv = (t, values) => {
  const saved = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
};

const standIn = (t, { signedIn = true, install = true } = {}) => {
  const home = temporary(t);
  const file = name => path.join(home, name);
  const show = posts => fs.writeFileSync(file('show.json'), JSON.stringify({ discussion: { id: 7, state: 'open' }, posts }));
  const cli = () => fs.writeFileSync(file('amadan'), [
    '#!/bin/sh',
    `echo "$*" >> "${file('calls')}"`,
    'case "$*" in',
    `  hub) echo ${hub} ;;`,
    `  "auth whoami") [ -f "${file('signed-in')}" ] || { echo "amadan: not logged in to $AMADAN_HUB" >&2; exit 1; }; echo reader ;;`,
    `  "discuss show"*) cat "${file('show.json')}" ;;`,
    '  "discuss list"*) echo "[]" ;;',
    '  "ci status"*) echo "acme/widgets @ 3f2a9c1 (branch x): CI running"; exit 2 ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'), { mode: 0o700 });
  if (install) cli();
  if (signedIn) fs.writeFileSync(file('signed-in'), '');
  show([]);
  fs.writeFileSync(file('skip.mjs'), [
    "import timers from 'node:timers/promises';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const realNow = Date.now;',
    'const realPause = timers.setTimeout;',
    'const speed = Number(process.env.SPEED ?? 0);',
    'let skipped = 0;',
    'Date.now = () => realNow() + skipped;',
    'timers.setTimeout = async ms => { skipped += ms * speed; await realPause(25); };',
    'syncBuiltinESMExports();',
  ].join('\n'));
  const env = { HOME: home, PATH: `${home}:/usr/bin:/bin`, REPLY_WAITER_STATE_DIR: home, NODE_OPTIONS: `--import=${JSON.stringify(file('skip.mjs'))}` };
  const run = (args, input, extra = {}) =>
    new Promise(resolve => {
      const child = execFile(process.execPath, args, { cwd: root, env: { ...env, ...extra }, timeout: 6000, killSignal: 'SIGKILL' }, (error, stdout, stderr) =>
        resolve({ code: error ? (error.code ?? -1) : 0, stdout, stderr }));
      child.stdin.end(JSON.stringify(input));
    });
  const post = {
    session_id: 'a', hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: home,
    tool_input: { command: 'amadan discuss reply acme/widgets 7 -body "Which?"' }, tool_response: { stdout: 'Replied to discussion 7.\n' },
  };
  const stop = { session_id: 'a', hook_event_name: 'Stop', cwd: home };
  const calls = () => (fs.existsSync(file('calls')) ? fs.readFileSync(file('calls'), 'utf8').trim().split('\n') : []);
  const reply = () => show([{ id: 2, author: 'Sam', body: 'Use the second option', created: Math.floor(Date.now() / 1000) + 1 }]);
  return { home, file, cli, env, run, post, stop, calls, reply, store: threadStore(home) };
};

const until = async (done, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!done() && Date.now() < deadline) await pause(20);
  return done();
};

test('Amadan discussions and branches are watched for 14 days; the inbox and every other service for one', t => {
  const store = threadStore(temporary(t));
  const days = thread => (startWatch(store, { session: 'a', thread, now: start }).giveUpAt - start) / dayMs;
  assert.equal(days(discussion()), 14);
  assert.equal(days(branch('fix')), 14);
  assert.equal(days({ ...discussion(), inbox: true, threadId: 'acme/widgets:inbox' }), 1);
  assert.equal(days(linear()), 1);
});

test('a wait whose process was stopped is picked up by the same session ten days later, and ends after 14', async t => {
  const store = threadStore(temporary(t));
  startWatch(store, { session: 'a', thread: discussion(), now: start, pid: 2 ** 30 });
  startWatch(store, { session: 'a', thread: linear(), now: start, pid: 2 ** 30 });
  const polled = [];
  const run = days => {
    let time = start + days * dayMs;
    return runThreadHook({
      session: 'a', store, now: () => time, credentialFor: () => 'key', agentCommentIds: () => [],
      pause: async () => { throw new Error('still waiting'); },
      fetchActivity: async thread => {
        polled.push(thread.service);
        return { replies: days > 9 ? [answer(at(9))] : [] };
      },
    });
  };
  await assert.rejects(run(3), /still waiting/);
  assert.match((await run(10)).message, /Use the second option/);
  assert.deepEqual(polled, ['amadan', 'amadan']);
  assert.equal(await run(14.1), null);
  assert.equal(store.json.filesOf('watch').length, 0);
});

test('a hook killed by its timeout leaves the wait for the next hook run in the session', async t => {
  const f = standIn(t);
  const waiter = spawn(process.execPath, ['reply-waiter.mjs'], { cwd: root, env: f.env, stdio: ['pipe', 'ignore', 'ignore'] });
  waiter.stdin.end(JSON.stringify(f.post));
  assert.ok(await until(() => f.calls().some(call => call.startsWith('discuss show'))));
  waiter.kill('SIGKILL');
  await new Promise(resolve => waiter.once('close', resolve));
  f.reply();
  const resumed = await f.run(['reply-waiter.mjs'], f.stop);
  assert.equal(resumed.code, 2, resumed.stderr);
  assert.match(resumed.stderr, /Use the second option/);
});

test('a reply that arrives after the session ended is kept for it when it resumes', async t => {
  const f = standIn(t);
  const wrapper = [
    "import { spawn } from 'node:child_process';",
    "const hook = spawn(process.execPath, ['reply-waiter.mjs'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });",
    `hook.stdin.end(${JSON.stringify(JSON.stringify(f.post))});`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const session = spawn(process.execPath, ['--input-type=module', '-e', wrapper], { cwd: root, env: f.env, stdio: 'ignore' });
  assert.ok(await until(() => f.calls().some(call => call.startsWith('discuss show'))));
  const lock = f.store.json.filesOf('watch')[0].replace('watch-', 'wait-').replace(/\.json$/, '.lock');
  session.kill('SIGKILL');
  await new Promise(resolve => session.once('close', resolve));
  await until(() => !fs.existsSync(lock), 3000);
  f.reply();
  await pause(500);
  const resumed = await f.run(['reply-waiter.mjs'], f.stop);
  assert.equal(resumed.code, 2, resumed.stderr);
  assert.match(resumed.stderr, /Amadan: Sam replied .*\n> Use the second option/);
});

test('when another session took over the wait of one that ended, it gets the reply and the first is not told twice', async t => {
  const store = threadStore(temporary(t));
  startWatch(store, { session: 'a', thread: discussion(), now: start, pid: 2 ** 30 });
  const run = (session, days) => runThreadHook({
    session, store, now: () => start + days * dayMs, credentialFor: () => 'key', agentCommentIds: () => [],
    pause: async () => { throw new Error('still waiting'); }, fetchActivity: async () => ({ replies: [answer(at(2))] }),
  });
  assert.match((await run('b', 3)).message, /in a thread that a session which has ended .*\n> Use the second option/);
  markSeen(store, 'b', start + 3.01 * dayMs);
  await assert.rejects(run('a', 4), /still waiting/);
  assert.equal(fs.existsSync(store.digestFile), false);
});

test('an Amadan reply no session read is handed over for 14 days, then goes to the digest', async t => {
  const store = threadStore(temporary(t));
  const queue = thread => queueDelivery(store, { session: 'a', thread, reply: answer(at(0)), owner: 'a', now: start });
  const next = (session, days) => runThreadHook({ session, store, now: () => start + days * dayMs, credentialFor: () => 'key' });
  queue(discussion());
  queue(linear());
  const taken = await next('b', 3);
  assert.match(taken.message, /^Amadan: Sam/);
  assert.doesNotMatch(taken.message, /Linear/);
  assert.match(fs.readFileSync(store.digestFile, 'utf8'), /ENG-42.*no session read it within a day/);
  assert.equal(await next('c', 15), null);
  assert.match(fs.readFileSync(store.digestFile, 'utf8'), /discussion\/7.*no session read it within 14 days/);
});

test('Codex keeps an Amadan thread for 14 days and delivers a late reply', async t => {
  const f = standIn(t);
  withEnv(t, { REPLY_WAITER_STATE_DIR: f.home });
  const ago = days => new Date(Date.now() - days * dayMs).toISOString();
  for (const thread of [discussion('7', ago(10)), linear(ago(10))]) addPending('a', thread);
  for (const thread of [discussion('7', ago(1)), linear(ago(1))]) addPending('a', thread);
  assert.deepEqual(readPending('a').map(({ service, since }) => [service, Boolean(since)]), [['amadan', true], ['linear', false]]);
  addPending('late', discussion('7', ago(13)));
  addPending('over', discussion('7', ago(15)));
  f.reply();
  const env = { REPLY_WAITER_CODEX_MODE: 'stop', REPLY_WAITER_CODEX_WAIT_SECONDS: '5' };
  const late = await f.run(['codex-reply-waiter.mjs', 'stop'], { session_id: 'late' }, env);
  assert.match(late.stdout, /Use the second option/, late.stderr);
  assert.equal((await f.run(['codex-reply-waiter.mjs', 'stop'], { session_id: 'over' }, env)).stdout, '');
});

test('past its first day the Codex watcher follows only Amadan branches that are still being waited on', t => {
  const f = standIn(t);
  withEnv(t, { REPLY_WAITER_STATE_DIR: f.home, HOME: f.home });
  fs.mkdirSync(f.file('.config/reply-waiter'), { recursive: true });
  fs.writeFileSync(f.file('.config/reply-waiter/granola.json'), '{}');
  const polls = () => watcherPolls({ session_id: 'a', cwd: f.home }, [], true, Date.now() - 1);
  assert.ok(watcherPolls({ session_id: 'a', cwd: f.home }, [], true, Date.now() + dayMs));
  assert.equal(polls(), null);
  startWatch(f.store, { session: 'b', thread: branch('other'), now: Date.now(), pid: 2 ** 30 });
  assert.equal(polls(), null);
  startWatch(f.store, { session: 'a', thread: branch('fix'), now: Date.now(), pid: 2 ** 30 });
  assert.ok(polls());
});

test('the Codex watcher process keeps polling a branch beyond one day and stops when the wait ends', async t => {
  const f = standIn(t);
  startWatch(f.store, { session: 'a', thread: branch('fix'), agent: 'codex', now: Date.now() - 11 * dayMs, pid: 2 ** 30 });
  const speed = String((8 * 60 * 60 * 1000) / 30000);
  const worker = spawn(process.execPath, ['codex-watchers.mjs', 'a', f.home, 'amadan'], { cwd: root, env: { ...f.env, SPEED: speed }, stdio: 'ignore' });
  const ended = new Promise(resolve => worker.once('close', resolve));
  const guard = setTimeout(() => worker.kill('SIGKILL'), 20000);
  assert.equal(await ended, 0);
  clearTimeout(guard);
  const rounds = f.calls().filter(call => call.startsWith('ci status')).length;
  assert.ok(rounds >= 7 && rounds <= 12, String(rounds));
});

test('branches in one repo share one list call per poll; other reads stay one per thread', async t => {
  const f = standIn(t);
  withEnv(t, { PATH: f.env.PATH });
  const poll = async (threads, rounds) => {
    const store = threadStore(temporary(t));
    for (const thread of threads) startWatch(store, { session: 'a', thread, now: start, pid: 2 ** 30 });
    fs.rmSync(f.file('calls'), { force: true });
    let left = rounds;
    await assert.rejects(runThreadHook({
      session: 'a', store, now: () => start + 1000, credentialFor: () => 'amadan-cli', agentCommentIds: () => [],
      pause: async () => { if (--left === 0) throw new Error('still waiting'); },
    }), /still waiting/);
    return f.calls().map(call => call.replace(/ -json$/, '')).sort();
  };
  assert.deepEqual(await poll([branch('one'), branch('two'), branch('three'), discussion('7'), discussion('8')], 2), [
    'ci status acme/widgets -branch one', 'ci status acme/widgets -branch one', 'ci status acme/widgets -branch three', 'ci status acme/widgets -branch three',
    'ci status acme/widgets -branch two', 'ci status acme/widgets -branch two',
    'discuss list acme/widgets -state all', 'discuss list acme/widgets -state all',
    'discuss show acme/widgets 7', 'discuss show acme/widgets 7', 'discuss show acme/widgets 8', 'discuss show acme/widgets 8',
  ]);
  assert.deepEqual(await poll([branch('one'), { ...branch('two'), repo: 'acme/tools' }], 1), [
    'ci status acme/tools -branch two', 'ci status acme/widgets -branch one',
    'discuss list acme/tools -branch two -state all', 'discuss list acme/widgets -branch one -state all',
  ]);
});

test('one process holding two waits on the same branch reads that branch once and delivers its replies once', async t => {
  const f = standIn(t);
  withEnv(t, { PATH: f.env.PATH });
  const opened = JSON.stringify([{ id: 9, title: 'Please rename it', state: 'open', author: 'Sam', created: start / 1000 + 60 }]);
  const script = fs.readFileSync(f.file('amadan'), 'utf8');
  fs.writeFileSync(f.file('amadan'), script.replace(`"discuss list"*) echo "[]"`, `"discuss list"*"-branch fix"*) echo '${opened}'`), { mode: 0o700 });
  for (const session of ['a', 'b']) startWatch(f.store, { session, thread: branch('fix'), now: start, pid: 2 ** 30 });
  let rounds = 0;
  const run = () => runThreadHook({
    session: 'a', store: f.store, now: () => start + dayMs, credentialFor: () => 'amadan-cli', agentCommentIds: () => [],
    pause: async () => { if (++rounds > 1) throw new Error('still waiting'); },
  });
  assert.match((await run()).message, /Please rename it/);
  assert.deepEqual(f.calls().filter(call => call.startsWith('discuss list')), ['discuss list acme/widgets -branch fix -state all -json']);
  assert.doesNotMatch((await run().catch(() => null))?.message ?? '', /Please rename it/);
});

test('a shared list still gives each branch only its own discussions', async () => {
  const items = ['one', 'two'].map((name, id) => ({ id: id + 1, title: `About ${name}`, state: 'open', author: 'Sam', branch: name, created: start / 1000 + 60 }));
  const cli = async args => (args[1] === 'list' ? { code: 0, stdout: JSON.stringify(items), stderr: '' } : { code: 0, stdout: 'acme/widgets @ 3f2a9c1 (branch x): CI passed\n', stderr: '' });
  const { replies } = await amadanActivity(branch('two'), cli, { sharedList: true });
  assert.deepEqual(replies.map(item => item.body), ['About two']);
});

test('a missing CLI, a missing sign-in and an unreachable hub are told apart', t => {
  const failing = error => () => { throw Object.assign(new Error('Command failed'), error); };
  assert.equal(amadanSignInProblem({}, () => 'reader\n'), null);
  assert.equal(amadanSignInProblem({}, failing({ code: 'ENOENT' })), 'missing');
  assert.equal(amadanSignInProblem({}, failing({ status: 1, stderr: 'amadan: not logged in to https://git.example.com' })), 'signed-out');
  assert.equal(amadanSignInProblem({}, failing({ status: 1, stderr: 'amadan: could not reach https://git.example.com' })), 'unreachable');
  assert.equal(amadanCredential({}, failing({ status: 1, stderr: 'amadan: could not reach https://git.example.com' })), 'amadan-cli');
  const f = standIn(t, { signedIn: false });
  withEnv(t, { PATH: f.env.PATH });
  assert.equal(threadCredential('amadan', discussion()), undefined);
  const signedOut = missingKey(discussion());
  assert.equal(signedOut.id, 'amadan-signed-out');
  assert.match(signedOut.notice, /amadan is installed but not signed in\. Run `amadan agent connect` or `amadan auth login`/);
  fs.writeFileSync(f.file('signed-in'), '');
  assert.equal(threadCredential('amadan', discussion()), 'amadan-cli');
  process.env.PATH = '/nowhere';
  const missing = missingKey(discussion());
  assert.equal(missing.id, 'amadan-missing');
  assert.match(missing.notice, /amadan isn't on the PATH this hook runs with\. Install it with `go install .*add its folder to the PATH/);
  assert.match(failingNotice('amadan', new Error('Amadan answered 401')), /installed but not signed in/);
  assert.match(failingNotice('amadan', new Error('Amadan CLI failed: spawn amadan ENOENT')), /isn't on the PATH/);
  assert.doesNotMatch(failingNotice('amadan', new Error('Amadan CLI failed: could not reach')), /signed in|PATH/);
});

test('the sign-in is checked on the hub the thread is on', t => {
  const f = standIn(t);
  fs.writeFileSync(f.file('amadan'), `#!/bin/sh\n[ "$AMADAN_HUB" = "${hub}" ] && echo reader || { echo "not logged in" >&2; exit 1; }\n`, { mode: 0o700 });
  withEnv(t, { PATH: f.env.PATH, AMADAN_HUB: 'https://other.example.com' });
  assert.equal(threadCredential('amadan', discussion()), 'amadan-cli');
  assert.equal(threadCredential('amadan', { ...discussion(), hub: 'https://third.example.com' }), undefined);
});

test('signing out does not end a wait', async t => {
  const store = threadStore(temporary(t));
  const cli = async () => ({ code: 1, stdout: '', stderr: `amadan: not logged in to ${hub}` });
  await assert.rejects(amadanActivity(discussion(), cli), /Amadan answered 401$/);
  const refused = await runThreadHook({
    session: 'a', store, thread: discussion(), now: () => start + 1000, credentialFor: () => 'amadan-cli', agentCommentIds: () => [], pause: async () => {},
    fetchActivity: thread => amadanActivity(thread, cli),
  });
  assert.match(refused.message, /installed but not signed in/);
  assert.equal(store.json.filesOf('watch').length, 1);
});

test('a post made before the CLI worked is watched once it does, and each problem is mentioned once', async t => {
  const f = standIn(t, { install: false, signedIn: false });
  const missing = await f.run(['reply-waiter.mjs'], f.post);
  assert.deepEqual([missing.code, /isn't on the PATH/.test(missing.stderr)], [2, true]);
  assert.equal((await f.run(['reply-waiter.mjs'], f.post)).code, 0);
  f.cli();
  const signedOut = await f.run(['reply-waiter.mjs'], f.post);
  assert.deepEqual([signedOut.code, /installed but not signed in/.test(signedOut.stderr)], [2, true]);
  assert.equal((await f.run(['reply-waiter.mjs'], f.stop)).code, 0);
  fs.writeFileSync(f.file('signed-in'), '');
  f.reply();
  const fixed = await f.run(['reply-waiter.mjs'], f.stop);
  assert.equal(fixed.code, 2, fixed.stderr);
  assert.match(fixed.stderr, /Use the second option/);
});

test('Codex mentions each Amadan problem once and watches the thread once it is fixed', async t => {
  const f = standIn(t, { signedIn: false });
  withEnv(t, { REPLY_WAITER_STATE_DIR: f.home });
  addPending('a', discussion('7', new Date(Date.now() - 1000).toISOString()));
  const stop = () => f.run(['codex-reply-waiter.mjs', 'stop'], { session_id: 'a' }, { REPLY_WAITER_CODEX_MODE: 'stop', REPLY_WAITER_CODEX_WAIT_SECONDS: '1' });
  assert.match((await stop()).stdout, /installed but not signed in/);
  assert.equal((await stop()).stdout, '');
  fs.writeFileSync(f.file('signed-in'), '');
  f.reply();
  assert.match((await stop()).stdout, /Use the second option/);
});
