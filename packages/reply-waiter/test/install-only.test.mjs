import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hookFiles, install, parseInstallArgs } from '../cli.mjs';

const cli = path.resolve(import.meta.dirname, '../cli.mjs');
const sources = {
  github: ['github-watcher', 'github-watcher'],
  gitlab: ['gitlab-watcher', 'gitlab-watcher'],
  slack: ['slack-watcher'],
  amadan: ['reply-waiter', 'reply-waiter'],
  granola: ['granola-watcher'],
  errors: ['sentry-watcher'],
  deploys: ['deploy-watcher', 'deploy-watcher'],
  peers: ['peer-messages', null, 'peer-messages'],
  replies: ['reply-waiter', 'reply-waiter'],
};
const commands = ({ hooks }, event) => (hooks[event] ?? []).flatMap(group => group.hooks.map(hook => hook.command));
const fixture = (t, codex) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'only-install-')));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const dir = path.join(home, codex ? '.codex' : '.claude');
  const target = path.join(dir, codex ? 'hooks.json' : 'settings.json');
  const env = { HOME: home, PATH: path.dirname(process.execPath), REPLY_WAITER_STATE_DIR: path.join(home, 'state') };
  const args = only => [...(codex ? ['--codex'] : []), '--only', only];
  const run = (only, ...extra) => execFileSync(process.execPath, [cli, 'install', ...args(only), ...extra], { env, encoding: 'utf8' });
  const write = text => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, text, { mode: 0o600 });
  };
  const settings = () => JSON.parse(fs.readFileSync(target, 'utf8'));
  const fire = (event, data = {}, extra = {}) => commands(settings(), event).map(command => spawnSync('/bin/sh', ['-c', command], {
    env: { ...env, ...extra }, input: JSON.stringify({ session_id: 'test', cwd: home, hook_event_name: event, ...data }), encoding: 'utf8', timeout: 2500,
  }));
  return { home, dir, target, args, env, run, write, settings, fire };
};

