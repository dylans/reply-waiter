import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHooksDir, hookFiles, install, parseInstallArgs, settingsSnippet } from '../cli.mjs';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliPath = path.join(repoDir, 'cli.mjs');

const tempDir = prefix => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));

const runCli = (args, { cwd = repoDir, env = {}, script = cliPath } = {}) =>
  new Promise(resolve => {
    execFile(process.execPath, [script, ...args], { cwd, env: { PATH: path.dirname(process.execPath), ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
  });

test('install arguments default to ~/.claude/hooks and take --dir and --dry-run', () => {
  assert.deepEqual(parseInstallArgs([], '/home/me'), { dir: path.join('/home/me', '.claude', 'hooks'), dryRun: false });
  assert.deepEqual(parseInstallArgs(['--dir', '/tmp/hooks', '--dry-run'], '/home/me'), { dir: '/tmp/hooks', dryRun: true });
  assert.throws(() => parseInstallArgs(['--force']), /usage: reply-waiter install/);
  assert.throws(() => parseInstallArgs(['--dir']), /usage/);
});

test('install copies the hooks and the engine folder, and the copy runs on its own', async () => {
  const dir = path.join(tempDir('reply-waiter-install-'), 'hooks');
  const result = install({ dir, home: '/nowhere' });
  for (const file of [...hookFiles, 'wake-engine/index.mjs', 'wake-engine/lock.mjs', 'wake-engine/state.mjs']) {
    assert.ok(fs.existsSync(path.join(dir, file)), file);
  }
  assert.equal(fs.existsSync(path.join(dir, 'wake-engine', 'test')), false);
  assert.ok(result.files.includes(path.join('wake-engine', 'mailbox.mjs')));
  const state = tempDir('reply-waiter-state-');
  const digest = await runCli(['digest'], { script: path.join(dir, 'github-watcher.mjs'), env: { REPLY_WAITER_STATE_DIR: state, HOME: state } });
  assert.equal(digest.code, 0, digest.stderr);
  assert.match(digest.stdout, /Nothing was switched off/);
});

test('a dry run copies nothing and still prints the settings to merge', async () => {
  const dir = path.join(tempDir('reply-waiter-install-'), 'hooks');
  const { code, stdout } = await runCli(['install', '--dir', dir, '--dry-run']);
  assert.equal(code, 0);
  assert.equal(fs.existsSync(dir), false);
  assert.match(stdout, /^Would copy to /);
  assert.match(stdout, /never edits your settings/);
  assert.match(stdout, new RegExp(`node \\\\"${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/reply-waiter\\.mjs\\\\"`));
});

test('the settings snippet is valid JSON whose commands quote the hooks folder for the shell, and keeps $HOME for the default folder', () => {
  const home = '/home/me';
  const custom = JSON.parse(settingsSnippet('/opt/agent "hooks" $x', { home }));
  const commands = custom.hooks.Stop[0].hooks.map(hook => hook.command);
  assert.ok(commands.includes('node "/opt/agent \\"hooks\\" \\$x/github-watcher.mjs"'), commands.join('\n'));
  assert.doesNotMatch(JSON.stringify(custom), /\$HOME/);
  const watcher = commands.find(command => command.includes('github-watcher'));
  const shell = execFileSync('/bin/sh', ['-c', watcher.replace(/^node /, 'printf %s ')], { encoding: 'utf8' });
  assert.equal(shell, '/opt/agent "hooks" $x/github-watcher.mjs');
  assert.match(settingsSnippet(defaultHooksDir(home), { home }), /\$HOME\/\.claude\/hooks\/reply-waiter\.mjs/);
});

test('the CLI refuses an unknown command, and works when started through a symlink as npm bin does', async () => {
  const unknown = await runCli(['uninstall']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /usage: reply-waiter install/);
  const bin = path.join(tempDir('reply-waiter-bin-'), 'reply-waiter');
  fs.symlinkSync(cliPath, bin);
  const dir = path.join(tempDir('reply-waiter-install-'), 'hooks');
  const linked = await runCli(['install', '--dir', dir, '--dry-run'], { script: bin });
  assert.equal(linked.code, 0, linked.stderr);
  assert.match(linked.stdout, /Would copy to /);
});

test("reply-waiter's npm tarball carries the engine files, and the engine's tarball is self-contained", () => {
  const packed = cwd => JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))[0].files.map(file => file.path);
  const replyWaiter = packed(repoDir);
  for (const file of ['cli.mjs', 'reply-waiter.mjs', 'github-watcher.mjs', 'settings.example.json', 'wake-engine/index.mjs', 'wake-engine/lock.mjs', 'wake-engine/mailbox.mjs']) {
    assert.ok(replyWaiter.includes(file), file);
  }
  assert.ok(!replyWaiter.some(file => file.startsWith('test/') || file.startsWith('wake-engine/test/') || file.startsWith('scripts/') || file.startsWith('docs/')));
  const engine = packed(path.join(repoDir, 'wake-engine'));
  assert.ok(engine.includes('index.mjs') && engine.includes('README.md') && engine.includes('LICENSE'));
  assert.ok(!engine.some(file => file.startsWith('test/')));
});

test('every hook file reaches the engine by the relative path ./wake-engine/index.mjs', () => {
  for (const file of [...hookFiles, 'codex-reply-waiter.mjs', 'cli.mjs']) {
    const source = fs.readFileSync(path.join(repoDir, file), 'utf8');
    for (const [, specifier] of source.matchAll(/from\s+'([^']+)'/g)) {
      assert.ok(specifier.startsWith('node:') || /^\.\/[\w-]+\.mjs$/.test(specifier) || specifier === './wake-engine/index.mjs', `${file} imports ${specifier}`);
    }
  }
});
