import '../scripts/isolate-credentials.mjs';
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

const packed = cwd => JSON.parse(execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))[0];

test("@dylans/reply-waiter's npm tarball carries the engine files, and @dylans/agent-wake-engine's tarball is self-contained", () => {
  const replyWaiter = packed(repoDir);
  assert.equal(replyWaiter.name, '@dylans/reply-waiter');
  const files = replyWaiter.files.map(file => file.path);
  const packageSources = fs.readdirSync(repoDir).filter(name => name.endsWith('.mjs'));
  for (const file of [...packageSources, 'settings.example.json']) {
    assert.ok(files.includes(file), file);
  }
  const engineSources = fs.readdirSync(path.join(repoDir, 'wake-engine')).filter(name => name.endsWith('.mjs'));
  for (const name of engineSources) {
    assert.ok(files.includes(`wake-engine/${name}`), `wake-engine/${name}`);
  }
  assert.ok(!files.some(file => file.startsWith('test/') || file.startsWith('wake-engine/test/')));
  const engine = packed(path.join(repoDir, 'wake-engine'));
  assert.equal(engine.name, '@dylans/agent-wake-engine');
  const engineFiles = engine.files.map(file => file.path);
  assert.ok(engineSources.every(name => engineFiles.includes(name)) && engineFiles.includes('README.md') && engineFiles.includes('LICENSE'));
  assert.ok(!engineFiles.some(file => file.startsWith('test/')));
});

test('the packed package exposes the review thread and wake engine APIs', t => {
  const cwd = tempDir('reply-waiter-api-');
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const pkg = path.join(cwd, 'node_modules', '@dylans', 'reply-waiter');
  fs.mkdirSync(pkg, { recursive: true });
  const [pack] = JSON.parse(execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', cwd], {
    cwd: repoDir, encoding: 'utf8',
  }));
  execFileSync('tar', ['-xzf', path.join(cwd, pack.filename), '-C', pkg, '--strip-components=1']);
  fs.writeFileSync(path.join(cwd, 'consumer.mjs'), `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { reviewThreadChanges } from '@dylans/reply-waiter/github-watcher.mjs';
    import { isMainModule, writeJsonFile } from '@dylans/reply-waiter/wake-engine/index.mjs';

    assert.equal(isMainModule(import.meta.url), true);
    const result = reviewThreadChanges([
      { id: 'new', isResolved: true },
      { id: 'open', isResolved: false },
      { id: 'closed', isResolved: true, path: 'src/index.mjs' },
      { id: 'unchanged', isResolved: false },
    ], { open: true, closed: false, unchanged: false, removed: true });
    assert.deepEqual(result, {
      changes: [
        'a review thread on the pull request was unresolved',
        'a review thread on src/index.mjs was resolved',
      ],
      next: { new: true, open: false, closed: true, unchanged: false },
    });
    writeJsonFile('threads.json', result.next);
    assert.deepEqual(JSON.parse(readFileSync('threads.json', 'utf8')), result.next);
  `);
  execFileSync(process.execPath, ['consumer.mjs'], { cwd });
});

test('the npm bin is still called reply-waiter', () => {
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repoDir, 'package.json'), 'utf8')).bin, { 'reply-waiter': 'cli.mjs' });
});

test('every hook file reaches the engine by the relative path ./wake-engine/index.mjs', () => {
  for (const file of [...hookFiles, 'codex-reply-waiter.mjs', 'codex-watchers.mjs']) {
    const source = fs.readFileSync(path.join(repoDir, file), 'utf8');
    for (const [, specifier] of source.matchAll(/from\s+'([^']+)'/g)) {
      assert.ok(specifier.startsWith('node:') || /^\.\/[\w-]+\.mjs$/.test(specifier) || specifier === './wake-engine/index.mjs', `${file} imports ${specifier}`);
    }
  }
});

test('the installed thread matcher accepts supported comment tools and shell calls', () => {
  const { hooks } = JSON.parse(settingsSnippet(defaultHooksDir()));
  const thread = hooks.PostToolUse.find(entry => entry.hooks.some(hook => hook.command.endsWith('/reply-waiter.mjs"')));
  const matcher = new RegExp(thread.matcher);
  for (const tool of ['mcp__linear__save_comment', 'mcp__teams__send', 'mcp__sharepoint__comment', 'mcp__outlook__send', 'Bash']) {
    assert.match(tool, matcher);
  }
  assert.doesNotMatch('mcp__unrelated__read', matcher);
});

test('review explain runs through the CLI without changing the watcher state', async () => {
  const dir = tempDir('review-preview-');
  const file = path.join(dir, 'github.json');
  fs.writeFileSync(file, JSON.stringify({ repos: ['example/app'], reviewRules: [{ name: 'docs', when: { labels: ['docs'] }, action: 'ignore' }] }));
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(gh, `#!${process.execPath}
const route = process.argv.at(-1);
const data = route === 'user' ? {login: 'reader'} : route.endsWith('pulls/9') ? {
  number: 9, head: {sha: 'abc'}, user: { login: 'author' }, labels: [{ name: 'docs' }], state: 'open'
} : [];
console.log(JSON.stringify([data]));
`, { mode: 0o755 });
  const env = { HOME: dir, PATH: dir, REPLY_WAITER_GITHUB_CONFIG: file, REPLY_WAITER_STATE_DIR: dir };
  const result = await runCli(['review', 'explain', 'https://github.com/example/app/pull/9'], { env });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /example\/app#9@abc ignore .*rule docs matched/);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['gh', 'github.json']);
});