for (const codex of [false, true]) {
  const tool = codex ? 'Codex' : 'Claude Code';
  for (const [name, scripts] of Object.entries(sources)) {
    test(tool + ' installs only ' + name + ' with the full hook file list', t => {
      const f = fixture(t, codex);
      const options = { ...parseInstallArgs(f.args(name), f.home), home: f.home };
      const preview = install({ ...options, dryRun: true });
      assert.equal(fs.existsSync(f.dir), false);
      const result = install(options);
      assert.deepEqual(f.settings(), JSON.parse(preview.settings));
      for (const file of hookFiles) assert.ok(fs.existsSync(path.join(result.dir, file)), file);
      const events = ['Stop', 'PostToolUse', 'UserPromptSubmit'];
      for (const [index, event] of events.entries()) {
        const script = codex && name === 'peers' && index === 1 ? 'codex-reply-waiter' : scripts[index];
        const selected = commands(f.settings(), event);
        assert.equal(selected.length, script ? 1 : 0, event);
        if (!script) continue;
        const shared = codex && event !== 'UserPromptSubmit';
        assert.ok(selected[0].includes('/' + (shared ? 'codex-reply-waiter' : script) + '.mjs"'), selected[0]);
        if (shared || script === 'reply-waiter') assert.ok(selected[0].endsWith(' --only ' + name), selected[0]);
      }
    });
  }

  test(tool + ' preview, merge, repeat and preserve unrelated settings and hook options', t => {
    const f = fixture(t, codex);
    const original = { env: { PRIVATE_VALUE: 'not-for-output' }, hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'echo keep' }] }], SessionStart: [{ hooks: [] }],
    } };
    f.write(JSON.stringify(original));
    const preview = f.run('amadan,peers,peers', '--dry-run');
    assert.deepEqual(f.settings(), original);
    assert.doesNotMatch(preview, /not-for-output/);
    const changes = JSON.parse(preview.slice(preview.indexOf('{')));
    f.run('amadan,peers,peers');
    assert.deepEqual(commands(f.settings(), 'Stop'), ['echo keep', ...commands(changes, 'Stop')]);
    const current = f.settings();
    current.hooks.Stop.flatMap(group => group.hooks).find(hook => hook.command.includes('reply-waiter.mjs')).timeout = 125;
    f.write(JSON.stringify(current));
    f.run('replies,peers,github');
    const after = f.settings();
    assert.deepEqual(after.env, original.env);
    assert.deepEqual(after.hooks.SessionStart, original.hooks.SessionStart);
    assert.equal(commands(after, 'UserPromptSubmit').length, 1);
    assert.equal(commands(after, 'Stop').length, codex ? 2 : 4);
    for (const event of ['Stop', 'PostToolUse']) {
      const shared = commands(after, event).filter(cmd => cmd.includes('reply-waiter.mjs'));
      assert.equal(shared.length, 1);
      assert.match(shared[0], /\bamadan\b/);
      assert.match(shared[0], /\breplies\b/);
      if (codex) assert.match(shared[0], /\bgithub\b/);
    }
    assert.equal(after.hooks.Stop.flatMap(group => group.hooks).find(hook => hook.command.includes('reply-waiter.mjs')).timeout, 125);
    const before = fs.readFileSync(f.target, 'utf8');
    f.run('github,replies,amadan,peers');
    assert.equal(fs.readFileSync(f.target, 'utf8'), before);
    assert.equal(fs.statSync(f.target).mode & 0o777, 0o600);
  });

  test(tool + ' refuses invalid selections and invalid existing profiles before copying', t => {
    const f = fixture(t, codex);
    for (const bad of ['githb', 'github,,peers', '', '--dry-run', 'constructor']) {
      const result = spawnSync(process.execPath, [cli, 'install', ...f.args(bad)], { env: f.env, encoding: 'utf8' });
      assert.equal(result.status, 1);
      for (const source of Object.keys(sources)) assert.ok(result.stderr.includes(source), result.stderr);
      assert.equal(fs.existsSync(f.dir), false);
    }
    for (const text of ['{', '[]', '{"hooks":[]}', '{"hooks":{"Stop":"bad"}}']) {
      f.write(text);
      const result = spawnSync(process.execPath, [cli, 'install', ...f.args('github')], { env: f.env, encoding: 'utf8' });
      assert.equal(result.status, 1);
      assert.equal(fs.readFileSync(f.target, 'utf8'), text);
      assert.equal(fs.existsSync(path.join(f.dir, 'hooks')), false);
    }
  });
}

const comment = {
  tool_name: 'mcp__linear__save_comment', tool_input: { issueId: 'ENG-42', body: 'Which?' },
  tool_response: [{ type: 'text', text: JSON.stringify({ id: 'c-9', body: 'Which?', createdAt: new Date().toISOString() }) }],
};

for (const codex of [false, true]) {
  const tool = codex ? 'Codex' : 'Claude Code';
  test(tool + ' scopes shared hooks to the chosen features and keeps unrelated waits intact', t => {
    const f = fixture(t, codex);
    f.run('amadan');
    if (codex) {
      const config = path.join(f.home, '.config/reply-waiter');
      fs.mkdirSync(config, { recursive: true });
      fs.writeFileSync(path.join(config, 'amadan.json'), '{"agents":["codex"]}');
    }
    const state = f.env.REPLY_WAITER_STATE_DIR;
    fs.mkdirSync(state, { recursive: true });
    const pending = path.join(state, 'codex-pending-test.json');
    const batch = path.join(state, 'thread-batch-test.json');
    const thread = { service: 'linear', threadId: 'c-9', postedAt: new Date().toISOString() };
    fs.writeFileSync(pending, JSON.stringify([thread]));
    fs.writeFileSync(batch, JSON.stringify({ session: 'test', events: [{ thread, reply: { id: '1', kind: 'feedback', body: 'Private reply' } }] }));
    for (const result of [...f.fire('PostToolUse', comment), ...f.fire('Stop')]) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
    }
    assert.equal(fs.existsSync(path.join(state, 'peer-sessions.json')), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(pending, 'utf8')), [thread]);
    assert.equal(JSON.parse(fs.readFileSync(batch, 'utf8')).events[0].reply.id, '1');
    f.run('replies');
    const [result] = f.fire('Stop');
    assert.match(codex ? result.stdout : result.stderr, codex ? /reply-waiter-linear/ : /Private reply/);
  });

  test(tool + ' reuses a full existing install without adding a second dispatcher', t => {
    const f = fixture(t, codex);
    const full = install({ home: f.home, dir: path.join(f.dir, 'hooks'), codex, dryRun: true });
    f.write(full.settings);
    f.run('github,gitlab,errors,deploys,replies,peers,amadan');
    assert.deepEqual(f.settings(), JSON.parse(full.settings));
  });
}

