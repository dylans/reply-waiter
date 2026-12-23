import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { asyncRewakeExitCode } from '../wake-engine/index.mjs';

test('a waiting session leaves a live peer lock alone and releases its own locks before waking', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'waiting-session-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const own = path.join(dir, 'gitlab-session-test_one.lock');
  const poll = path.join(dir, 'poll.lock');
  const run = (share, giveUpAt = 'Date.now() + 5000') => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { textAlert, waitForPending, wakeGate } from './wake-gate.mjs';
    const lock = ${JSON.stringify(poll)};
    const holder = () => (fs.existsSync(lock) ? Number(fs.readFileSync(lock, 'utf8')) : null);
    const take = () => { console.log('taken while polling: ' + (holder() === process.pid)); return ${share}; };
    const polling = await waitForPending('gitlab', 'test.one', { gate: wakeGate({ session: 'test.one', source: 'gitlab' }), lock, take, alert: async value => textAlert(value, ['feedback']), giveUpAt: ${giveUpAt} });
    console.log('polling: ' + polling + ' ' + (holder() === process.pid));
  `], {
    cwd: path.join(import.meta.dirname, '..'), encoding: 'utf8', timeout: 5000,
    env: { ...process.env, REPLY_WAITER_STATE_DIR: dir },
  });
  fs.writeFileSync(own, String(process.pid));
  const duplicate = run("'update'");
  assert.equal(duplicate.stdout, 'polling: false false\n', duplicate.stderr);
  assert.equal(fs.readFileSync(own, 'utf8'), String(process.pid));
  fs.unlinkSync(own);

  const free = run("'update'");
  assert.equal(free.status, asyncRewakeExitCode);
  assert.equal(free.stderr.trim(), 'update');
  assert.equal(free.stdout, 'taken while polling: true\n');
  assert.deepEqual([own, poll].map(fs.existsSync), [false, false]);

  assert.equal(run('null').stdout, 'taken while polling: true\npolling: true true\n');
  assert.equal(run('null', '0').stdout, 'polling: false false\n');
  assert.equal(fs.existsSync(own), false);
});