test('Codex installation previews, creates a fresh profile and preserves existing settings on repeat', async t => {
  const home = tempDir('codex-install-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home };
  const root = path.join(home, '.codex');
  const config = path.join(root, 'hooks.json');
  const preview = await runCli(['install', '--codex', '--dry-run'], { env });
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /Would create/);
  assert.equal(fs.existsSync(root), false);
  const installed = await runCli(['install', '--codex'], { env });
  assert.equal(installed.code, 0, installed.stderr);
  assert.match(installed.stdout, /Created .*hooks\.json/);
  assert.match(installed.stdout, /\/hooks to review and trust/);
  const expected = JSON.parse(fs.readFileSync(path.join(repoDir, 'codex-hooks.example.json'), 'utf8'));
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), expected);
  assert.equal(fs.existsSync(path.join(home, '.claude')), false);
  assert.ok(fs.existsSync(path.join(root, 'hooks', 'codex-reply-waiter.mjs')));
  const custom = '{"hooks":{"Stop":[]},"other":true}\n';
  fs.writeFileSync(config, custom);
  const repeated = await runCli(['install', '--codex'], { env });
  assert.equal(repeated.code, 0, repeated.stderr);
  assert.match(repeated.stdout, /unchanged.*Merge/);
  assert.ok(repeated.stdout.includes('codex-reply-waiter.mjs'));
  assert.equal(fs.readFileSync(config, 'utf8'), custom);
});

test('Codex respects CODEX_HOME and quotes custom hook paths independently of flag order', async t => {
  const home = tempDir('codex-profile-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, 'alternate profile');
  const env = { HOME: home, CODEX_HOME: root };
  const preview = await runCli(['install', '--codex', '--dry-run'], { env });
  assert.ok(preview.stdout.includes(path.join(root, 'hooks', 'codex-reply-waiter.mjs')));
  const dir = path.join(home, 'hooks "$&" `example`');
  const installed = await runCli(['install', '--dir', dir, '--codex'], { env });
  assert.equal(installed.code, 0, installed.stderr);
  const { hooks } = JSON.parse(fs.readFileSync(path.join(root, 'hooks.json'), 'utf8'));
  for (const [event, file] of [['Stop', 'codex-reply-waiter.mjs'], ['UserPromptSubmit', 'peer-messages.mjs']]) {
    const command = hooks[event][0].hooks[0].command;
    const firstArg = command.replace(/^node /, 'printf "%s\\n" ');
    const actual = execFileSync('/bin/sh', ['-c', firstArg], { encoding: 'utf8' }).split('\n')[0];
    assert.equal(actual, path.join(dir, file));
    assert.ok(fs.existsSync(actual));
  }
  assert.equal(fs.existsSync(path.join(home, '.codex')), false);
  assert.throws(() => parseInstallArgs(['--dir', '--codex']), /usage/);
});

test('installed Codex hooks use queue on fresh install and upgrade, preserve explicit modes and allow reverting', async t => {
  const home = tempDir('codex-mode-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, REPLY_WAITER_STATE_DIR: home };
  const root = path.join(home, '.codex');
  const upgrade = async (settings, ...args) => {
    const result = await runCli(['install', '--codex', ...args], { env: { ...env, ...settings } });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  const delivery = settings => {
    execFileSync(process.execPath, [path.join(root, 'hooks', 'codex-reply-waiter.mjs'), 'post'], {
      env: { ...env, ...settings },
      input: JSON.stringify({ session_id: 'fresh', cwd: home }),
    });
    return JSON.parse(fs.readFileSync(path.join(home, 'peer-sessions.json'), 'utf8')).fresh.mode;
  };
  const stop = { REPLY_WAITER_CODEX_MODE: 'stop' };
  const queue = { REPLY_WAITER_CODEX_MODE: 'queue' };
  assert.match(await upgrade({}), /queue.*REPLY_WAITER_CODEX_MODE=stop/);
  assert.equal(delivery({}), 'queue');
  const config = path.join(root, 'hooks.json');
  const original = fs.readFileSync(config, 'utf8');
  assert.match(await upgrade(stop), /Kept .*MODE=stop/);
  assert.equal(delivery(stop), 'block');
  assert.match(await upgrade(queue), /Kept .*MODE=queue/);
  assert.equal(delivery(queue), 'queue');
  assert.match(await upgrade({}), /queue.*REPLY_WAITER_CODEX_MODE=stop/);
  assert.equal(delivery({}), 'queue');
  assert.equal(delivery(stop), 'block');
  assert.equal(fs.readFileSync(config, 'utf8'), original);
  assert.match(await upgrade({}, '--only', 'peers', '--dry-run'), /queue.*REPLY_WAITER_CODEX_MODE=stop/);
});