test('Codex peers alone ignores opted-in watchers and pending replies', t => {
  const f = fixture(t, true);
  const config = path.join(f.home, '.config/reply-waiter');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'deploy.json'), '{"agents":["codex"]}');
  f.run('peers');
  const state = f.env.REPLY_WAITER_STATE_DIR;
  fs.mkdirSync(state, { recursive: true });
  const pending = path.join(state, 'deploy-pending-test.json');
  fs.writeFileSync(pending, '{"deploys":[{"outcome":"succeeded","ref":"abc","provider":"github"}]}');
  const [result] = f.fire('Stop');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(fs.existsSync(path.join(state, 'peer-sessions.json')), true);
  assert.equal(fs.existsSync(pending), true);
  f.run('deploys');
  const [next] = f.fire('Stop');
  assert.match(JSON.parse(next.stdout).reason, /abc/);
});

test('Claude GitLab alone records ownership without watching general replies', t => {
  const f = fixture(t, false);
  const config = path.join(f.home, '.config/reply-waiter');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'gitlab.json'), '{"agents":["codex","claude"]}');
  f.run('gitlab');
  const [result] = f.fire('PostToolUse', { tool_name: 'Bash', tool_input: { command: 'glab mr create' },
    tool_response: { stdout: 'https://gitlab.example/example/app/-/merge_requests/42' } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.readdirSync(f.env.REPLY_WAITER_STATE_DIR).some(name => name.startsWith('watcher-owner-mr-')));
});

test('adding a Codex watcher extends an older command in place and the preview matches the update', t => {
  const f = fixture(t, true);
  const config = path.join(f.home, '.config/reply-waiter');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'github.json'), '{"agents":["codex"]}');
  const full = install({ home: f.home, dir: path.join(f.dir, 'hooks'), codex: true, dryRun: true });
  f.write(full.settings);
  const preview = f.run('gitlab,errors,peers', '--dry-run');
  const changes = JSON.parse(preview.slice(preview.indexOf('{')));
  assert.deepEqual(f.settings(), JSON.parse(full.settings));
  f.run('gitlab,errors,peers');
  for (const event of ['PostToolUse', 'Stop']) {
    assert.equal(commands(f.settings(), event).length, 1);
    assert.deepEqual(commands(f.settings(), event), commands(changes, event));
  }
  assert.match(commands(f.settings(), 'Stop')[0], / stop github gitlab sentry$/);
  assert.match(commands(f.settings(), 'PostToolUse')[0], / post github gitlab$/);
  assert.deepEqual(commands(changes, 'UserPromptSubmit'), []);
});

test('a custom hooks path containing the flag text is quoted, and repeated installs keep the symlink and permissions', t => {
  const f = fixture(t, false);
  const shared = path.join(f.home, 'shared.json');
  const folder = path.join(f.home, 'test --only files');
  fs.mkdirSync(f.dir);
  fs.writeFileSync(shared, '{"env":{"KEEP":"yes"}}', { mode: 0o640 });
  fs.symlinkSync(shared, f.target);
  f.run('replies', '--dir', folder);
  f.run('amadan', '--dir', folder);
  assert.equal(fs.lstatSync(f.target).isSymbolicLink(), true);
  assert.equal(fs.statSync(f.target).mode & 0o777, 0o640);
  assert.equal(f.settings().env.KEEP, 'yes');
  assert.equal(commands(f.settings(), 'Stop').length, 1);
  assert.match(commands(f.settings(), 'Stop')[0], / --only amadan,replies$/);
  assert.equal(f.fire('Stop')[0].status, 0);
});
