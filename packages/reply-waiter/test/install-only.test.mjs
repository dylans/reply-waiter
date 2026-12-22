import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hookFiles, install, parseInstallArgs } from '../cli.mjs';
import { presets } from '../presets.mjs';
import { hookFeatures } from '../watcher-runtime.mjs';

const cli = path.resolve(import.meta.dirname, '../cli.mjs');
const replies = {
  gitlab: ['gitlab'], slack: ['slack'], amadan: ['amadan'], linear: ['linear'], notion: ['notion'], figma: ['figma'],
  atlassian: ['jira', 'confluence'], discord: ['discord'], google: ['gmail', 'calendar', 'drive'], microsoft: ['teams', 'outlook', 'sharepoint'],
};
const replyProviders = Object.keys(replies);
const sources = {
  github: ['github-watcher', ['reply-waiter', 'github-watcher']],
  gitlab: [['reply-waiter', 'gitlab-watcher'], 'reply-waiter'],
  slack: [['reply-waiter', 'slack-watcher'], 'reply-waiter'],
  ...Object.fromEntries(replyProviders.slice(2).map(name => [name, ['reply-waiter', 'reply-waiter']])),
  granola: ['granola-watcher', 'reply-waiter'],
  sentry: ['sentry-watcher', 'reply-waiter'],
  deploys: ['deploy-watcher', 'deploy-watcher'],
  peers: ['peer-messages', null, 'peer-messages'],
};
const commands = ({ hooks }, event) => (hooks[event] ?? []).flatMap(group => group.hooks.map(hook => hook.command));
const fixture = (t, codex) => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'only-install-')));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const dir = path.join(home, codex ? '.codex' : '.claude');
  const target = path.join(dir, codex ? 'hooks.json' : 'settings.json');
  const env = { HOME: home, PATH: path.dirname(process.execPath), REPLY_WAITER_CODEX_MODE: 'stop', REPLY_WAITER_STATE_DIR: path.join(home, 'state') };
  const args = only => [...(codex ? ['--codex'] : []), '--only', only];
  const installArgs = (...args) => execFileSync(process.execPath, [cli, 'install', ...(codex ? ['--codex'] : []), ...args], { env, encoding: 'utf8' });
  const run = (only, ...extra) => installArgs('--only', only, ...extra);
  const write = text => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(target, text, { mode: 0o600 });
  };
  const settings = () => JSON.parse(fs.readFileSync(target, 'utf8'));
  const fire = (event, data = {}, extra = {}) => commands(settings(), event).map(command => spawnSync('/bin/sh', ['-c', command], {
    env: { ...env, ...extra }, input: JSON.stringify({ session_id: 'test', cwd: home, hook_event_name: event, ...data }), encoding: 'utf8', timeout: 2500,
  }));
  return { home, dir, target, args, env, run, installArgs, write, settings, fire };
};

test('fixed groups expand to canonical provider names and mix with individual selections', () => {
  const select = (...args) => parseInstallArgs(['--only', ...args]).only;
  assert.deepEqual(select('replies'), replyProviders);
  assert.deepEqual(select('linear,reviews'), ['github', 'gitlab', 'linear']);
  assert.deepEqual(select('sentry,errors,ops'), ['sentry', 'deploys']);
  assert.deepEqual(select('google,requests,slack,linear'), ['slack', 'amadan', 'linear', 'google']);
  assert.deepEqual(select('reviews'), ['github', 'gitlab']);
  assert.deepEqual(select('requests'), ['slack', 'amadan']);
  assert.deepEqual(select('ops'), ['sentry', 'deploys']);
  assert.deepEqual(select('meetings'), ['granola']);
  assert.deepEqual(select('reviews, github,ops', '--only', 'deploys,reviews'), ['github', 'gitlab', 'sentry', 'deploys']);
  assert.deepEqual(select('peers,all,meetings'), Object.keys(sources));
  assert.deepEqual(select('requests,ops,peers,replies,meetings,reviews'), Object.keys(sources));
  assert.throws(() => select('reviews,custom'), /custom.*reviews.*requests.*ops.*meetings.*all/);
});

