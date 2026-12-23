import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { check as checkGitlab } from '../gitlab-watcher.mjs';
import { runThreadHook } from '../reply-waiter.mjs';
import { slackApi, slackStore } from '../slack-watcher.mjs';
import { nextReply } from '../codex-reply-waiter.mjs';
import { threadStore } from '../thread-routing.mjs';
import { pollRecords, recordPoll, recordThreadPoll } from '../watcher-health.mjs';

const cli = path.resolve(import.meta.dirname, '../cli.mjs');
const secret = 'lin_api_do_not_print_me';

function fixture(t, { keychain = [], gh = true, args = ['--only', 'all'], codex = false, install = true } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  const state = path.join(home, 'state');
  const hooks = path.join(home, codex ? '.codex' : '.claude', 'hooks');
  const settingsFile = path.join(path.dirname(hooks), codex ? 'hooks.json' : 'settings.json');
  fs.mkdirSync(bin);
  const command = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  command('security', `echo "$@" >> "${home}/security.log"\ncase " ${keychain.join(' ')} " in *" $3 "*) exit 0;; esac\nexit 44`);
  command('gh', gh ? 'exit 0' : 'exit 1');
  command('glab', 'exit 1');
  const env = { HOME: home, PATH: bin, REPLY_WAITER_STATE_DIR: state };
  if (install) execFileSync(process.execPath, [cli, 'install', ...(codex ? ['--codex'] : []), ...args], { env });
  const spawned = (flags, extra) => spawnSync(process.execPath, [cli, 'doctor', ...flags], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 30000 });
  const run = (extra = {}) => {
    const { status, stdout, stderr } = spawned(['--json'], extra);
    assert.equal(stderr, '');
    const report = JSON.parse(stdout);
    const agent = report.agents.find(item => item.agent === (codex ? 'codex' : 'claude'));
    return { status, report, agent, provider: name => agent.providers.find(item => item.provider === name) };
  };
  const text = (extra = {}, ...flags) => spawned(flags, extra).stdout;
  const config = (name, value) => {
    const file = path.join(home, '.config', 'reply-waiter', `${name}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  const editSettings = change => {
    const settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    change(settings);
    fs.writeFileSync(settingsFile, JSON.stringify(settings));
  };
  const save = (name, value) => {
    fs.mkdirSync(state, { recursive: true });
    fs.writeFileSync(path.join(state, name), String(value));
  };
  return { home, bin, state, hooks, env, run, text, config, editSettings, save, command, settingsFile };
}

const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const texts = item => item.problems.map(problem => `${problem.level}: ${problem.text}`).join('\n');
const snapshot = dir => fs.readdirSync(dir, { recursive: true }).map(String).filter(name => name !== 'security.log').sort()
  .map(name => { const stat = fs.statSync(path.join(dir, name)); return `${name} ${stat.isFile() ? `${stat.size} ${stat.mtimeMs}` : ''}`; });

test('an install without credentials lists providers as not set up and exits 0', t => {
  const { run, text } = fixture(t, { gh: false });
  const { status, report, provider } = run();
  assert.equal(status, 0);
  assert.equal(report.broken, 0);
  for (const name of ['github', 'gitlab', 'slack', 'linear', 'granola', 'sentry']) assert.equal(provider(name).status, 'not set up', name);
  assert.match(text(), /Codex: not installed/);
});

test('no installed hooks is broken', t => {
  const { run } = fixture(t, { install: false });
  const { status, report } = run();
  assert.equal(status, 1);
  assert.equal(texts(report), 'broken: no hooks are installed');
  const unmerged = fixture(t, { args: [] }).run();
  assert.equal(unmerged.status, 1);
  assert.match(texts(unmerged.agent), /broken: the hook files are installed, but ~\/\.claude\/settings\.json doesn't run them/);
});

for (const codex of [false, true]) {
  test(`a chosen provider needs its credential in ${codex ? 'Codex' : 'Claude Code'}`, t => {
    const { run, text } = fixture(t, { codex, args: ['--only', 'linear'] });
    const missing = run();
    assert.equal(missing.status, 1);
    assert.deepEqual(missing.agent.providers.map(item => item.provider), ['linear']);
    assert.equal(texts(missing.provider('linear')), 'broken: no credential found');
    const found = run({ LINEAR_API_KEY: secret });
    assert.equal(found.status, 0);
    assert.equal(found.provider('linear').credentials[0].source, 'environment variable LINEAR_API_KEY');
    assert.equal(found.provider('linear').poll.state, 'never polled');
    assert.equal(found.provider('linear').status, 'unchecked');
    assert.match(text({ LINEAR_API_KEY: secret }), /unchecked +linear +environment variable LINEAR_API_KEY · never polled/);
    assert.match(text({ LINEAR_API_KEY: secret }), /0 broken, 0 warnings, \d+ unchecked\./);
    assert.doesNotMatch(JSON.stringify(found.report) + text({ LINEAR_API_KEY: secret }), new RegExp(secret));
  });
}

test('Keychain items are found without reading their values and nothing on disk changes', t => {
  const { run, home } = fixture(t, { keychain: ['reply-waiter-linear', 'reply-waiter-atlassian', 'reply-waiter-google', 'reply-waiter-microsoft', 'reply-waiter-granola'], args: ['--only', 'linear,atlassian,google,microsoft,granola'] });
  const before = snapshot(home);
  const { provider } = run();
  assert.equal(provider('granola').status, 'not set up');
  for (const name of ['linear', 'atlassian', 'google', 'microsoft']) assert.equal(provider(name).credentials[0].source, `Keychain item reply-waiter-${name}`);
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'security.log'), 'utf8'), / -[wg]\b/);
  assert.deepEqual(snapshot(home), before);
});

test('Claude settings supply its token and state directory', t => {
  const { run, editSettings, home } = fixture(t, { args: ['--only', 'linear'] });
  const other = path.join(home, 'other-state');
  editSettings(settings => { settings.env = { LINEAR_API_KEY: secret, REPLY_WAITER_STATE_DIR: other }; });
  recordPoll('linear', null, { target: 'threads', dir: other });
  const { status, report, provider } = run({ REPLY_WAITER_STATE_DIR: undefined });
  assert.equal(status, 0);
  assert.equal(report.stateDir, other);
  assert.equal(provider('linear').poll.state, 'ok');
  assert.equal(provider('linear').status, 'ok');
});

test('a config that does not parse is broken for the watcher that reads it', t => {
  const { run, config, home } = fixture(t);
  config('github', '{"repos": [');
  const { status, provider } = run();
  assert.equal(status, 1);
  assert.equal(texts(provider('github')), 'broken: ~/.config/reply-waiter/github.json is not valid JSON');
  config('github', { repos: ['octocat/hello'] });
  assert.equal(run().provider('github').status, 'unchecked');
  fs.writeFileSync(path.join(home, '.claude', 'settings.json'), '{');
  assert.match(texts(run().agent), /settings\.json is not valid JSON/);
});

test('a self-hosted GitLab names the credential that is really used', t => {
  const { run, config, command } = fixture(t);
  command('glab', '[ -n "$GITLAB_TOKEN$GITLAB_ACCESS_TOKEN$OAUTH_TOKEN" ] && echo "$GITLAB_TOKEN$GITLAB_ACCESS_TOKEN$OAUTH_TOKEN" && exit 0\nexit 1');
  config('gitlab', { projects: [{ project: 'group/app', folder: '~/app', host: 'https://git.example.com' }] });
  const source = extra => run(extra).provider('gitlab').credentials[0].source;
  assert.equal(source({ GITLAB_TOKEN: secret }), 'environment variable GITLAB_TOKEN');
  assert.equal(source({ OAUTH_TOKEN: secret }), null);
  command('glab', 'echo saved');
  assert.equal(source({ GITLAB_TOKEN: secret }), 'glab sign-in');
});

test('missing hook entries are reported by event', t => {
  const { run, editSettings } = fixture(t, { args: ['--only', 'linear'] });
  const env = { LINEAR_API_KEY: secret };
  editSettings(settings => { delete settings.hooks.Stop; });
  const stop = run(env);
  assert.equal(stop.status, 1);
  assert.match(texts(stop.provider('linear')), /broken: the Stop entry for reply-waiter\.mjs is missing/);
  assert.match(stop.provider('linear').problems[0].fix, /install --only linear/);
});

test('a reply hook that never sees comments is broken', t => {
  const { run, editSettings } = fixture(t);
  editSettings(settings => { delete settings.hooks.PostToolUse; });
  const { status, agent } = run();
  assert.equal(status, 1);
  assert.match(texts(agent), /broken: the PostToolUse entry that notices your comments is missing/);
});

test('hook files are broken when a needed one is gone and a warning when they differ', t => {
  const { run, hooks } = fixture(t, { args: ['--only', 'linear'] });
  const env = { LINEAR_API_KEY: secret };
  assert.equal(run(env).agent.hooks[0].state, 'match');
  fs.rmSync(path.join(hooks, 'doctor.mjs'));
  fs.appendFileSync(path.join(hooks, 'presets.mjs'), '\n');
  const older = run(env);
  assert.equal(older.status, 0);
  assert.deepEqual(older.agent.hooks[0].files.sort(), ['doctor.mjs', 'presets.mjs']);
  fs.rmSync(path.join(hooks, 'hook-input.mjs'));
  const lost = run(env);
  assert.equal(lost.status, 1);
  assert.match(texts(lost.agent), /broken: .*need missing files: hook-input\.mjs/);
  fs.rmSync(path.join(hooks, 'reply-waiter.mjs'));
  assert.match(texts(run(env).provider('linear')), /broken: its hook points to a missing file/);
});

test('the installed copy checks everything except its own files', t => {
  const { hooks, env } = fixture(t, { args: ['--only', 'linear'] });
  const result = spawnSync(process.execPath, [path.join(hooks, 'cli.mjs'), 'doctor'], { env: { ...env, LINEAR_API_KEY: secret }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /not compared, run doctor through npx/);
});

test('failed polls warn, then break after three in a row or a 401, and recover', t => {
  const { run, state, text } = fixture(t, { args: ['--only', 'linear'] });
  const env = { LINEAR_API_KEY: secret };
  const poll = error => recordPoll('linear', error && new Error(error), { target: 'threads', dir: state });
  poll();
  assert.equal(run(env).provider('linear').poll.state, 'ok');
  poll('Linear answered 500');
  assert.deepEqual([run(env).status, run(env).provider('linear').status], [0, 'warning']);
  poll('Linear answered 500');
  poll('Linear answered 500');
  const broken = run(env);
  assert.equal(broken.status, 1);
  assert.match(texts(broken.provider('linear')), /broken: the last 3 checks failed .* Linear answered 500/);
  assert.ok(broken.provider('linear').poll.lastSuccessAt);
  assert.match(text(env), /-> Run doctor with --online/);
  poll();
  assert.equal(run(env).status, 0);
});

test('one refused sign-in is broken and says so', t => {
  const { run, state } = fixture(t, { keychain: ['linear', 'atlassian', 'slack', 'google', 'microsoft', 'gitlab'].map(name => `reply-waiter-${name}`) });
  const refusals = [
    ['linear', 'linear', 'Linear answered 401'], ['atlassian', 'jira', 'Jira answered 401'], ['slack', 'slack', 'Slack answered token_expired'],
    ['google', 'gmail', 'Google sign-in answered 400'], ['microsoft', 'teams', 'Microsoft sign-in answered 400 (invalid_grant)'], ['gitlab', 'gitlab', 'GitLab answered 401'],
  ];
  assert.equal(run().status, 0);
  for (const [, service, error] of refusals) recordPoll(service, new Error(error), { target: 'threads', dir: state });
  const { status, report, provider } = run();
  assert.equal(status, 1);
  assert.equal(report.broken, refusals.length);
  for (const [name, , error] of refusals) assert.ok(texts(provider(name)).startsWith('broken: the sign-in has expired or was refused') && texts(provider(name)).endsWith(error), name);
});

test('stale, stuck and removed GitHub targets', t => {
  const { run, config, save, state } = fixture(t, { args: ['--only', 'github'] });
  config('github', { repos: ['octocat/hello'] });
  recordPoll('github', null, { target: 'octocat/hello', dir: state, now: ago(60) });
  assert.equal(run().provider('github').poll.state, 'ok');
  save('github-watcher.lock', process.pid);
  assert.match(texts(run().provider('github')), new RegExp(`warning: process ${process.pid} is running`));
  fs.rmSync(path.join(state, 'github-watcher.lock'));
  recordPoll('github', null, { target: 'octocat/hello', dir: state, now: ago(2 * 1440) });
  assert.equal(run().provider('github').poll.state, 'stale');
  recordPoll('github', new Error('answered 401'), { target: 'octocat/removed', dir: state });
  assert.equal(run().provider('github').poll.state, 'stale');
  recordPoll('github', new Error('answered 401'), { target: 'octocat/hello', dir: state });
  assert.equal(run().status, 1);
});

test('locks of dead processes are counted without removing them', t => {
  const { run, save, state } = fixture(t, { args: ['--only', 'linear'] });
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  save('wait-s1-linear-1.lock', dead);
  save('watch-s1-linear-1.json', '{}');
  save('wait-s2-linear-2.lock', process.pid);
  save('watch-s2-linear-2.json', '{}');
  const { status, report } = run({ LINEAR_API_KEY: secret });
  assert.equal(status, 0);
  assert.deepEqual(report.locks, { running: 1, leftover: [{ name: 'wait-s1-linear-1.lock', pid: dead }], unattended: 1 });
  assert.ok(fs.existsSync(path.join(state, 'wait-s1-linear-1.lock')));
});

test('Amadan says whether the CLI is missing, signed out or cannot reach its hub', t => {
  const { command, text, config } = fixture(t, { args: ['--only', 'amadan'] });
  config('amadan', {});
  assert.match(text(), /amadan isn't on the PATH this hook runs with[\s\S]*add its folder to the PATH/);
  command('amadan', 'echo "amadan: not logged in" >&2; exit 1');
  assert.doesNotMatch(text(), /isn't on the PATH/);
  assert.match(text({}, '--online'), /amadan is installed but not signed in[\s\S]*amadan agent connect/);
  command('amadan', 'echo "amadan: could not reach the hub" >&2; exit 1');
  assert.match(text({}, '--online'), /could not reach the Amadan hub/);
});

test('a lock whose process id now belongs to a newer process counts as left behind, as the watchers treat it', t => {
  const { run, save, state, bin } = fixture(t, { args: ['--only', 'linear'] });
  fs.symlinkSync('/bin/ps', path.join(bin, 'ps'));
  save('wait-s1-linear-1.lock', process.pid);
  save('watch-s1-linear-1.json', '{}');
  save('codex-worker-s1.pid', process.pid);
  fs.utimesSync(path.join(state, 'wait-s1-linear-1.lock'), 0, 0);
  const { locks } = run({ LINEAR_API_KEY: secret }).report;
  assert.deepEqual(locks, { running: 1, leftover: [{ name: 'wait-s1-linear-1.lock', pid: process.pid }], unattended: 1 });
});

test('an enabled but stopped credential proxy is broken and its Keychain items are checked', t => {
  const { run } = fixture(t, { keychain: ['reply-waiter-linear'], args: ['--only', 'linear,notion'] });
  const { status, report, provider } = run({ REPLY_WAITER_PROXY: '1', NOTION_API_KEY: secret, NOTION_TOKEN: secret });
  assert.equal(status, 1);
  assert.deepEqual(report.proxy, { enabled: true, running: false });
  assert.match(texts(report), /credential proxy is on but not running/);
  assert.equal(provider('linear').credentials[0].source, 'Keychain item reply-waiter-linear, through the credential proxy');
  assert.equal(texts(provider('notion')), 'broken: no credential found');
  assert.deepEqual(run().report.proxy, { enabled: false });
});

test('a watcher switched off for one agent is off, not broken', t => {
  const { run, config } = fixture(t, { gh: false, args: ['--only', 'github'] });
  config('github', { repos: ['octocat/hello'], agents: ['codex'] });
  const { status, provider } = run();
  assert.deepEqual([status, provider('github').status], [0, 'off']);
});

test('only --online tests a credential against its service', async t => {
  const { env, config, home } = fixture(t, { args: ['--only', 'sentry'] });
  let answer = 200;
  const paths = [];
  const server = http.createServer((request, response) => {
    paths.push(request.url);
    response.writeHead(answer, { 'content-type': 'application/json' }).end('[]');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  config('sentry', { instances: { acme: { url: `http://127.0.0.1:${server.address().port}`, org: 'acme' } }, projects: [{ instance: 'acme', project: 'web', folder: home }] });
  const run = async (...flags) => {
    const child = spawn(process.execPath, [cli, 'doctor', '--json', ...flags], { env: { ...env, REPLY_WAITER_ACME_TOKEN: secret } });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    const [status] = await once(child, 'close');
    assert.equal(out.includes(secret), false);
    return { status, sentry: JSON.parse(out).agents[0].providers[0] };
  };
  const offline = await run();
  assert.equal(offline.status, 0, JSON.stringify(offline.sentry));
  assert.equal(paths.length, 0);
  assert.equal((await run('--online')).sentry.credentials[0].online, 'accepted');
  assert.equal(paths.length, 1);
  answer = 401;
  const rejected = await run('--online');
  assert.equal(rejected.status, 1);
  assert.match(texts(rejected.sentry), /broken: the credential for acme was refused/);
  answer = 503;
  const down = await run('--online');
  assert.deepEqual([down.status, down.sentry.credentials[0].online], [0, 'unreachable']);
});

