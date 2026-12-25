import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hookFiles, parseInstallArgs } from '../cli.mjs';
import { installGroups } from '../presets.mjs';

const cli = path.resolve(import.meta.dirname, '../cli.mjs');

function fixture(t, extra = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-install-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  const folder = path.join(home, '.config/opencode/plugins/reply-waiter');
  const list = path.join(folder, 'providers.json');
  fs.mkdirSync(bin);
  const command = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  command('opencode', 'echo 2.6.7');
  command('security', 'exit 44');
  command('gh', 'exit 1');
  command('glab', 'exit 1');
  const env = { HOME: home, PATH: bin, REPLY_WAITER_STATE_DIR: path.join(home, 'state'), ...extra };
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, cwd: home, encoding: 'utf8', timeout: 30000 });
  const install = (...args) => {
    const { status, stdout, stderr } = run('install', '--opencode', ...args);
    assert.equal(status, 0, stderr);
    return stdout;
  };
  const only = () => (fs.existsSync(list) ? JSON.parse(fs.readFileSync(list, 'utf8')).only : null);
  const doctor = () => {
    const { status, stdout, stderr } = run('doctor', '--json');
    assert.equal(stderr, '');
    const report = JSON.parse(stdout);
    const agent = report.agents.find(item => item.agent === 'opencode');
    return { status, report, agent, problems: agent.problems.map(({ level, text }) => `${level}: ${text}`) };
  };
  return { home, bin, folder, list, env, command, run, install, only, doctor };
}

test('a fresh install puts the plugin where opencode looks and edits no settings', t => {
  const f = fixture(t);
  assert.match(f.install('--dry-run'), /Would copy to .*\/\.config\/opencode\/plugins\/reply-waiter:/);
  assert.equal(fs.existsSync(path.join(f.home, '.config')), false);
  const report = f.install();
  assert.match(report, /Every provider is on\.\nThe plugin needs opencode version 2 \(@opencode\/cli\)\.\nRun `opencode service restart` to load it\./);
  const copied = fs.readdirSync(f.folder);
  for (const name of [...hookFiles, 'codex-reply-waiter.mjs', 'codex-watchers.mjs', 'opencode-plugin.mjs', 'index.js']) assert.ok(copied.includes(name), name);
  assert.deepEqual(fs.readdirSync(f.home).sort(), ['.config', 'bin', 'state']);
  assert.deepEqual(fs.readdirSync(path.join(f.home, '.config/opencode'), { recursive: true }).filter(name => /(^|\/)(opencode\.jsonc?|providers\.json)$/.test(name)), []);
});

test('opencode\'s own config folder settings decide where the plugin goes', t => {
  const f = fixture(t);
  for (const [env, config] of [
    [{ XDG_CONFIG_HOME: path.join(f.home, 'xdg') }, 'xdg/opencode'],
    [{ XDG_CONFIG_HOME: path.join(f.home, 'xdg'), OPENCODE_CONFIG_DIR: path.join(f.home, 'own config') }, 'own config'],
  ]) {
    Object.assign(f.env, env);
    assert.doesNotMatch(f.install(), /opencode\.json/);
    assert.ok(fs.existsSync(path.join(f.home, config, 'plugins/reply-waiter/index.js')), config);
    assert.equal(f.doctor().agent.installed, true);
  }
});

test('another folder is named for opencode.json, since opencode does not look there', t => {
  const f = fixture(t);
  const report = f.install('--dir', 'my "hooks"');
  const dir = path.join(f.home, 'my "hooks"');
  assert.ok(fs.existsSync(path.join(dir, 'index.js')));
  assert.ok(report.includes(`Add ${JSON.stringify(dir)} to "plugins" in opencode.json`), report);
  assert.equal(fs.existsSync(f.folder), false);
});

test('chosen providers add up, and a full install keeps covering everything', t => {
  const f = fixture(t);
  assert.match(f.install('--only', 'linear', '--dry-run'), /Would update .*providers\.json/);
  assert.equal(fs.existsSync(f.folder), false);
  f.install('--only', 'linear');
  assert.deepEqual(f.only(), ['linear']);
  f.install('--only', 'reviews');
  assert.deepEqual(f.only(), ['github', 'gitlab', 'linear']);
  assert.match(f.install('--only', 'github'), /No provider changes for/);
  assert.match(f.install(), /Kept the providers in .*providers\.json: github, gitlab, linear\./);
  assert.deepEqual(f.only(), ['github', 'gitlab', 'linear']);
  f.install('--only', 'all');
  assert.deepEqual(f.only(), installGroups.all);
  const full = fixture(t);
  full.install();
  assert.match(full.install('--only', 'linear'), /No provider changes for/);
  assert.equal(full.only(), null);
});

test('a role preset is saved with its providers', t => {
  const f = fixture(t);
  assert.match(f.install('--profile', 'infra'), /Set preset "infra" in .*profile\.json/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.home, '.config/reply-waiter/profile.json'), 'utf8')).preset, 'infra');
  assert.ok(f.only().includes('sentry'));
});