test('profiles follow wake and batch kinds in the role presets', () => {
  const select = role => parseInstallArgs(['--profile', role]).only;
  assert.deepEqual(select('engineer'), ['github', ...replyProviders, 'sentry', 'deploys', 'peers']);
  assert.deepEqual(select('infra'), select('engineer'));
  assert.deepEqual(select('product'), ['github', ...replyProviders, 'granola', 'peers']);
  assert.deepEqual(select('designer'), ['github', ...replyProviders, 'peers']);
  const original = presets.product;
  try {
    presets.product = { ...original, issue: 'batch', meeting: 'off' };
    assert.deepEqual(select('product'), ['github', ...replyProviders, 'sentry', 'peers']);
  } finally {
    presets.product = original;
  }
});

for (const codex of [false, true]) {
  const tool = codex ? 'Codex' : 'Claude Code';
  test(tool + ' previews and saves the preset and installs the union once, in either order', t => {
    const f = fixture(t, codex);
    const file = path.join(f.home, '.config', 'reply-waiter', 'profile.json');
    const preview = f.installArgs('--profile', 'designer', '--only', 'ops,github', '--dry-run');
    assert.ok(preview.includes(file));
    assert.match(preview, /designer/);
    assert.deepEqual(fs.readdirSync(f.home), []);
    f.run('github,ops', '--profile', 'designer');
    assert.deepEqual(f.settings(), JSON.parse(preview.slice(preview.indexOf('{'))));
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), { preset: 'designer', overrides: {} });
    const expected = fixture(t, codex);
    expected.run('github,replies,peers,sentry,deploys');
    assert.deepEqual(f.settings(), expected.settings());
    const before = fs.readFileSync(f.target, 'utf8');
    const repeat = f.installArgs('--profile', 'designer', '--only', 'ops,ops');
    assert.match(repeat, /No hook changes/);
    assert.equal(fs.readFileSync(f.target, 'utf8'), before);
    f.run('all');
    assert.equal(JSON.parse(fs.readFileSync(file)).preset, 'designer');
    assert.match(f.run('all'), /No hook changes/);
  });
}

test('switching profile keeps existing hooks, overrides and scope at the configured path', t => {
  const f = fixture(t, false);
  const file = f.env.REPLY_WAITER_PROFILE = path.join(f.home, 'custom.json');
  const original = { preset: 'engineer', overrides: { review: 'off' }, repos: ['org/repo'], reviewAuthors: ['sam'] };
  fs.writeFileSync(file, JSON.stringify(original));
  f.run('ops');
  const preview = f.installArgs('--profile', 'product', '--dry-run');
  assert.doesNotMatch(preview, /org\/repo|sam/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), original);
  f.installArgs('--profile', 'product');
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...original, preset: 'product' });
  assert.match(f.run('ops,meetings'), /No hook changes/);
});

