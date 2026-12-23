import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const copyHooks = () => {
  const target = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'reply-waiter-copy-'));
  for (const name of fs.readdirSync(repoDir).filter(file => file.endsWith('.mjs'))) {
    fs.copyFileSync(path.join(repoDir, name), path.join(target, name));
  }
  fs.mkdirSync(path.join(target, 'wake-engine'));
  for (const name of fs.readdirSync(path.join(repoDir, 'wake-engine')).filter(file => file.endsWith('.mjs'))) {
    fs.copyFileSync(path.join(repoDir, 'wake-engine', name), path.join(target, 'wake-engine', name));
  }
  return target;
};

const run = (script, args, stdin, env) =>
  new Promise(resolve => {
    const child = execFile(process.execPath, [script, ...args], { env: { PATH: path.dirname(process.execPath), HOME: os.tmpdir(), ...env } }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }),
    );
    child.stdin.end(stdin);
  });

test('the hooks run from a plain copy of their files and the engine folder, with no node_modules', async () => {
  const folder = copyHooks();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-state-'));
  const env = {
    REPLY_WAITER_STATE_DIR: state,
    REPLY_WAITER_GITHUB_CONFIG: path.join(state, 'missing.json'),
    REPLY_WAITER_SLACK_CONFIG: path.join(state, 'missing.json'),
    REPLY_WAITER_GRANOLA_CONFIG: path.join(state, 'missing.json'),
    REPLY_WAITER_PROFILE: path.join(state, 'profile.json'),
  };
  assert.equal(fs.existsSync(path.join(folder, 'node_modules')), false);
  const digest = await run(path.join(folder, 'github-watcher.mjs'), ['digest'], '', env);
  assert.equal(digest.code, 0, digest.stderr);
  assert.match(digest.stdout, /Nothing was switched off/);
  const replyWaiter = await run(path.join(folder, 'reply-waiter.mjs'), [], JSON.stringify({ session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }), env);
  assert.equal(replyWaiter.code, 0, replyWaiter.stderr);
  const slack = await run(path.join(folder, 'slack-watcher.mjs'), [], '{}', env);
  assert.equal(slack.code, 0, slack.stderr);
  const granola = await run(path.join(folder, 'granola-watcher.mjs'), [], '{}', env);
  assert.equal(granola.code, 0, granola.stderr);
  const codex = await run(path.join(folder, 'codex-reply-waiter.mjs'), ['stop'], JSON.stringify({ session_id: 's1' }), env);
  assert.equal(codex.code, 0, codex.stderr);
});
