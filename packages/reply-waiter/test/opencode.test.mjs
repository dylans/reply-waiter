import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { queueArgs } from '../agents.mjs';
import plugin, { toolInput } from '../opencode-plugin.mjs';
import { peerStore, registerPeerSession, sendPeer } from '../peer-messages.mjs';

const root = path.resolve(import.meta.dirname, '..');

const recorded = {
  tool: 'shell',
  info: { name: 'shell', options: { codemode: false }, description: 'Execute a shell command and return its output.', id: 'shell' },
  codemode: false,
  sessionID: 'ses_d5402a435ffezEUw0GWjVa96pu',
  agent: 'build',
  messageID: 'msg_2abfd5cf5001rh4VoQuVI9H5ss',
  id: 'call_1',
  input: { command: 'echo PLUGIN-TEST' },
  status: 'completed',
  result: {
    output: { exitCode: 0, truncated: false, wallTimeSeconds: 0.017, output: 'PLUGIN-TEST\n' },
    content: [{ type: 'text', text: 'PLUGIN-TEST\n' }],
    metadata: { status: 'completed', truncated: false, exit: 0 },
  },
};

const shell = (command, output, sessionID = 'ses_1') => ({
  ...recorded, sessionID, input: { command },
  result: { ...recorded.result, output: { ...recorded.result.output, output }, content: [{ type: 'text', text: output }] },
});

const mcp = (server, name, input, output, sessionID = 'ses_1') => ({
  ...recorded, tool: `${server}_${name}`, sessionID, input,
  info: { name, options: { namespace: server, codemode: true }, id: `${server}_${name}` },
  result: { output, content: [{ type: 'text', text: JSON.stringify(output) }] },
});

const linearPost = (id, sessionID) =>
  mcp('linear', 'save_comment', { issueId: 'ENG-42', body: 'Which color?' }, { id, body: 'Which color?', createdAt: new Date().toISOString() }, sessionID);

const turnEnd = (sessionID, { type = 'succeeded', directory } = {}) => ({
  id: 'evt_1', type: `session.execution.${type}`, data: { sessionID }, ...(directory && { location: { directory } }),
});

const hostScript = `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const { plugin, directory, sessions = {}, steps } = JSON.parse(fs.readFileSync(process.env.SCENARIO, 'utf8'));
const hooks = {};
const events = [];
let wake = () => {};
let subscribed;
const ctx = {
  location: { directory },
  tool: { hook: async (name, run) => { hooks[name] = run; } },
  session: {
    hook: async (name, run) => { hooks[name] = run; },
    get: async ({ sessionID }) => {
      if (!sessions[sessionID]) throw new Error('Session not found');
      return sessions[sessionID];
    },
  },
  event: {
    async *subscribe({ types, signal }) {
      subscribed = signal;
      signal.addEventListener('abort', () => wake());
      while (!signal.aborted) {
        const next = events.shift();
        if (!next) await new Promise(resolve => { wake = resolve; });
        else if (types.includes(next.type)) yield next;
      }
    },
  },
};
const { default: loaded } = await import(pathToFileURL(plugin).href);
const stop = await loaded.setup(ctx);
for (const { tool, prompt, end, pause } of steps) {
  if (tool) await hooks['execute.after']?.(tool);
  if (prompt) await hooks.prompt?.(prompt);
  if (end) { events.push(end); wake(); }
  if (pause) await new Promise(resolve => setTimeout(resolve, pause));
}
stop?.();
console.log(JSON.stringify({ id: loaded.id, hooks: Object.keys(hooks).sort(), stopped: subscribed?.aborted ?? null }));
`;

const fakeFetch = `
import fs from 'node:fs';
globalThis.fetch = async url => {
  const answers = process.env.HOME + '/answers.json';
  const { comment = null } = fs.existsSync(answers) ? JSON.parse(fs.readFileSync(answers, 'utf8')) : {};
  if (String(url).includes('api.linear.app')) return Response.json({ data: { comment } });
  if (String(url).includes('/issues/')) return Response.json([{ id: 8, title: 'missing table', count: 1 }]);
  return Response.json([]);
};
`;

const until = async (check, what) => {
  for (const giveUp = Date.now() + 15000; Date.now() < giveUp; await pause(50)) {
    const found = check();
    if (found) return found;
  }
  return assert.fail(`Timed out waiting for ${what}`);
};