test('invalid profiles and malformed files cannot change a selection', t => {
  const f = fixture(t, true);
  for (const name of ['unknown', 'constructor', '__proto__', '--only', '']) {
    assert.throws(() => parseInstallArgs(['--profile', name]), /engineer.*product.*designer.*infra/);
  }
  assert.throws(() => parseInstallArgs(['--profile']), /engineer.*product.*designer.*infra/);
  assert.throws(() => parseInstallArgs(['--profile', 'infra', '--profile', 'product']));
  const file = f.env.REPLY_WAITER_PROFILE = path.join(f.home, 'custom.json');
  for (const text of ['{', '[]', 'null']) {
    fs.writeFileSync(file, text);
    const result = spawnSync(process.execPath, [cli, 'install', '--codex', '--profile', 'infra'], { env: f.env, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    assert.equal(fs.existsSync(f.dir), false);
  }
  fs.writeFileSync(file, '{"preset":"designer"}');
  f.write('[]');
  const result = spawnSync(process.execPath, [cli, 'install', '--codex', '--profile', 'infra'], { env: f.env, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"preset":"designer"}');
});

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
        const scriptsForEvent = [scripts[index] ?? []].flat();
        const shared = codex && event !== 'UserPromptSubmit';
        const expected = shared && (scriptsForEvent.length || name === 'peers') ? ['codex-reply-waiter'] : scriptsForEvent;
        const selected = commands(f.settings(), event);
        assert.deepEqual(selected.map(command => path.basename(command.split('"')[1], '.mjs')), expected, event);
        for (const command of selected.filter(command => command.includes('reply-waiter.mjs'))) {
          assert.ok(command.endsWith(' --only ' + name), command);
        }
      }
    });
  }

  test(tool + ' treats errors and sentry as the same provider across installs', t => {
    const f = fixture(t, codex);
    f.run('errors');
    const [command] = commands(f.settings(), 'Stop');
    assert.match(command, codex ? / stop --only sentry$/ : /sentry-watcher\.mjs"$/);
    assert.match(f.run('sentry,errors'), /No hook changes/);
    assert.deepEqual(commands(f.settings(), 'Stop'), [command]);
  });

  test(tool + ' upgrades without a selection keep existing hooks and all reply services', t => {
    const f = fixture(t, codex);
    const full = install({ home: f.home, dir: path.join(f.dir, 'hooks'), codex, dryRun: true });
    f.write(full.settings);
    f.installArgs();
    assert.equal(fs.readFileSync(f.target, 'utf8'), full.settings);
    const shared = commands(f.settings(), 'Stop').find(command => command.includes('reply-waiter.mjs'));
    assert.doesNotMatch(shared, / --only /);
  });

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
    f.run('linear,peers,github');
    const after = f.settings();
    assert.deepEqual(after.env, original.env);
    assert.deepEqual(after.hooks.SessionStart, original.hooks.SessionStart);
    assert.equal(commands(after, 'UserPromptSubmit').length, 1);
    assert.equal(commands(after, 'Stop').length, codex ? 2 : 4);
    for (const event of ['Stop', 'PostToolUse']) {
      const shared = commands(after, event).filter(cmd => cmd.includes('reply-waiter.mjs'));
      assert.equal(shared.length, 1);
      assert.match(shared[0], /\bamadan\b/);
      assert.match(shared[0], /\blinear\b/);
      if (codex) assert.match(shared[0], /\bgithub\b/);
    }
    assert.equal(after.hooks.Stop.flatMap(group => group.hooks).find(hook => hook.command.includes('reply-waiter.mjs')).timeout, 125);
    const before = fs.readFileSync(f.target, 'utf8');
    f.run('github,linear,amadan,peers');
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
    f.run('github,gitlab,sentry,deploys,replies,peers,amadan');
    const existing = JSON.parse(full.settings);
    if (codex) {
      const matcher = f.settings().hooks.PostToolUse[0].matcher;
      assert.match('mcp__discord__send_message', new RegExp(matcher));
      existing.hooks.PostToolUse[0].matcher = matcher;
    }
    assert.deepEqual(f.settings(), existing);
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
  const preview = f.run('gitlab,sentry,peers', '--dry-run');
  const changes = JSON.parse(preview.slice(preview.indexOf('{')));
  assert.deepEqual(f.settings(), JSON.parse(full.settings));
  f.run('gitlab,sentry,peers');
  for (const event of ['PostToolUse', 'Stop']) {
    assert.equal(commands(f.settings(), event).length, 1);
    assert.deepEqual(commands(f.settings(), event), commands(changes, event));
  }
  assert.match(commands(f.settings(), 'Stop')[0], / stop github gitlab sentry$/);
  assert.match(commands(f.settings(), 'PostToolUse')[0], / post github gitlab sentry$/);
  assert.deepEqual(commands(changes, 'UserPromptSubmit'), []);
});

