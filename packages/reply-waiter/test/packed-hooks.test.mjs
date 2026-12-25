import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

test('the packed CLI and documented manual installs run outside the workspace', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'packed-hooks-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: process.env.PATH, npm_config_cache: path.join(home, 'cache') };
  const [archive] = JSON.parse(execFileSync('npm', [
    'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', home,
  ], { cwd: path.resolve(import.meta.dirname, '..'), env, encoding: 'utf8' }));
  execFileSync('tar', ['-xf', archive.filename], { cwd: home });
  const source = path.join(home, 'package');
  const readme = fs.readFileSync(path.join(source, 'README.md'), 'utf8');
  const run = (script, args = [], input = {}, extraEnv = {}) => execFileSync(process.execPath, [script, ...args], {
    cwd: home, env: { ...env, ...extraEnv }, input: JSON.stringify(input), encoding: 'utf8', timeout: 10000, stdio: 'pipe',
  });
  const installed = path.join(home, 'installed hooks');
  fs.mkdirSync(installed);
  fs.writeFileSync(path.join(installed, 'cli.mjs'), "process.stderr.write('old CLI'); process.exitCode = 1;");
  run(path.join(source, 'cli.mjs'), ['install', '--dir', installed]);
  const profile = path.join(home, 'codex profile');
  run(path.join(source, 'cli.mjs'), ['install', '--codex'], {}, { CODEX_HOME: profile });
  run(path.join(source, 'cli.mjs'), ['install', '--opencode']);
  const manual = tool => {
    const dir = path.join(home, '.' + tool, 'hooks');
    fs.mkdirSync(dir, { recursive: true });
    assert.ok(readme.includes(`cp *.mjs ~/.${tool}/hooks/\ncp -R wake-engine ~/.${tool}/hooks/`));
    for (const name of fs.readdirSync(source).filter(name => name.endsWith('.mjs'))) {
      fs.copyFileSync(path.join(source, name), path.join(dir, name));
    }
    fs.cpSync(path.join(source, 'wake-engine'), path.join(dir, 'wake-engine'), { recursive: true });
    return dir;
  };
  const claude = manual('claude');
  const codex = manual('codex');
  fs.renameSync(source, path.join(home, 'unpacked'));
  for (const [tool, dir] of [['Claude', installed], ['Codex', path.join(profile, 'hooks')]]) {
    await t.test(tool + ' installs the CLI with routing, follow and command usage', () => {
      const cli = path.join(dir, 'cli.mjs');
      assert.match(run(cli, ['routing']), /^github\/review\s+/m);
      assert.match(run(cli, ['quiet-report', '--since', '1h']), /sent: 0/);
      const follow = session => run(cli, ['follow', 'https://github.com/example/app/pull/42', '--session', session]);
      assert.match(follow('next'), /example\/app#42: .* -> next/);
      assert.equal(follow('owner'), 'example/app#42: next -> owner\n');
      assert.throws(() => run(cli), { status: 1, stderr: /usage: reply-waiter routing\nusage: reply-waiter follow / });
    });
  }
  await t.test('installed watchers and Claude hook', () => {
    assert.match(run(path.join(installed, 'github-watcher.mjs'), ['digest']), /Nothing was switched off/);
    assert.equal(run(path.join(installed, 'gitlab-watcher.mjs')), '');
    assert.equal(run(path.join(installed, 'reply-waiter.mjs'), [], { hook_event_name: 'PostToolUse', session_id: 'installed' }), '');
  });
  await t.test('installed Codex hook commands work with a custom profile', () => {
    const { hooks } = JSON.parse(fs.readFileSync(path.join(profile, 'hooks.json'), 'utf8'));
    for (const event of ['PostToolUse', 'Stop', 'UserPromptSubmit']) {
      const { command } = hooks[event][0].hooks[0];
      assert.equal(execFileSync('/bin/sh', ['-c', command], {
        cwd: home, env: { ...env, CODEX_HOME: profile }, timeout: 10000, encoding: 'utf8',
        input: JSON.stringify({ hook_event_name: event, session_id: 'packed', prompt: 'test' }),
      }), '');
    }
  });
  await t.test('installed opencode plugin loads from its folder', async () => {
    const { default: plugin } = await import(pathToFileURL(path.join(home, '.config/opencode/plugins/reply-waiter/index.js')).href);
    assert.deepEqual([plugin.id, typeof plugin.setup], ['reply-waiter', 'function']);
  });
  await t.test('manual Claude hook', () => {
    assert.equal(run(path.join(claude, 'reply-waiter.mjs'), [], { hook_event_name: 'PostToolUse', session_id: 'claude' }), '');
  });
  await t.test('manual Codex post and stop hooks', () => {
    const entry = path.join(codex, 'codex-reply-waiter.mjs');
    assert.equal(run(entry, ['post'], { session_id: 'codex' }), '');
    assert.equal(run(entry, ['stop'], { session_id: 'codex' }), '');
  });
});
