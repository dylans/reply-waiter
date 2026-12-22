import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimLock, recordDigest, releaseLock, stateFiles, withFileLock } from '../index.mjs';

const folder = t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-lock-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const modeOf = file => fs.statSync(file).mode & 0o777;

test('a lock whose process id now belongs to a newer process can be claimed', t => {
  const lock = path.join(folder(t), 'watch.lock');
  fs.writeFileSync(lock, String(process.ppid));
  fs.utimesSync(lock, 0, 0);
  assert.equal(claimLock(lock), true);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
});

test('a lock held by the process that wrote it stays held, however old', t => {
  const lock = path.join(folder(t), 'watch.lock');
  fs.writeFileSync(lock, '1');
  const earlier = Date.now() / 1000 - 12;
  fs.utimesSync(lock, earlier, earlier);
  assert.equal(claimLock(lock), false);
  fs.writeFileSync(lock, String(process.ppid));
  assert.equal(claimLock(lock), false);
});

test('state files, locks and the digest are private to the user', t => {
  const dir = path.join(folder(t), 'state', 'nested');
  const files = stateFiles({ dir });
  files.writeJson('watch', 'a', { body: 'private' });
  files.writeSince('a', 5, 'seen');
  assert.equal(files.claimOnce('decider', 'a'), true);
  assert.equal(files.claimLock('wait', 'a'), true);
  recordDigest(path.join(dir, 'digest.jsonl'), [{ kind: 'reply', key: 'k' }], new Date().toISOString());
  for (const name of fs.readdirSync(dir)) assert.equal(modeOf(path.join(dir, name)), 0o600, name);
  assert.equal(fs.readdirSync(dir).length, 5);
  assert.equal(modeOf(dir), 0o700);
  assert.equal(modeOf(path.dirname(dir)), 0o700);
  fs.chmodSync(files.fileFor('watch', 'a'), 0o644);
  files.writeJson('watch', 'a', {});
  assert.equal(modeOf(files.fileFor('watch', 'a')), 0o600);
  const fresh = path.join(dir, 'another', 'list.json');
  withFileLock(fresh, () => assert.equal(modeOf(path.dirname(fresh)), 0o700));
  releaseLock(files.fileFor('wait', 'a'));
});
