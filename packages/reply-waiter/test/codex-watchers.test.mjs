import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { install } from '../cli.mjs';
import { fingerprint } from '../amadan-adapter.mjs';
import { branchOwner, threadStore } from '../thread-routing.mjs';
import { watcherNames } from '../watcher-runtime.mjs';
import { deliver as github } from '../github-watcher.mjs';
import { routingStore } from '../github-routing.mjs';
import { deliver as gitlab, gitlabStore } from '../gitlab-watcher.mjs';
import { deployStore, deliver as deploy } from '../deploy-watcher.mjs';

const root = path.resolve(import.meta.dirname, '..');
const repo = 'example/app';
const project = 'gitlab.example/' + repo;
const previous = new Date(Date.now() - 60000).toISOString();
const fixture = t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-sources-')));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const file = name => path.join(home, name);
  const config = file('.config/reply-waiter');
  const write = (name, value) => fs.writeFileSync(file(name), JSON.stringify(value));
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  const binary = (name, body) => fs.writeFileSync(file(name), '#!/bin/sh\n' + body + '\n', { mode: 0o700 });
  const configure = (name, settings, agents = ['claude', 'codex']) => {
    fs.mkdirSync(config, { recursive: true });
    write('.config/reply-waiter/' + name + '.json', { ...settings, agents });
  };
  const env = {
    HOME: home, PATH: home, REPLY_WAITER_STATE_DIR: home, REPLY_WAITER_CODEX_MODE: 'stop', REPLY_WAITER_CODEX_WAIT_SECONDS: '3',
    REPLY_WAITER_CODEX_BIN: file('codex'), GRANOLA_API_KEY: 'fixture', SLACK_TOKEN: 'fixture',
    REPLY_WAITER_ERRORS_TOKEN: 'fixture', GITLAB_TOKEN: 'fixture',
    NODE_OPTIONS: '--import=' + JSON.stringify(file('fetch.mjs')),
  };
  const run = (args, input = {}, extra = {}, timeout = 9000) => new Promise(resolve => {
    const child = execFile(process.execPath, args, { cwd: root, env: { ...env, ...extra }, timeout }, (error, stdout, stderr) =>
      resolve({ code: error?.code ?? (error ? -1 : 0), stdout, stderr }));
    child.stdin.end(JSON.stringify({ session_id: 'c', cwd: home, ...input }));
  });
  const stop = (extra, input) => run(['codex-reply-waiter.mjs', 'stop'], input, extra);
  const post = (cmd, output, session_id = 'c') => run(['codex-reply-waiter.mjs', 'post'], {
    session_id, tool_name: 'exec_command', tool_input: { cmd }, tool_response: { output },
  });
  const queue = (extra = {}) => run(['--input-type=module', '-e', [
    "import { watcherPolls } from './codex-watchers.mjs';",
    "const workers = watcherPolls({ session_id: 'c', cwd: process.env.HOME }, [], true);",
    "if (workers.claim()) { try { await workers.poll(Date.now() + 5000); } finally { workers.release(); } }",
  ].join('\n')], {}, extra);
  const queued = () => fs.existsSync(file('queued')) ? fs.readFileSync(file('queued'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  fs.writeFileSync(file('codex'), '#!' + process.execPath + '\n' + [
    'if (process.env.REFUSE) process.exit(1);',
    "require('node:fs').appendFileSync(process.env.HOME + '/queued', JSON.stringify(process.argv.slice(2)) + '\\n');",
  ].join('\n'), { mode: 0o700 });
  fs.writeFileSync(file('fetch.mjs'), [
    "import fs from 'node:fs';",
    "globalThis.fetch = async url => {",
    "  const route = new URL(url).pathname;",
    "  fs.appendFileSync(process.env.HOME + '/calls', route + '\\n');",
    "  const json = value => Response.json(value);",
    "  if (process.env.STALL) await new Promise(resolve => setTimeout(resolve, 20000));",
    "  if (route.endsWith('/auth.test')) return json({ ok: true, user_id: 'U1', team_id: 'T1' });",
    "  if (route.endsWith('/conversations.history')) return json({ ok: true, messages: [{ user: 'U1', text: 'check report', ts: process.env.POSTED }] });",
    "  if (route.endsWith('/issues/')) return json([{ id: 8, title: 'missing table', count: 1 }]);",
    "  if (route.endsWith('/notes') && !route.includes('merge_requests')) return json({ notes: [{ id: 'm1' }] });",
    "  if (route.endsWith('/notes/m1')) return json({ id: 'm1', title: 'Planning meeting' });",
    "  if (route.includes('/deployments/')) return json({ readyState: 'READY', url: 'example-preview.vercel.app' });",
    "  if (route.endsWith('/user')) return json({ username: 'reader' });",
    "  if (route.endsWith('/merge_requests')) return json([{ iid: 4, title: 'Change color', author: { username: 'other' }, created_at: new Date().toISOString() }]);",
    "  return json([]);",
    "};",
  ].join('\n'));
  binary('gh', [
    'case "$*" in',
    '  *" user") echo \'[{"login":"reader"}]\' ;;',
    '  *"pulls?"*) echo \'[[{"number":5,"title":"Change title","head":{"sha":"abc","ref":"topic"},"user":{"login":"other"}}]]\' ;;',
    '  *) echo "[]" ;;',
    'esac',
  ].join('\n'));
  binary('amadan', [
    'case "$*" in',
    '  hub) echo https://git.example ;;',
    '  "auth whoami") echo reader ;;',
    '  "discuss list"*"-branch"*) echo "[]" ;;',
    '  "discuss list"*) echo \'[{"id":7,"state":"open","claimed_by":"reader","assigned_by":"other"}]\' ;;',
    '  "ci status"*) echo "run @ abc (branch topic): failed"; exit 1 ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  env.POSTED = (Date.now() / 1000).toFixed(6);
  const setup = name => {
    if (name === 'github') {
      configure(name, { repos: [repo], folders: { [home]: repo } });
      write('github-watcher-example-app.json', { started: previous });
    } else if (name === 'gitlab') {
      configure(name, { projects: [{ host: 'gitlab.example', project: repo, folder: home }] });
      write('gitlab-watcher.json', { [project]: { since: previous, requests: {}, issues: [] } });
    } else if (name === 'granola') {
      configure(name, { titles: ['planning'] });
    } else if (name === 'sentry') {
      configure(name, { instances: { errors: { url: 'https://errors.example', org: 'org' } }, projects: [{ instance: 'errors', project: 'app', folder: home }] });
      write('sentry-watcher.json', { 'errors:app': { since: previous, issues: {} } });
    } else if (name === 'slack') {
      configure(name, { ownerUserId: 'U1', channels: ['C1'], folder: home });
      write('slack-handled-T1-U1-C1.json', { latest: (Date.parse(previous) / 1000).toFixed(6), threads: {} });
    } else if (name === 'deploy') {
      configure(name, {});
      write('deploy-pending-c.json', { deploys: [{ outcome: 'succeeded', ref: 'abc', provider: 'github' }] });
    } else if (name === 'amadan') {
      configure(name, {});
      env.REPLY_WAITER_AMADAN_INBOX = repo;
      threadStore(home).json.writeJson('amadan-snapshot', 'https://git.example/example/app:inbox', { identity: fingerprint('reader'), assignments: {} });
    }
  };
  return { run, stop, post, queue, queued, setup, configure, file, write, read, home, env, binary };
};

const examples = {
  github: /Change title/,
  gitlab: /Change color/,
  slack: /check report/,
  amadan: /assigned to you/,
  sentry: /missing table/,
  deploy: /deploy of abc finished/,
  granola: /Planning meeting/,
};

for (const [name, expected] of Object.entries(examples)) {
  test(name + ' uses the shared state and delivers the same wake at Stop and through queue', async t => {
    const block = fixture(t);
    block.setup(name);
    const result = await block.stop();
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout, name + ': ' + result.stderr);
    const { decision, reason } = JSON.parse(result.stdout);
    assert.equal(decision, 'block');
    assert.match(reason, expected);
    const worker = fixture(t);
    worker.setup(name);
    worker.env.POSTED = block.env.POSTED;
    const first = await worker.queue();
    assert.equal(first.code, 0, first.stderr);
    assert.deepEqual(worker.queued(), [['queue', '--thread', 'c', '--message', reason]]);
    const repeated = await worker.queue();
    assert.equal(repeated.code, 0, repeated.stderr);
    assert.equal(worker.queued().length, 1);
  });
}

test('the installer lists enabled sources once and keeps existing hook settings intact', t => {
  const f = fixture(t);
  const options = { home: f.home, dir: f.file('.codex/hooks'), codex: true };
  const preview = () => JSON.parse(install({ ...options, dryRun: true }).settings).hooks;
  const commands = hooks => Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, groups.flatMap(group => group.hooks.map(hook => hook.command))]));
  assert.deepEqual(preview(), JSON.parse(fs.readFileSync(path.join(root, 'codex-hooks.example.json'))).hooks);
  f.configure('sentry', {}, ['codex']);
  f.configure('deploy', {});
  f.configure('github', {}, ['claude']);
  f.configure('slack', {}, 'codex');
  const expected = preview();
  assert.match(commands(expected).Stop[0], / stop sentry deploy$/);
  assert.match(commands(expected).PostToolUse[0], / post sentry deploy$/);
  assert.equal(fs.existsSync(f.file('.codex')), false);
  assert.equal(install(options).created, true);
  assert.equal(install(options).created, false);
  assert.deepEqual(f.read('.codex/hooks.json').hooks, expected);
  for (const name of watcherNames) f.configure(name, {});
  assert.equal(commands(preview()).Stop.length, 1);
  assert.equal(commands(preview()).Stop[0].split(' stop ')[1], watcherNames.join(' '));
});

