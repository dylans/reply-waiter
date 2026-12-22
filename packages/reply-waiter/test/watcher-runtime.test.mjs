import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { asyncRewakeExitCode } from '../wake-engine/index.mjs';

test('a waiting session leaves a live peer lock alone and releases its own lock before waking', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = path.join(dir, 'gitlab-session-test_one.lock');
  const run = () => spawnSync(process.execPath, ['--input-type=module', '-e', [
    "import { waitForPending } from './watcher-runtime.mjs';",
    "const box = { take: (kind, session) => ({ events: [kind, session] }) };",
    "await waitForPending('gitlab', 'test.one', box, share => share.events.join(' '));",
  ].join('\n')], {
    cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 5000,
    env: { ...process.env, REPLY_WAITER_STATE_DIR: dir },
  });
  fs.writeFileSync(lock, String(process.pid));
  const held = run();
  assert.equal(held.status, 0, held.stderr);
  assert.equal(held.stderr, '');
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
  fs.unlinkSync(lock);
  const free = run();
  assert.equal(free.status, asyncRewakeExitCode);
  assert.equal(free.stderr.trim(), 'pending test.one');
  assert.equal(fs.existsSync(lock), false);
});