const heldPids = dir => fs.readdirSync(dir, { recursive: true }).map(String)
  .filter(name => /worker-.*\.(pid|json)$|snooze-release-.*\.lock$/.test(name))
  .map(name => Number.parseInt(/\d+/.exec(fs.readFileSync(path.join(dir, name), 'utf8'))?.[0], 10)).filter(pid => pid > 1);

function machine(t, { args = [], env: extra = {} } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-')));
  const file = name => path.join(home, name);
  const state = file('state');
  const bin = file('bin');
  const folder = file('.config/opencode/plugins/reply-waiter');
  for (const dir of [state, bin, file('work')]) fs.mkdirSync(dir);
  t.after(() => {
    for (const pid of heldPids(state)) {
      try {
        process.kill(pid);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const command = (name, body) => fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  command('opencode', `
const fs = require('node:fs');
const record = { args: process.argv.slice(2), agent: process.env.REPLY_WAITER_AGENT ?? null };
if (fs.existsSync(process.env.HOME + '/refuse')) { process.stderr.write('HTTP 404 Not Found'); process.exit(1); }
fs.appendFileSync(process.env.HOME + '/woken', JSON.stringify(record) + '\\n');`);
  command('security', 'process.exit(44);');
  fs.writeFileSync(file('fetch.mjs'), fakeFetch);
  fs.writeFileSync(file('host.mjs'), hostScript);
  const env = {
    HOME: home, PATH: bin, REPLY_WAITER_STATE_DIR: state, LINEAR_API_KEY: 'fixture',
    NODE_OPTIONS: `--import=${JSON.stringify(file('fetch.mjs'))}`, ...extra,
  };
  const cli = (...cliArgs) => execFileSync(process.execPath, [path.join(root, 'cli.mjs'), ...cliArgs], { env, encoding: 'utf8' });
  const installed = cli('install', '--opencode', ...args);
  const lines = name => (fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  const woken = () => lines('woken').map(({ args, agent }) => {
    const server = args[1] === '--server' ? args.splice(1, 2)[1] : null;
    const [verb, method, route, flag, body] = args;
    assert.deepEqual([verb, method, flag, agent], ['api', 'post', '--data', null]);
    return { server, session: /^\/api\/session\/(.+)\/synthetic$/.exec(route)[1], ...JSON.parse(body) };
  });
  const node = (script, scriptArgs, { input = {}, extra: more = {} } = {}) => new Promise(resolve => {
    const child = execFile(process.execPath, [script, ...scriptArgs], { cwd: file('work'), env: { ...env, ...more }, timeout: 20000 }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
  const play = async (steps, { sessions = { ses_1: {} }, serverArgs = [], env: more } = {}) => {
    fs.writeFileSync(file('scenario.json'), JSON.stringify({ plugin: path.join(folder, 'index.js'), directory: file('work'), sessions, steps }));
    const { code, stdout, stderr } = await node(file('host.mjs'), serverArgs, { extra: { SCENARIO: file('scenario.json'), ...more } });
    assert.equal(code, 0, stderr);
    return { ...JSON.parse(stdout), stderr };
  };
  const read = name => (fs.existsSync(path.join(state, name)) ? JSON.parse(fs.readFileSync(path.join(state, name), 'utf8')) : null);
  const write = (name, value) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true });
    fs.writeFileSync(file(name), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const answer = (id, body) => write('answers.json', { comment: {
    id, body: 'Which color?', createdAt: new Date(Date.now() - 60000).toISOString(), user: { name: 'Me' },
    children: { nodes: [{ id: `${id}-reply`, body, createdAt: new Date(Date.now() + 1000).toISOString(), user: { name: 'Sam' } }] },
  } });
  return { home, folder, state, file, env, cli, installed, woken, node, play, read, write, answer };
}

test('a finished shell command becomes the hook input the watchers already read', () => {
  assert.deepEqual(toolInput(recorded, '/work/app'), {
    session_id: 'ses_d5402a435ffezEUw0GWjVa96pu', cwd: '/work/app', hook_event_name: 'PostToolUse', tool_name: 'shell',
    tool_input: { command: 'echo PLUGIN-TEST' },
    tool_response: { exitCode: 0, truncated: false, wallTimeSeconds: 0.017, output: 'PLUGIN-TEST\n' },
    duration_ms: 17,
  });
});

test('a command run in another folder is reported from that folder', () => {
  const inFolder = workdir => toolInput({ ...recorded, input: { command: 'git push', workdir } }, '/work/app').tool_input;
  assert.deepEqual(inFolder('../site'), { command: 'git push', workdir: '/work/site' });
  assert.deepEqual(inFolder('/elsewhere'), { command: 'git push', workdir: '/elsewhere' });
});

test('an MCP call gets the name the other agents use, and other tools and failures are left out', () => {
  assert.equal(toolInput(linearPost('c-9'), '/work').tool_name, 'mcp__linear__save_comment');
  assert.equal(toolInput({ ...recorded, tool: 'read', info: { name: 'read', options: { codemode: false } } }, '/work'), null);
  const { result, ...failed } = { ...recorded, status: 'error', error: { message: 'timed out' } };
  assert.equal(toolInput(failed, '/work'), null);
});

const randomFrom = seed => () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};

test('any command, output and wake text reaches its own session unchanged', () => {
  const next = randomFrom(20261225);
  const pieces = ['"', "'", '\\', '\n', '\r', '\0', '$(id)', '`', '--data', '--server', '<b>', '{"text":"x"}', '/', '%2F', '../', ' ', 'é', '😀', '\ud800', ' ', 'plain'];
  const text = () => Array.from({ length: 1 + Math.floor(next() * 12) }, () => pieces[Math.floor(next() * pieces.length)]).join('');
  for (let round = 0; round < 500; round += 1) {
    const [session, command, output] = [text(), text(), text()];
    const input = toolInput(shell(command, output, session), '/work');
    assert.deepEqual([input.session_id, input.tool_input.command, input.tool_response.output], [session, command, output]);
    if (!session.isWellFormed()) continue;
    const [verb, method, route, flag, body, ...rest] = queueArgs(session, output, {}, 'opencode');
    assert.deepEqual([verb, method, flag, rest], ['api', 'post', '--data', []]);
    const [, api, sessions, id, action, ...extra] = route.split('/');
    assert.deepEqual([api, sessions, decodeURIComponent(id), action, extra], ['api', 'session', session, 'synthetic', []]);
    assert.deepEqual(JSON.parse(body), { text: output });
  }
});

test('a comment posted from opencode wakes the session that posted it when someone answers', { timeout: 60000 }, async t => {
  const m = machine(t);
  m.answer('c-9', 'Blue, please.');
  const { id, hooks, stopped, stderr } = await m.play([{ tool: linearPost('c-9') }, { end: turnEnd('ses_1') }, { pause: 1500 }]);
  assert.deepEqual([id, hooks, stopped, stderr], [plugin.id, ['execute.after', 'prompt'], true, '']);
  const [wake] = await until(() => m.woken().length && m.woken(), 'the wake');
  assert.equal(wake.session, 'ses_1');
  assert.match(wake.text, /Sam replied[\s\S]*Blue, please\./);
  await pause(500);
  assert.equal(m.woken().length, 1);
});

test('a watcher started at the end of a turn wakes the session, and one saved provider runs alone', { timeout: 60000 }, async t => {
  const watch = async args => {
    const m = machine(t, { args, env: { REPLY_WAITER_ERRORS_TOKEN: 'fixture' } });
    m.write('.config/reply-waiter/sentry.json', { instances: { errors: { url: 'https://errors.example', org: 'org' } }, projects: [{ instance: 'errors', project: 'app', folder: m.file('work') }] });
    m.write('.config/reply-waiter/profile.json', { preset: 'engineer' });
    m.write('state/sentry-watcher.json', { 'errors:app': { since: new Date(Date.now() - 60000).toISOString(), issues: {} } });
    const { stderr } = await m.play([{ end: turnEnd('ses_1', { directory: m.file('work') }) }, { pause: 1500 }]);
    assert.equal(stderr, '');
    return m;
  };
  const chosen = await watch(['--only', 'sentry']);
  const [wake] = await until(() => chosen.woken().length && chosen.woken(), 'the issue');
  assert.equal(wake.session, 'ses_1');
  assert.match(wake.text, /missing table[\s\S]*Run node ~\/\.config\/opencode\/plugins\/reply-waiter\/sentry-watcher\.mjs mute issue\./);
  assert.equal(chosen.read('sentry-sessions.json').ses_1.agent, 'opencode');
  const other = await watch(['--only', 'linear']);
  await pause(1500);
  assert.deepEqual(other.woken(), []);
  assert.equal(other.read('sentry-sessions.json'), null);
});

test('a missing key is told once as a wake, because a plugin has no turn end to hold open', { timeout: 60000 }, async t => {
  const m = machine(t, { env: { LINEAR_API_KEY: '' } });
  const { stderr } = await m.play([{ tool: linearPost('c-9') }, { pause: 1000 }, { end: turnEnd('ses_1') }, { pause: 1500 }, { end: turnEnd('ses_1') }, { pause: 1500 }]);
  assert.equal(stderr, '');
  assert.equal(m.woken().length, 1);
  assert.match(m.woken()[0].text, /reply-waiter-linear/);
});

test('a missing deploy token is told as a wake too', { timeout: 60000 }, async t => {
  const m = machine(t);
  await m.play([{ tool: shell('vercel --prod', 'Production: https://example-app.vercel.app\nInspect: https://vercel.com/example/app/abc123') }]);
  const [wake] = m.woken();
  assert.equal(wake.session, 'ses_1');
  assert.match(wake.text, /VERCEL_TOKEN/);
});

test('reviewing in opencode sends the next review request to opencode', { timeout: 60000 }, async t => {
  const m = machine(t);
  assert.match(m.cli('routing'), /^github\/review +opencode \(install default\)/m);
  m.write('state/routing-installs.json', { github: ['claude', 'codex', 'opencode'] });
  assert.match(m.cli('routing'), /^github\/review +claude \(install default\)/m);
  await m.play([{ tool: shell('gh pr review 42 --approve --repo example/app', 'Approved pull request example/app#42') }]);
  assert.deepEqual(m.read('usage.json').map(({ agent, provider, kind }) => [agent, provider, kind]), [['opencode', 'github', 'review']]);
  assert.match(m.cli('routing'), /^github\/review +opencode \(learned from review/m);
});

test('work done by a subagent wakes the session that started it', { timeout: 60000 }, async t => {
  const m = machine(t);
  const sessions = { ses_1: {}, ses_2: { parentID: 'ses_1' }, ses_3: { parentID: 'ses_2' } };
  await m.play([{ tool: linearPost('c-1', 'ses_3') }, { tool: linearPost('c-2', 'ses_3') }, { tool: linearPost('c-3', 'ses_unknown') }, { pause: 2000 }], { sessions });
  assert.deepEqual(m.read('codex-pending-ses_1.json').map(({ threadId }) => threadId).sort(), ['c-1', 'c-2']);
  assert.deepEqual(m.read('codex-pending-ses_unknown.json').map(({ threadId }) => threadId), ['c-3']);
  assert.equal(m.read('codex-pending-ses_3.json'), null);
});

test('only a turn of this folder\'s own sessions starts its watchers', { timeout: 60000 }, async t => {
  const m = machine(t);
  const sessions = { ses_1: { location: { directory: m.file('work') } }, ses_2: { parentID: 'ses_1' }, ses_3: { location: { directory: '/elsewhere' } } };
  await m.play([
    { end: turnEnd('ses_2') }, { end: turnEnd('ses_3') }, { end: turnEnd('ses_1', { directory: '/elsewhere' }) },
    { end: { ...turnEnd('ses_1'), type: 'session.idle' } }, { pause: 1000 },
  ], { sessions });
  assert.equal(m.read('peer-sessions.json'), null);
  for (const type of ['succeeded', 'failed', 'interrupted']) {
    await m.play([{ end: turnEnd(`ses_${type}`, { type }) }, { pause: 1000 }]);
  }
  assert.deepEqual(Object.entries(m.read('peer-sessions.json')).map(([id, { tool, mode, cwd }]) => [id, tool, mode, cwd]).sort(),
    ['failed', 'interrupted', 'succeeded'].map(type => [`ses_${type}`, 'opencode', 'queue', m.file('work')]));
});

test('a human prompt resumes peer messages a loop had paused', { timeout: 60000 }, async t => {
  const m = machine(t);
  m.write('state/peer-loops.json', { [JSON.stringify(['a', 'ses_1'])]: { from: 'a', at: Date.now(), count: 12, paused: true } });
  await m.play([{ prompt: { sessionID: 'ses_1', prompt: { text: 'Carry on.' } } }, { pause: 1000 }]);
  assert.deepEqual(m.read('peer-loops.json'), {});
});

test('a private server stays off unless its address is set', { timeout: 60000 }, async t => {
  const m = machine(t);
  const play = (serverArgs, env) => m.play([{ tool: linearPost('c-9') }], { serverArgs, env });
  for (const args of [['serve', '--stdio', '--port', '0'], ['serve', '--port', '4096']]) {
    const { hooks, stopped, stderr } = await play(args);
    assert.deepEqual([hooks, stopped], [[], null]);
    assert.match(stderr, /^reply-waiter: off, because[^\n]*REPLY_WAITER_OPENCODE_SERVER[^\n]*\n$/);
  }
  assert.equal((await play(['serve', '--service'])).stderr, '');
  const addressed = await play(['serve', '--port', '4096'], { REPLY_WAITER_OPENCODE_SERVER: 'http://127.0.0.1:4096' });
  assert.deepEqual([addressed.hooks, addressed.stderr], [['execute.after', 'prompt'], '']);
});

test('a server with its own address gets its wakes there', { timeout: 60000 }, async t => {
  const m = machine(t);
  const server = 'http://127.0.0.1:4096';
  m.answer('c-9', 'Blue, please.');
  await m.play([{ tool: linearPost('c-9') }], { serverArgs: ['serve', '--port', '4096'], env: { REPLY_WAITER_OPENCODE_SERVER: server } });
  const [wake] = await until(() => m.woken().length && m.woken(), 'the wake');
  assert.deepEqual([wake.server, wake.session], [server, 'ses_1']);
  assert.equal(m.read('peer-sessions.json').ses_1.mode, 'own-server');
});

test('nothing runs on a broken provider list, and no failure reaches the tool call', { timeout: 60000 }, async t => {
  const m = machine(t);
  for (const list of ['{"only":', '{"only":"linear"}', 'null']) {
    fs.writeFileSync(path.join(m.folder, 'providers.json'), list);
    const { stderr } = await m.play([{ tool: shell('echo hi', 'hi\n') }, { tool: shell('echo hi', 'hi\n') }, { tool: linearPost('c-9') }, { end: turnEnd('ses_1') }, { pause: 500 }]);
    assert.match(stderr, /^reply-waiter: providers\.json can't be used, so nothing runs: [^\n]+\n$/, list);
  }
  assert.deepEqual(fs.readdirSync(m.state), ['routing-installs.json']);
  fs.rmSync(path.join(m.folder, 'providers.json'));
  fs.rmSync(m.file('bin/node'));
  const { stderr } = await m.play([{ tool: shell('echo hi', 'hi\n') }, { tool: {} }]);
  assert.match(stderr, /spawn node ENOENT/);
});

test('a refused wake is kept and goes out on the next try', { timeout: 60000 }, async t => {
  const m = machine(t);
  const wake = () => m.node(path.join(m.folder, 'wake-try.mjs'), [], { extra: { REPLY_WAITER_AGENT: 'opencode' } });
  fs.writeFileSync(path.join(m.folder, 'wake-try.mjs'), [
    "import { queueWake, textAlert } from './wake-gate.mjs';",
    "const alert = process.env.HOME && !process.argv[2] ? textAlert('Build finished.', ['deploy']) : null;",
    "console.log(JSON.stringify(queueWake(alert, { session: 'ses_1', source: 'deploy' })));",
  ].join('\n'));
  m.write('refuse', 'yes');
  assert.deepEqual(JSON.parse((await wake()).stdout), { status: 'failed', stderr: 'HTTP 404 Not Found' });
  assert.equal(m.read('snooze-held-ses_1.json').items.length, 1);
  fs.rmSync(m.file('refuse'));
  await m.node(path.join(m.folder, 'wake-gate.mjs'), ['release', 'ses_1', 'opencode']);
  assert.deepEqual(m.woken().map(({ session, text }) => [session, text]), [['ses_1', 'Build finished.']]);
  assert.equal(m.read('snooze-held-ses_1.json'), null);
});

test('a snooze holds an opencode wake and releases it to the same session', { timeout: 60000 }, async t => {
  const m = machine(t);
  m.cli('snooze', '2h');
  m.answer('c-9', 'Blue, please.');
  await m.play([{ tool: linearPost('c-9') }]);
  const held = await until(() => m.read('snooze-held-ses_1.json')?.items, 'the held reply');
  assert.deepEqual(held.map(({ tool, source }) => [tool, source]), [['opencode', 'replies']]);
  assert.deepEqual(m.woken(), []);
  m.cli('snooze', 'off');
  const [wake] = await until(() => m.woken().length && m.woken(), 'the released reply');
  assert.equal(wake.session, 'ses_1');
  assert.match(wake.text, /A snooze held 1 update[\s\S]*Blue, please\./);
});

test('a message sent from Claude Code during a snooze reaches opencode when the snooze ends', { timeout: 60000 }, async t => {
  const m = machine(t);
  const store = peerStore(m.state);
  registerPeerSession({ session: 'claude-1', cwd: '/work/app', tool: 'claude', store });
  registerPeerSession({ session: 'ses_1', cwd: '/work/app', tool: 'opencode', mode: 'queue', store });
  m.cli('snooze', '2h');
  const { code, stdout } = await m.node(path.join(root, 'peer-messages.mjs'), ['send', '--to', 'ses_1', '--from-session', 'claude-1', 'The schema moved to v2.']);
  assert.equal(code, 0);
  assert.match(stdout, /a snooze is on/);
  assert.deepEqual(m.woken(), []);
  m.cli('snooze', 'off');
  const [wake] = await until(() => m.woken().length && m.woken(), 'the held message');
  assert.equal(wake.session, 'ses_1');
  assert.match(wake.text, /The schema moved to v2\./);
});

const peers = (t, { mode = 'queue' } = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-peers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = process.env.REPLY_WAITER_STATE_DIR;
  process.env.REPLY_WAITER_STATE_DIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.REPLY_WAITER_STATE_DIR;
    else process.env.REPLY_WAITER_STATE_DIR = before;
  });
  const store = peerStore(dir);
  registerPeerSession({ session: 'claude-1', cwd: '/work/app', tool: 'claude', store });
  registerPeerSession({ session: 'ses_1', cwd: '/work/app', tool: 'opencode', mode, store });
  const calls = [];
  const send = options => sendPeer({ store, env: {}, profile: null, cwd: '/nowhere', body: 'The schema moved to v2.', runQueue: (args, tool) => (calls.push([tool, args]), { status: 0 }), ...options });
  return { store, send, calls };
};

test('a Claude Code session can wake an opencode session on the shared server', t => {
  const { send, calls } = peers(t);
  assert.equal(send({ fromSession: 'claude-1', to: 'ses_1' }).queued, 'queued');
  const [[tool, args]] = calls;
  assert.deepEqual([tool, ...args.slice(0, 4)], ['opencode', 'api', 'post', '/api/session/ses_1/synthetic', '--data']);
  const { text } = JSON.parse(args[4]);
  assert.match(text, /from claude session claude-1[\s\S]*The schema moved to v2\.[\s\S]*node ~\/\.config\/opencode\/plugins\/reply-waiter\/peer-messages\.mjs mute peer/);
  assert.deepEqual(send({ fromSession: 'claude-1', to: 'ses_1', body: 'Port 3001 is free.', dryRun: true }).queue.slice(0, 4), ['api', 'post', '/api/session/ses_1/synthetic', '--data']);
});

test('a session on its own server is not woken through the shared one', t => {
  const { store, send, calls } = peers(t, { mode: 'own-server' });
  assert.equal(send({ fromSession: 'claude-1', to: 'ses_1' }).queued, null);
  assert.deepEqual(calls, []);
  assert.equal(store.inbox('ses_1').length, 1);
});

test('an opencode session sends as itself, even when its server was started from another agent', t => {
  const { send } = peers(t);
  const env = { OPENCODE_SESSION_ID: 'ses_1', CLAUDE_CODE_SESSION_ID: 'claude-1', CODEX_THREAD_ID: 'codex-1' };
  const { message } = send({ env, to: 'claude-1' });
  assert.deepEqual([message.from.session, message.from.tool], ['ses_1', 'opencode']);
});

test('follow records the opencode session that ran it', { timeout: 60000 }, t => {
  const m = machine(t, { env: { OPENCODE_SESSION_ID: 'ses_1' } });
  assert.equal(m.cli('follow', 'https://github.com/example/app/pull/42'), 'example/app#42: unowned -> ses_1\n');
});