test('an explicit Claude override leaves Codex and legacy state alone even if old hook arguments remain', async t => {
  const f = fixture(t);
  f.setup('granola');
  f.configure('granola', { titles: ['planning'] }, ['claude']);
  f.write('granola-watcher.json', { seen: ['before'] });
  const result = await f.run(['codex-reply-waiter.mjs', 'stop', 'granola']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(fs.existsSync(f.file('calls')), false);
  assert.deepEqual(f.read('granola-watcher.json'), { seen: ['before'] });
  const claude = await f.run(['granola-watcher.mjs'], { session_id: 'a' });
  assert.equal(claude.code, 2);
  assert.match(claude.stderr, examples.granola);
  f.configure('granola', { titles: ['planning'] }, ['codex']);
  const disabled = await f.run(['granola-watcher.mjs'], { session_id: 'a' }, {}, 1000);
  assert.equal(disabled.code, 0);
  assert.equal(disabled.stderr, '');
});

test('a refused queue keeps the exact message on disk until the next worker accepts it', async t => {
  const f = fixture(t);
  f.setup('deploy');
  assert.equal((await f.queue({ REFUSE: '1' })).code, 0);
  assert.deepEqual(f.queued(), []);
  assert.equal(fs.existsSync(f.file('deploy-pending-c.json')), false);
  assert.match(f.read('codex-wakes/c/ready-deploy.json').text, examples.deploy);
  await Promise.all([f.queue(), f.queue()]);
  assert.equal(f.queued().length, 1);
  assert.match(f.queued()[0][4], examples.deploy);
});

test('Stop combines simultaneous arrivals and respects a shorter turn deadline on a stalled poll', async t => {
  const f = fixture(t);
  f.setup('deploy');
  f.setup('granola');
  const first = JSON.parse((await f.stop()).stdout);
  assert.match(first.reason, examples.deploy);
  assert.match(first.reason, examples.granola);
  const limited = await f.run(['codex-reply-waiter.mjs', 'stop'], {}, { STALL: '1', REPLY_WAITER_CODEX_WAIT_SECONDS: '0.5' }, 2500);
  assert.equal(limited.code, 0, limited.stderr);
  assert.equal(limited.stdout, '');
  assert.equal(fs.existsSync(f.file('granola-watcher.lock')), false);
  const calls = fs.readFileSync(f.file('calls'), 'utf8');
  assert.equal((calls.match(/\/notes\n/g) ?? []).length, 2);
  await f.stop({ REPLY_WAITER_CODEX_WAIT_SECONDS: '0' });
  assert.equal(fs.readFileSync(f.file('calls'), 'utf8'), calls);
});

test('queue Stop starts one watcher worker without holding the turn', async t => {
  const f = fixture(t);
  f.setup('granola');
  const mode = { REPLY_WAITER_CODEX_MODE: 'queue' };
  const results = await Promise.all([f.stop(mode), f.stop(mode)]);
  for (const result of results) assert.equal(result.stdout, '');
  const lock = 'codex-wakes/c/worker-session.json';
  const until = Date.now() + 5000;
  try {
    while (!f.queued().length && Date.now() < until) await pause(25);
    assert.equal(f.queued().length, 1);
    assert.match(f.queued()[0][4], examples.granola);
  } finally {
    if (fs.existsSync(f.file(lock))) process.kill(f.read(lock), 'SIGTERM');
  }
});

test('a running Codex watcher picks up a source turned on later, and drops one turned off', async t => {
  const f = fixture(t);
  f.setup('deploy');
  f.setup('granola');
  const granola = f.file('.config/reply-waiter/granola.json');
  fs.renameSync(granola, granola + '.later');
  const result = await f.run(['--input-type=module', '-e', [
    "import fs from 'node:fs';",
    "import { watcherPolls } from './codex-watchers.mjs';",
    "const workers = watcherPolls({ session_id: 'c', cwd: process.env.HOME }, [], true);",
    "await workers.poll(Date.now() + 5000);",
    `fs.renameSync(${JSON.stringify(granola + '.later')}, ${JSON.stringify(granola)});`,
    "await workers.poll(Date.now() + 5000);",
  ].join('\n')]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(f.queued().length, 2);
  assert.match(f.queued()[0][4], examples.deploy);
  assert.match(f.queued()[1][4], examples.granola);
});

test('the Codex watcher worker is started with the chosen sources, not just those already set up', async t => {
  const f = fixture(t);
  f.setup('deploy');
  const granolaFile = f.file('.config/reply-waiter/granola.json');
  assert.equal((await f.stop({ REPLY_WAITER_CODEX_MODE: 'queue' }, {})).stdout, '');
  const lock = 'codex-wakes/c/worker-session.json';
  const until = Date.now() + 30000;
  try {
    while (!f.queued().length && Date.now() < until) await pause(25);
    assert.match(f.queued()[0][4], examples.deploy);
    f.setup('granola');
    assert.ok(fs.existsSync(granolaFile));
    while (f.queued().length < 2 && Date.now() < until) await pause(50);
    assert.match(f.queued()[1]?.[4] ?? '', examples.granola);
  } finally {
    if (fs.existsSync(f.file(lock))) process.kill(f.read(lock), 'SIGTERM');
  }
});

test('Codex records opens and GitLab routes past a newer folder match to the owner', async t => {
  const f = fixture(t);
  f.setup('gitlab');
  f.setup('github');
  assert.equal((await f.post('glab mr create', 'https://' + project + '/-/merge_requests/4')).code, 0);
  assert.equal((await f.post('gh pr create', 'https://github.com/example/app/pull/5')).code, 0);
  const now = new Date().toISOString();
  const store = gitlabStore(f.home);
  store.saveSessions({ a: { cwd: f.home, seenAt: now } });
  const event = { kind: 'comment', project, ref: '!4', title: 'mine', detail: 'new comment' };
  const config = { projects: [{ host: 'gitlab.example', project: repo, folder: f.home }], trackOwners: true };
  assert.deepEqual(gitlab({ events: [event], store, session: 'a', now, config }), []);
  assert.equal(store.box.take('pending', 'c').events[0].ref, '!4');
  assert.equal(store.box.take('pending', 'a'), null);
  const routing = routingStore(f.home);
  const feedback = [{ repo, pull: { number: 5 }, items: [] }];
  const own = github({ result: { feedback, closed: [] }, store: routing, session: 'a', now });
  assert.equal(own.feedback.length, 0);
  assert.equal(routing.takePending('c').feedback.length, 1);
  const deployments = deployStore(f.home);
  const status = { session: 'a', provider: 'github', ref: 'abc', outcome: 'failed' };
  assert.deepEqual(deploy({ events: [status], store: deployments, session: 'c', now }), []);
  assert.equal(deployments.box.take('pending', 'a').deploys[0].ref, 'abc');
});

test('a branch review watches CI in the posting Codex session and leaves unrelated Claude waits alone', async t => {
  const f = fixture(t);
  const store = threadStore(f.home);
  const thread = { service: 'linear', threadId: 'before' };
  store.json.writeJson('watch', 'legacy', { thread, id: 'legacy', session: 'a', giveUpAt: Date.now() + 60000 });
  const post = await f.post('amadan branch review-request example/app topic', 'Review 7 requested on topic — unassigned, any writer can claim it.');
  assert.equal(post.code, 0, post.stderr);
  assert.equal(fs.existsSync(f.file('codex-pending-c.json')), false);
  store.json.writeJson('amadan-ci', 'https://git.example/example/app@topic', { head: 'abc', pending: true });
  const result = await f.stop();
  assert.match(result.stdout, /CI failed on abc/);
  assert.deepEqual(store.json.readJson('watch', 'legacy').thread, thread);
});

for (const name of ['github', 'gitlab', 'sentry', 'granola', 'amadan', 'slack']) {
  test('Claude and Codex see one ' + name + ' event and wake only one session', async t => {
    const f = fixture(t);
    f.setup(name);
    const script = name === 'amadan' ? 'reply-waiter.mjs' : name + '-watcher.mjs';
    const pollClaude = () => f.run([script, '--once'], { session_id: 'a', hook_event_name: 'Stop' });
    const [claude, codex] = await Promise.all([pollClaude(), f.queue()]);
    assert.ok([0, 2].includes(claude.code), JSON.stringify(claude));
    assert.equal(codex.code, 0, codex.stderr);
    const wakes = claude.code === 2 ? [claude.stderr] : [];
    if (fs.existsSync(f.file(name + '-pending-a.json'))) {
      const pending = await pollClaude();
      assert.equal(pending.code, 2, pending.stderr);
      wakes.push(pending.stderr);
    }
    if (fs.existsSync(f.file(name + '-pending-c.json'))) {
      assert.equal((await f.queue()).code, 0);
    }
    wakes.push(...f.queued().map(args => args[4]));
    assert.equal(wakes.length, 1, JSON.stringify(wakes));
    assert.match(wakes[0], examples[name]);
    const delivered = f.queued().length;
    assert.equal((await f.queue()).code, 0);
    assert.equal(f.queued().length, delivered);
  });
}

for (const [first, claudeAfter, codexAfter] of [['neither', 0, 0], ['Claude', 0, 400], ['Codex', 400, 0]]) test(`independent Claude and Codex watches of one Amadan branch claim each reply once when ${first} starts first`, async t => {
  const f = fixture(t);
  const store = threadStore(f.home);
  const thread = { service: 'amadan', hub: 'https://git.example', repo, branch: 'topic', threadId: repo + '@topic', postedAt: previous, where: repo, discussion: '8' };
  for (const session of ['a', 'c']) {
    store.json.writeJson('watch', session, { thread, session, id: session, giveUpAt: Date.now() + 60000 });
  }
  const discussions = ['Branch answer', 'Second answer'].map((title, i) => ({
    id: i + 9, author: 'reviewer', title, created: Math.floor(Date.now() / 1000),
  }));
  f.binary('amadan', [
    'case "$*" in',
    '  "auth whoami") echo reader ;;',
    `  "discuss list"*) echo '${JSON.stringify(discussions)}' ;;`,
    '  "ci status"*) echo "run @ abc (branch topic): passed" ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  const [claude, codex] = await Promise.all([
    pause(claudeAfter).then(() => f.run(['reply-waiter.mjs'], { session_id: 'a', hook_event_name: 'Stop' }, {}, 1800)),
    pause(codexAfter).then(() => f.stop({ REPLY_WAITER_CODEX_WAIT_SECONDS: '1.2' })),
  ]);
  for (const { title, id } of discussions) {
    assert.equal([claude.stderr, codex.stdout].filter(text => text.includes(title)).length, 1, JSON.stringify({ claude, codex }));
    const marker = 'amadan-' + fingerprint([thread.hub + '/' + thread.threadId, id + ':opened']);
    assert.equal(store.markers.claimOnce('decider', marker), false);
  }
});

test('a deploy posted from Codex is delivered there even when Claude sees completion first', async t => {
  const f = fixture(t);
  f.env.VERCEL_TOKEN = 'fixture';
  const post = await f.post('npx vercel deploy --prod', 'Production: https://example-preview.vercel.app [12s]');
  assert.equal(post.code, 0, post.stderr);
  assert.equal(deployStore(f.home).watches()[0].session, 'c');
  const claude = await f.run(['deploy-watcher.mjs'], { session_id: 'a' });
  assert.equal(claude.code, 0, claude.stderr);
  assert.equal(deployStore(f.home).watches().length, 0);
  const result = await f.stop();
  assert.match(result.stdout, /finished.*Vercel/);
  assert.equal((await f.stop()).stdout, '');
});

test('a GitLab MR opened in Claude wakes Claude when Codex polls first', async t => {
  const f = fixture(t);
  automatic(f, 'gitlab');
  await f.post('glab mr approve 42', '');
  const post = await f.run(['reply-waiter.mjs'], {
    session_id: 'a', hook_event_name: 'PostToolUse', tool_name: 'Bash',
    tool_input: { command: 'glab mr create' }, tool_response: { stdout: 'https://' + project + '/-/merge_requests/4' },
  });
  assert.equal(post.code, 0, post.stderr);
  const polled = await f.queue();
  assert.equal(polled.code, 0, polled.stderr);
  assert.deepEqual(f.queued(), []);
  const owner = await f.run(['gitlab-watcher.mjs'], { session_id: 'a' });
  assert.equal(owner.code, 2, owner.stderr);
  assert.match(owner.stderr, examples.gitlab);
});

test('a push transfers a watched Amadan branch to the pushing session', async t => {
  const f = fixture(t);
  f.configure('amadan', {});
  f.binary('git', [
    'case "$*" in',
    '  *"remote get-url origin") echo git@git.example:example/app.git ;;',
    '  *"rev-parse --verify"*) echo abc ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  const store = threadStore(f.home);
  const thread = { service: 'amadan', hub: 'https://git.example', repo, branch: 'topic', threadId: repo + '@topic', postedAt: previous, where: repo };
  store.json.writeJson('watch', 'old', { thread, session: 'a', id: 'old', giveUpAt: Date.now() + 60000 });
  store.json.writeSince('a', Date.now(), 'seen');
  store.json.writeJson('amadan-ci', 'https://git.example/example/app@topic', { head: 'abc', pending: true });
  assert.equal((await f.post('git push origin topic', 'topic -> topic')).code, 0);
  const result = await f.stop();
  assert.match(result.stdout, /CI failed on abc/);
  const other = await f.run(['reply-waiter.mjs'], { hook_event_name: 'Stop', session_id: 'a' }, {}, 1200);
  assert.equal(other.code, 0, other.stderr);
  assert.equal(other.stderr, '');
});

test('the dry run names the enabled source and the installed command runs without a checkout', async t => {
  const f = fixture(t);
  f.setup('granola');
  const setup = ['cli.mjs', 'install', '--codex'];
  const preview = await f.run([...setup, '--dry-run']);
  assert.match(preview.stdout, / stop granola/);
  assert.equal(fs.existsSync(f.file('.codex')), false);
  assert.equal((await f.run(setup)).code, 0);
  const { hooks } = f.read('.codex/hooks.json');
  const stop = hooks.Stop[0].hooks[0].command.replace('$HOME', f.home);
  const [, script, args] = /^node "([^"]+)" (.+)$/.exec(stop);
  const wake = await f.run([script, ...args.split(' ')]);
  assert.equal(wake.code, 0, wake.stderr);
  assert.match(JSON.parse(wake.stdout).reason, examples.granola);
});

function automatic(f, name, options = {}) {
  f.setup(name);
  const file = '.config/reply-waiter/' + name + '.json';
  const config = f.read(file);
  delete config.agents;
  f.write(file, { ...config, ...options });
}

const actions = {
  github: ['gh pr review 42 --approve', ''],
  gitlab: ['glab mr approve 42', ''],
  granola: ['open https://notes.granola.ai/d/meeting', ''],
  sentry: ['open https://errors.example/issues/42', ''],
  slack: ['curl -X POST https://slack.com/api/chat.postMessage', '{"ok":true,"channel":"C1","ts":"123.123"}'],
  amadan: ['amadan discuss reply example/app 7 -body ok', 'Replied to discussion 7.'],
};

for (const [name, [command, output]] of Object.entries(actions)) {
  test(name + ' learns from Codex and delivers there once even when Claude polls first', async t => {
    const f = fixture(t);
    automatic(f, name);
    const post = await f.post(command, output);
    assert.equal(post.code, 0, post.stderr);
    const status = await f.run(['cli.mjs', 'routing']);
    assert.match(status.stdout, new RegExp(name + '/.*codex.*learned from'));
    const script = name === 'amadan' ? 'reply-waiter.mjs' : name + '-watcher.mjs';
    const first = await f.run([script], { session_id: 'a', hook_event_name: 'Stop' }, {}, 950);
    assert.doesNotMatch(first.stderr, examples[name]);
    if (name === 'slack') assert.equal(fs.existsSync(f.file('calls')), false);
    const polled = await f.queue();
    assert.equal(polled.code, 0, polled.stderr);
    assert.equal(f.queued().length, 1);
    assert.match(f.queued()[0][4], examples[name]);
    await f.queue();
    assert.equal(f.queued().length, 1);
  });
}

test('a later Claude review wins and the next Codex poll leaves it for Claude', async t => {
  const f = fixture(t);
  automatic(f, 'github');
  await f.post('gh pr review 3 --approve', '');
  const result = await f.run(['reply-waiter.mjs'], {
    session_id: 'a', hook_event_name: 'PostToolUse', tool_name: 'Bash',
    tool_input: { command: 'gh pr comment 4 -b "review"' }, tool_response: { stdout: 'https://github.com/example/app/pull/4#issuecomment-1' },
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match((await f.run(['cli.mjs', 'routing'])).stdout, /github\/review.*claude.*learned/);
  await f.queue();
  assert.equal(f.queued().length, 0);
  const wake = await f.run(['github-watcher.mjs'], { session_id: 'a' }, {}, 1800);
  assert.match(wake.stderr, examples.github);
});

test('absent history preserves Claude, explicit fallback and an explicit override allow Codex', async t => {
  for (const settings of [{}, { fallbackToOtherAgent: true }, { agents: ['codex'] }]) {
    const f = fixture(t);
    automatic(f, 'sentry', settings);
    await f.queue();
    assert.equal(f.queued().length, Object.keys(settings).length);
    if (!f.queued().length) {
      const wake = await f.run(['sentry-watcher.mjs'], { session_id: 'a' }, {}, 1800);
      assert.match(wake.stderr, examples.sentry);
    }
  }
});

test('a Codex PR stays with its owner when usage favors Claude, including unread takeover', async t => {
  const f = fixture(t);
  automatic(f, 'github');
  const created = await f.post('gh pr create', 'https://github.com/example/app/pull/5');
  assert.equal(created.code, 0, created.stderr);
  const store = routingStore(f.home);
  const now = new Date().toISOString();
  store.saveSessions({ ...store.sessions(), a: { repo, agent: 'claude', seenAt: now } });
  const feedback = [{ repo, pull: { number: 5 }, items: [] }];
  assert.equal(github({ result: { feedback, closed: [] }, store, session: 'a', now }).feedback.length, 0);
  const later = new Date(Date.parse(now) + 3600000).toISOString();
  assert.equal(github({ result: { closed: [] }, store, session: 'a', now: later }).feedback.length, 0);
  assert.equal(store.takePending('c').feedback.length, 1);
});

function pushFixture(t, host = 'github.com') {
  const f = fixture(t);
  f.binary('git', [
    'case "$*" in',
    '  *"remote get-url origin") echo git@' + host + ':example/app.git ;;',
    '  *"rev-parse --abbrev-ref HEAD") echo topic ;;',
    '  *"rev-parse --verify"*) echo abc ;;',
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  const claude = async (file, command, stdout, session = 'a') => {
    const result = await f.run([file, 'post'], {
      session_id: session, hook_event_name: 'PostToolUse', tool_name: 'Bash',
      tool_input: { command }, tool_response: { stdout },
    });
    assert.equal(result.code, 0, result.stderr);
  };
  const push = async (session = 'c') => {
    const result = await f.post('git push origin topic', 'topic -> topic', session);
    assert.equal(result.code, 0, result.stderr);
  };
  return { ...f, claude, push };
}

const stale = new Date(Date.now() - 25 * 3600000).toISOString();
const pullUrl = 'https://github.com/example/app/pull/5';
const mrUrl = 'https://' + project + '/-/merge_requests/4';

test('a Codex push leaves a live Claude PR alone and takes it once Claude goes idle', async t => {
  const f = pushFixture(t);
  f.setup('github');
  const store = routingStore(f.home);
  await f.claude('github-watcher.mjs', 'gh pr create', pullUrl);
  await f.push();
  assert.equal(store.claims()[repo + '#5'].session, 'a');
  assert.equal(store.takePending('a'), null);
  store.saveSessions({ ...store.sessions(), a: { agent: 'claude', seenAt: stale } });
  await f.push();
  assert.equal(store.claims()[repo + '#5'].session, 'c');
  assert.equal(store.takePending('a').notices.length, 1);
  await f.push('other');
  assert.equal(store.claims()[repo + '#5'].session, 'other');
});

test('a Claude push leaves a live Codex PR alone', async t => {
  const f = pushFixture(t);
  f.setup('github');
  assert.equal((await f.post('gh pr create', pullUrl)).code, 0);
  await f.claude('github-watcher.mjs', 'git push origin topic', 'topic -> topic');
  assert.equal(routingStore(f.home).claims()[repo + '#5'].session, 'c');
});

function receiveMr(f, session) {
  const event = { kind: 'comment', project, ref: '!4', branch: 'topic', detail: 'new comment' };
  const config = { projects: [{ host: 'gitlab.example', project: repo, folder: f.home }] };
  return gitlab({ events: [event], store: gitlabStore(f.home), session, now: new Date().toISOString(), config });
}

test('a GitLab branch push respects a live MR opener and can replace an idle one', async t => {
  const f = pushFixture(t, 'gitlab.example');
  f.setup('gitlab');
  await f.claude('reply-waiter.mjs', 'glab mr create', mrUrl);
  await f.push();
  assert.equal(receiveMr(f, 'a').length, 1);
  gitlabStore(f.home).saveSessions({ a: { agent: 'claude', seenAt: stale } });
  await f.push();
  assert.equal(receiveMr(f, 'c').length, 1);
  await f.push('other');
  assert.equal(receiveMr(f, 'other').length, 1);
});

test('a later push preserves the live branch owner across agents for GitLab and Amadan', async t => {
  const f = pushFixture(t, 'gitlab.example');
  f.setup('gitlab');
  f.configure('amadan', {});
  const thread = { service: 'amadan', hub: 'https://gitlab.example', repo, branch: 'topic' };
  const watch = { thread, session: 'original' };
  const store = threadStore(f.home);
  await f.claude('reply-waiter.mjs', 'git push origin topic', 'topic -> topic');
  await f.push();
  assert.equal(branchOwner(store, watch, Date.now()), 'a');
  assert.equal(receiveMr(f, 'a').length, 1);
  store.json.writeSince('a', Date.parse(stale), 'seen');
  gitlabStore(f.home).saveSessions({ a: { agent: 'claude', seenAt: stale } });
  await f.push();
  assert.equal(branchOwner(store, watch, Date.now()), 'c');
  assert.equal(receiveMr(f, 'c').length, 1);
  await f.push('other');
  assert.equal(branchOwner(store, watch, Date.now()), 'other');
});

test('the first push respects the agent already watching an Amadan branch', async t => {
  const f = pushFixture(t, 'git.example');
  f.configure('amadan', {});
  const thread = { service: 'amadan', hub: 'https://git.example', repo, branch: 'topic' };
  const watch = { thread, session: 'a', agent: 'claude', startedAt: previous };
  const store = threadStore(f.home);
  store.json.writeSince('a', Date.now(), 'seen');
  await f.push();
  assert.equal(branchOwner(store, watch, Date.now()), 'a');
  store.json.writeSince('a', Date.parse(stale), 'seen');
  await f.push();
  assert.equal(branchOwner(store, watch, Date.now()), 'c');
});

test('push deploys stay with a live owner across agents and allow a new owner after expiry', async t => {
  const f = pushFixture(t);
  f.configure('deploy', { targets: [{ provider: 'github-actions', repo, branch: 'topic', workflow: 'Deploy' }] });
  const store = deployStore(f.home);
  await f.claude('deploy-watcher.mjs', 'git push origin topic', 'topic -> topic');
  await f.push();
  assert.deepEqual(store.watches().map(watch => watch.session), ['a']);
  f.write('deploy-sessions.json', { a: { agent: 'claude', seenAt: stale } });
  await f.push();
  assert.deepEqual(store.watches().map(watch => watch.session), ['c']);
  await f.push('other');
  assert.deepEqual(store.watches().map(watch => watch.session), ['other']);
});

test('follow command explicitly moves a GitHub PR and preserves its branch', async t => {
  const f = pushFixture(t);
  f.setup('github');
  await f.claude('github-watcher.mjs', 'gh pr create', pullUrl);
  const result = await f.run(['cli.mjs', 'follow', pullUrl + '/changes', '--session', 'c']);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /example\/app#5.*a -> c/);
  const store = routingStore(f.home);
  assert.equal(store.claims()[repo + '#5'].branch, 'topic');
  assert.equal(store.claims()[repo + '#5'].session, 'c');
  assert.equal(store.takePending('a').notices.length, 1);
});

test('follow command moves a GitLab MR to the current session without a remote call', async t => {
  const f = pushFixture(t, 'gitlab.example');
  f.setup('gitlab');
  await f.claude('reply-waiter.mjs', 'glab mr create', mrUrl);
  const result = await f.run(['cli.mjs', 'follow', mrUrl], {}, { CODEX_THREAD_ID: 'c' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /example\/app!4.*a -> c/);
  await f.claude('reply-waiter.mjs', 'git push origin topic', 'topic -> topic');
  assert.equal(receiveMr(f, 'c').length, 1);
  assert.equal(fs.existsSync(f.file('calls')), false);
});

test('follow command refuses malformed targets and missing session IDs', async t => {
  const f = fixture(t);
  for (const args of [[pullUrl], [pullUrl, '--session'], ['https://github.com/example/app/issues/5'], [pullUrl + 'abc']]) {
    const result = await f.run(['cli.mjs', 'follow', ...args], {}, { CLAUDE_CODE_SESSION_ID: args.length === 1 && args[0] !== pullUrl ? 'a' : '' });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--session/);
  }
  assert.deepEqual(routingStore(f.home).claims(), {});
});

test('follow command protects a current Codex owner before its first poll', async t => {
  const f = pushFixture(t);
  f.setup('github');
  await f.claude('github-watcher.mjs', 'gh pr create', pullUrl);
  const result = await f.run(['cli.mjs', 'follow', pullUrl], {}, { CODEX_THREAD_ID: 'c' });
  assert.equal(result.code, 0, result.stderr);
  await f.claude('github-watcher.mjs', 'git push origin topic', 'topic -> topic');
  assert.equal(routingStore(f.home).claims()[repo + '#5'].session, 'c');
});

test('a live GitLab opener can hand off within Claude after a Codex push', async t => {
  const f = pushFixture(t, 'gitlab.example');
  f.setup('gitlab');
  await f.claude('reply-waiter.mjs', 'glab mr create', mrUrl);
  await f.push();
  assert.equal(receiveMr(f, 'a').length, 1);
  await f.claude('reply-waiter.mjs', 'git push origin topic', 'topic -> topic', 'b');
  assert.equal(receiveMr(f, 'b').length, 1);
  await f.push();
  assert.equal(receiveMr(f, 'b').length, 1);
});