test('a hand-edited list that is not a list is left alone', t => {
  const f = fixture(t);
  f.install('--only', 'linear');
  fs.writeFileSync(f.list, '{"only":"linear"}');
  for (const args of [[], ['--only', 'github']]) {
    const { status, stderr } = f.run('install', '--opencode', ...args);
    assert.deepEqual([status, stderr], [1, 'Expected a list of provider names in "only".\n']);
    assert.equal(fs.readFileSync(f.list, 'utf8'), '{"only":"linear"}');
  }
  fs.writeFileSync(f.list, '{}');
  f.install('--only', 'github');
  assert.equal(f.only(), undefined);
});

test('one install covers one agent', () => {
  assert.throws(() => parseInstallArgs(['--codex', '--opencode']), /Run install once for each/);
  const { dir, opencode, codex } = parseInstallArgs(['--opencode'], '/home/me');
  assert.deepEqual([path.basename(dir), opencode, codex], ['reply-waiter', true, undefined]);
});

test('doctor passes a matching install and lists what is not set up', t => {
  const f = fixture(t);
  f.install();
  const { status, agent, report } = f.doctor();
  assert.deepEqual([status, report.broken, agent.installed, agent.problems], [0, 0, true, []]);
  assert.deepEqual(agent.hooks.map(({ dir, state }) => [dir, state]), [[f.folder, 'match']]);
  assert.deepEqual(agent.providers.filter(({ status }) => status === 'broken'), []);
  assert.match(f.run('doctor').stdout, /\nopencode\n {2}hook files in ~\/\.config\/opencode\/plugins\/reply-waiter: match this version/);
  assert.match(fixture(t).run('doctor').stdout, /\nopencode: not installed\n/);
});

test('doctor checks the providers that were chosen and no others', t => {
  const f = fixture(t);
  f.install('--only', 'linear');
  const { status, agent } = f.doctor();
  assert.equal(status, 1);
  assert.deepEqual(agent.providers.map(({ provider, status }) => [provider, status]), [['linear', 'broken']]);
  f.env.LINEAR_API_KEY = 'fixture';
  assert.deepEqual(f.doctor().agent.providers.map(({ provider, status }) => [provider, status]), [['linear', 'unchecked']]);
});

test('doctor names an opencode that cannot deliver', t => {
  const f = fixture(t);
  f.install();
  f.command('opencode', 'echo opencode v1.18.4');
  assert.deepEqual(f.doctor().problems, ['broken: opencode 1.18.4 is installed, but the plugin needs version 2']);
  f.command('opencode', 'echo unreadable');
  assert.deepEqual(f.doctor().problems, []);
  fs.rmSync(path.join(f.bin, 'opencode'));
  assert.deepEqual(f.doctor().problems, ["broken: `opencode --version` doesn't run, so nothing can wake a session"]);
  f.command('oc2', 'echo 2.6.7');
  f.env.REPLY_WAITER_OPENCODE_BIN = path.join(f.bin, 'oc2');
  assert.deepEqual(f.doctor().problems, []);
});

test('doctor names a damaged plugin folder', t => {
  const f = fixture(t);
  f.install();
  fs.appendFileSync(path.join(f.folder, 'opencode-plugin.mjs'), '\n');
  assert.match(f.doctor().problems.join('\n'), /^warning: 1 hook files in .* differ from this version$/);
  fs.rmSync(path.join(f.folder, 'index.js'));
  assert.match(f.doctor().problems.join('\n'), /broken: index\.js is missing, so opencode loads nothing/);
  f.install();
  fs.rmSync(path.join(f.folder, 'agents.mjs'));
  assert.match(f.doctor().problems.join('\n'), /broken: hooks in .* need missing files: agents\.mjs/);
  f.install();
  for (const [text, problem] of [
    ['{"only":', /providers\.json is not valid JSON/],
    ['{"only":"linear"}', /providers\.json needs a list of provider names in "only"/],
    ['{"only":["linear","gitub"]}', /providers\.json names unknown providers: gitub/],
    ['{"only":[]}', /the hook files are installed, but .*providers\.json doesn't run them/],
  ]) {
    fs.writeFileSync(f.list, text);
    assert.match(f.doctor().problems.join('\n'), problem, text);
  }
  fs.writeFileSync(f.list, '{"only":["reviews"]}');
  assert.deepEqual(f.doctor().problems, []);
});

test('an installed Claude Code copy checks an opencode install of the same version without false differences', t => {
  const f = fixture(t);
  f.install();
  assert.equal(f.run('install').status, 0);
  const { stdout } = spawnSync(process.execPath, [path.join(f.home, '.claude/hooks/cli.mjs'), 'doctor', '--json'], { env: f.env, encoding: 'utf8' });
  assert.equal(JSON.parse(stdout).agents.find(({ agent }) => agent === 'opencode').hooks[0].state, 'match');
});