test('a custom hooks path containing the flag text is quoted, and repeated installs keep the symlink and permissions', t => {
  const f = fixture(t, false);
  const shared = path.join(f.home, 'shared.json');
  const folder = path.join(f.home, 'test --only files');
  fs.mkdirSync(f.dir);
  fs.writeFileSync(shared, '{"env":{"KEEP":"yes"}}', { mode: 0o640 });
  fs.symlinkSync(shared, f.target);
  f.run('linear', '--dir', folder);
  f.run('amadan', '--dir', folder);
  assert.equal(fs.lstatSync(f.target).isSymbolicLink(), true);
  assert.equal(fs.statSync(f.target).mode & 0o777, 0o640);
  assert.equal(f.settings().env.KEEP, 'yes');
  assert.equal(commands(f.settings(), 'Stop').length, 1);
  assert.match(commands(f.settings(), 'Stop')[0], / --only amadan,linear$/);
  assert.equal(f.fire('Stop')[0].status, 0);
});

test('saved errors and replies hooks still select Sentry and follow replies after an upgrade', () => {
  const errors = hookFeatures(['--only', 'errors']);
  assert.deepEqual(errors.names, ['sentry']);
  assert.equal(errors.follows('linear'), false);
  const saved = hookFeatures(['--only', 'replies']);
  assert.ok(Object.values(replies).flat().every(saved.follows));
  assert.equal(saved.peers, false);
});

test('each provider follows exactly its own thread services', () => {
  const services = Object.values(replies).flat();
  for (const name of Object.keys(sources)) {
    const { follows } = hookFeatures(['--only', name]);
    assert.deepEqual(services.filter(follows), replies[name] ?? [], name);
  }
  assert.deepEqual(services.filter(hookFeatures([]).follows), services);
  assert.deepEqual(services.filter(hookFeatures(['--only', 'linear,microsoft']).follows), ['linear', ...replies.microsoft]);
});

function traceCredentials(f) {
  const log = path.join(f.home, 'calls');
  const script = '#!/bin/sh\necho "$0 $*" >> "$HOME/calls"\nexit 1\n';
  for (const tool of ['security', 'glab', 'cloudflared', 'amadan']) {
    fs.writeFileSync(path.join(f.home, tool), script, { mode: 0o755 });
  }
  f.env.PATH = f.home + path.delimiter + f.env.PATH;
  return () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
}