test('an unknown option prints the usage', t => {
  const { env } = fixture(t, { install: false });
  const result = spawnSync(process.execPath, [cli, 'doctor', '--fix'], { env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /doctor \[--online\] \[--json\]/);
});

test('poll records keep the last success, hide secrets and never throw', t => {
  const { state } = fixture(t, { install: false });
  recordPoll('gitlab', null, { target: 'gitlab.com:acme/web', dir: state, now: ago(5) });
  recordPoll('gitlab', new Error(`failed with token ghp_${'a'.repeat(36)}\nmore`), { target: 'gitlab.com:acme/web', dir: state });
  const [record] = pollRecords(state);
  assert.equal(record.failures, 1);
  assert.ok(record.successAt < record.errorAt);
  assert.doesNotMatch(record.error, /aaaa|more/);
  fs.writeFileSync(path.join(state, 'blocked'), '');
  recordPoll('gitlab', null, { dir: path.join(state, 'blocked') });
  process.env.REPLY_WAITER_STATE_DIR = path.join(state, 'threads');
  t.after(() => delete process.env.REPLY_WAITER_STATE_DIR);
  recordThreadPoll('linear', new Error('Linear answered 404'));
  assert.deepEqual(pollRecords(), []);
  recordThreadPoll('linear', new Error('Linear answered 401'));
  assert.equal(pollRecords()[0].target, 'threads');
});

test('installed watchers record each poll for doctor', async t => {
  const { env, config, home, hooks, state, command, run } = fixture(t, { args: ['--only', 'sentry,github'] });
  let answer = 200;
  const server = http.createServer((request, response) => response.writeHead(answer, { 'content-type': 'application/json' }).end('[]')).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  config('sentry', { instances: { acme: { url: `http://127.0.0.1:${server.address().port}`, org: 'acme' } }, projects: [{ instance: 'acme', project: 'web', folder: home }] });
  config('github', { repos: ['octocat/hello'], folders: { [home]: 'octocat/hello' }, ghUser: 'octocat' });
  command('gh', 'exit 1');
  const watch = async name => {
    const child = spawn(process.execPath, [path.join(hooks, `${name}-watcher.mjs`), '--once'], { cwd: home, env: { ...env, REPLY_WAITER_ACME_TOKEN: secret, REPLY_WAITER_SENTRY_DSN: '' }, stdio: ['pipe', 'ignore', 'ignore'] });
    child.stdin.end(JSON.stringify({ session_id: 's1', cwd: home, hook_event_name: 'Stop' }));
    await once(child, 'close');
  };
  const record = source => pollRecords(state).find(item => item.source === source);
  await watch('sentry');
  assert.equal(record('sentry')?.target, 'acme:web');
  assert.equal(record('sentry').failures, 0);
  answer = 401;
  await watch('sentry');
  assert.deepEqual([record('sentry').failures, record('sentry').error], [1, 'acme answered 401']);
  assert.match(texts(run({ REPLY_WAITER_ACME_TOKEN: secret }).provider('sentry')), /broken: the sign-in for acme:web has expired/);
  await watch('github');
  assert.equal(record('github')?.failures, 1);
  assert.match(texts(run({ REPLY_WAITER_ACME_TOKEN: secret }).provider('github')), /broken: the sign-in for octocat\/hello has expired or was refused/);
});

test('GitLab projects and comment threads report every poll', async t => {
  const polls = [];
  const config = { projects: [{ host: 'gitlab.com', project: 'acme/web', folder: '/' }], events: {} };
  const refuse = async () => new Response('', { status: 401 });
  await checkGitlab({ config, tokenFor: () => 'token', fetchImpl: refuse, onPoll: (project, error) => polls.push([project.project, error?.message]) });
  assert.deepEqual(polls, [['acme/web', 'GitLab answered 401']]);
  const thread = { service: 'linear', threadId: 'T1', label: 'ENG-1', where: 'https://linear.app/acme/issue/ENG-1' };
  const stateDir = path.join(fixture(t, { install: false }).home, 'threads');
  await runThreadHook({
    session: 's1', thread, store: threadStore(stateDir), agentCommentIds: () => [], credentialFor: () => 'token', pause: async () => {},
    fetchActivity: async () => { throw new Error('Linear answered 401'); }, onPoll: (service, error) => polls.push([service, error?.message]),
  });
  assert.deepEqual(polls[1], ['linear', 'Linear answered 401']);
});

test('a refused sign-in on a thread shows in doctor while the wait goes on, and clears once a check works', async t => {
  const { run, state } = fixture(t, { args: ['--only', 'linear'] });
  const saved = process.env.REPLY_WAITER_STATE_DIR;
  process.env.REPLY_WAITER_STATE_DIR = state;
  t.after(() => {
    if (saved === undefined) delete process.env.REPLY_WAITER_STATE_DIR;
    else process.env.REPLY_WAITER_STATE_DIR = saved;
  });
  const thread = { service: 'linear', threadId: 'T1', commentId: 'c1', postedAt: ago(5), where: 'ENG-1' };
  const reply = { id: 'r1', body: 'Yes', author: 'Sam', byApp: false, createdAt: ago(1) };
  const linear = () => run({ LINEAR_API_KEY: secret }).provider('linear');
  const threadRecord = () => pollRecords(state).find(item => item.source === 'linear');
  const answers = codes => async () => {
    const code = codes.shift();
    if (code) throw new Error(`Linear answered ${code}`);
    return [reply];
  };
  const claude = codes => {
    const next = answers(codes);
    return runThreadHook({
      session: 's1', thread, store: threadStore(state), agentCommentIds: () => [], credentialFor: () => 'token', pause: async () => {},
      fetchActivity: async () => ({ replies: await next() }), onPoll: recordThreadPoll,
    });
  };
  let time = Date.now();
  const codex = codes => nextReply({
    threads: [thread], credentialFor: () => 'token', agentCommentIds: () => [], now: () => time, pause: async ms => (time += ms), deadline: time + 30 * 60000,
    fetchReplies: answers(codes), onPoll: recordThreadPoll,
  });
  for (const poll of [claude, codex]) {
    const told = await poll([401, 401, 401, 401, 401]);
    assert.match(told.message ?? told.notice, /sign-in was refused/);
    assert.deepEqual([threadRecord().failures, threadRecord().error], [5, 'Linear answered 401']);
    assert.match(texts(linear()), /broken: .*(expired|refused)/);
    const stopped = await poll([403, 403, 404, 404, 404]);
    assert.match(stopped.message ?? stopped.notice, /stopped watching ENG-1/);
    assert.match(texts(linear()), /broken: .*(expired|refused)/);
    assert.ok(await poll([]));
    assert.equal(threadRecord().failures, 0);
    assert.equal(texts(linear()), '');
    fs.rmSync(path.join(state, 'watch-s1-linear-T1.json'), { force: true });
  }
});

test('Slack errors keep the reason and survive a body without one', async t => {
  const files = slackStore(fixture(t, { install: false }).state);
  const failing = body => slackApi('token', files, async () => new Response(body, { status: 200 }))('auth.test');
  await assert.rejects(failing('{"ok":false,"error":"token_expired"}'), /Slack auth\.test failed \(token_expired\)/);
  await assert.rejects(failing('not json'), /Slack auth\.test failed \(HTTP 200\)/);
});