for (const codex of [false, true]) {
  const tool = codex ? 'Codex' : 'Claude Code';
  test(tool + ' filters new posts and external waits before consulting credentials', t => {
    const f = fixture(t, codex);
    const calls = traceCredentials(f);
    f.run('google');
    const wait = targets => ({ tool_name: 'mcp__wake__watch', tool_response: { wait_id: 'w9', targets } });
    for (const input of [
      comment,
      { tool_name: 'Bash', tool_input: { command: 'amadan discuss reply org/app 4' }, tool_response: 'Replied to discussion 4.' },
      wait(['linear:ENG-42']), wait(['gmail:t1', 'linear:ENG-42']), wait([]),
    ]) {
      const [result] = f.fire('PostToolUse', input, { WAKE_URL: 'https://wake.invalid' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, '');
    }
    const pending = path.join(f.env.REPLY_WAITER_STATE_DIR, 'codex-pending-test.json');
    assert.equal(fs.existsSync(pending), false);
    assert.deepEqual(calls(), []);
    const [gmail] = f.fire('PostToolUse', { tool_name: 'mcp__gmail__send_email', tool_response: { threadId: 't1', id: 'i1' } });
    if (codex) {
      assert.equal(gmail.status, 0, gmail.stderr);
      assert.deepEqual(JSON.parse(fs.readFileSync(pending)).map(thread => thread.service), ['gmail']);
    } else {
      assert.equal(gmail.status, 2, gmail.stderr);
      assert.match(calls().join(' '), /reply-waiter-google/);
      f.run('linear');
      const [selected] = f.fire('PostToolUse', wait(['linear:ENG-42']), { WAKE_URL: 'https://wake.invalid' });
      assert.equal(selected.status, 2, selected.stderr);
      assert.match(calls().at(-1), /cloudflared/);
    }
  });

  test(tool + ' looks up credentials only for selected saved waits, including the queue worker', t => {
    const f = fixture(t, codex);
    const calls = traceCredentials(f);
    f.run('google,atlassian,microsoft');
    const state = f.env.REPLY_WAITER_STATE_DIR;
    fs.mkdirSync(state, { recursive: true });
    const waits = Object.values(replies).flat().map(service => ({ service, threadId: service, postedAt: new Date().toISOString() }));
    const pending = path.join(state, 'codex-pending-test.json');
    if (codex) {
      fs.writeFileSync(pending, JSON.stringify(waits));
    } else {
      for (const thread of waits) {
        const watch = { id: thread.service, session: 'test', thread, giveUpAt: Date.now() + 60000 };
        fs.writeFileSync(path.join(state, 'watch-' + watch.id + '.json'), JSON.stringify(watch));
      }
    }
    const expected = ['atlassian', 'google', 'microsoft'].flatMap(name => replies[name].map(() => name));
    const lookups = () => calls().map(call => /security find-generic-password -s reply-waiter-(\w+) -w$/.exec(call)?.[1] ?? call).sort();
    const [result] = f.fire('Stop');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(lookups(), expected);
    if (codex) {
      const file = path.join(f.dir, 'hooks', 'codex-reply-waiter.mjs');
      execFileSync(process.execPath, [file, 'watch', 'test', '--only', 'google'], { env: f.env, timeout: 2500 });
      assert.deepEqual(lookups(), [...expected, 'google', 'google', 'google'].sort());
      assert.deepEqual(JSON.parse(fs.readFileSync(pending)), waits);
    } else {
      for (const thread of waits) assert.ok(fs.existsSync(path.join(state, 'watch-' + thread.service + '.json')));
    }
  });

  test(tool + ' matches Discord, Microsoft and Drive comment tools with one shared hook', t => {
    const f = fixture(t, codex);
    f.run('discord');
    f.run('google,microsoft');
    const post = f.settings().hooks.PostToolUse;
    assert.equal(post.length, 1);
    for (const name of ['discord__send_message', 'teams__send', 'sharepoint__comment', 'outlook__send', 'drive__create_comment', 'sheets__add_comment']) {
      assert.match('mcp__' + name, new RegExp(post[0].matcher));
    }
    assert.match(post[0].hooks[0].command, / --only discord,google,microsoft$/);
  });
}

test('adding a Codex provider expands only the required tool matchers and preserves custom matchers', t => {
  const f = fixture(t, true);
  const full = install({ home: f.home, dir: path.join(f.dir, 'hooks'), codex: true, dryRun: true });
  f.write(full.settings);
  f.run('github,peers');
  assert.deepEqual(f.settings(), JSON.parse(full.settings));
  const preview = f.run('microsoft', '--dry-run');
  f.run('microsoft');
  const post = () => f.settings().hooks.PostToolUse[0];
  assert.deepEqual(post(), JSON.parse(preview.slice(preview.indexOf('{'))).hooks.PostToolUse[0]);
  assert.match('mcp__teams__send', new RegExp(post().matcher));
  assert.doesNotMatch('mcp__discord__send_message', new RegExp(post().matcher));
  f.run('discord');
  assert.match('mcp__discord__send_message', new RegExp(post().matcher));
  assert.match(f.run('discord,microsoft'), /No hook changes/);
  const custom = f.settings();
  custom.hooks.PostToolUse[0].matcher = 'exec_command';
  f.write(JSON.stringify(custom));
  f.run('google');
  assert.deepEqual(f.settings(), custom);
});
