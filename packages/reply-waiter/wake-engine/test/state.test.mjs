import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimDecision, stateFiles } from '../index.mjs';

const freshDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wake-engine-'));

test('the default pattern names a file by kind and a file-safe id', () => {
  const files = stateFiles({ dir: '/state' });
  assert.equal(files.fileFor('pending', 'a/b c'), path.join('/state', 'pending-a_b_c.json'));
});

test('a caller keeps its existing file names with its own directory and pattern', () => {
  const dir = freshDir();
  const kit = stateFiles({ dir, pattern: 'kit-assignments-{kind}-{id}' });
  assert.equal(kit.fileFor('since', 'session:1'), path.join(dir, 'kit-assignments-since-session_1'));
  const lowered = stateFiles({ dir, pattern: 'github-{kind}-{id}.json', idName: id => String(id).toLowerCase().replace(/[^a-z0-9]+/g, '-') });
  assert.equal(lowered.fileFor('pending', 'Session B'), path.join(dir, 'github-pending-session-b.json'));
  const custom = stateFiles({ dir, pattern: (kind, id) => `${id}.${kind}` });
  assert.equal(custom.fileFor('lock', 'w1'), path.join(dir, 'w1.lock'));
});

test('since reads a number of milliseconds written as text, with a fallback', () => {
  const dir = freshDir();
  const files = stateFiles({ dir, pattern: 'kit-{kind}-{id}' });
  assert.equal(files.readSince('s1', 42), 42);
  fs.writeFileSync(path.join(dir, 'kit-since-s1'), '1765000000000');
  assert.equal(files.readSince('s1', 42), 1765000000000);
  files.writeSince('s1', 1765000001000);
  assert.equal(fs.readFileSync(path.join(dir, 'kit-since-s1'), 'utf8'), '1765000001000');
  fs.writeFileSync(path.join(dir, 'kit-since-s1'), 'garbage');
  assert.equal(files.readSince('s1', 7), 7);
  fs.writeFileSync(path.join(dir, 'kit-since-s1'), '-5');
  assert.equal(files.readSince('s1', 7), 7);
});

test('lists add new items once, update and remove by key, and read an existing compact file', () => {
  const dir = freshDir();
  const files = stateFiles({ dir, pattern: 'kit-{kind}-{id}' });
  fs.writeFileSync(path.join(dir, 'kit-elsewhere-s1'), JSON.stringify([{ taskId: 't1', shown: false }]));
  const byTask = item => item.taskId;
  files.addToList('elsewhere', 's1', [{ taskId: 't1', shown: true }, { taskId: 't2', shown: false }], byTask);
  assert.deepEqual(files.readList('elsewhere', 's1'), [{ taskId: 't1', shown: false }, { taskId: 't2', shown: false }]);
  files.updateList('elsewhere', 's1', ['t2'], { shown: true }, byTask);
  assert.deepEqual(files.readList('elsewhere', 's1').map(item => item.shown), [false, true]);
  files.removeFromList('elsewhere', 's1', ['t1'], byTask);
  assert.deepEqual(files.readList('elsewhere', 's1').map(byTask), ['t2']);
  fs.writeFileSync(path.join(dir, 'kit-elsewhere-s2'), '{"not":"a list"}');
  assert.deepEqual(files.readList('elsewhere', 's2'), []);
});

test('only the first claim of a decider marker wins, even in a directory that does not exist yet', () => {
  const dir = path.join(freshDir(), 'nested');
  const files = stateFiles({ dir, pattern: 'kit-{kind}-{id}' });
  assert.equal(claimDecision(files, 'task-1'), true);
  assert.equal(claimDecision(files, 'task-1'), false);
  assert.equal(fs.readFileSync(path.join(dir, 'kit-decider-task-1'), 'utf8'), String(process.pid));
  assert.equal(claimDecision(files, 'task-2'), true);
});

test('filesOf finds every id of one kind and skips drafts and other kinds', () => {
  const dir = freshDir();
  const files = stateFiles({ dir, pattern: 'github-{kind}-{id}.json' });
  files.writeJson('pending', 'a', { x: 1 });
  files.writeJson('pending', 'b', { x: 2 });
  files.writeJson('batch', 'a', { x: 3 });
  fs.writeFileSync(path.join(dir, 'github-pending-c.json.99.tmp'), '{}');
  fs.writeFileSync(path.join(dir, 'github-claims.json'), '{}');
  assert.deepEqual(files.filesOf('pending').map(file => path.basename(file)).sort(), ['github-pending-a.json', 'github-pending-b.json']);
  assert.deepEqual(stateFiles({ dir: path.join(dir, 'missing') }).filesOf('pending'), []);
  assert.throws(() => stateFiles({ dir, pattern: () => 'x' }).filesOf('pending'), /string pattern/);
});

test('a lock taken through the state files creates the directory and is released only by its holder', () => {
  const dir = path.join(freshDir(), 'locks');
  const files = stateFiles({ dir, pattern: '{kind}-{id}.lock' });
  assert.equal(files.claimLock('wait', 'w1'), true);
  assert.equal(fs.readFileSync(path.join(dir, 'wait-w1.lock'), 'utf8'), String(process.pid));
  files.releaseLock('wait', 'w1', process.pid + 1);
  assert.equal(fs.existsSync(path.join(dir, 'wait-w1.lock')), true);
  files.releaseLock('wait', 'w1');
  assert.equal(fs.existsSync(path.join(dir, 'wait-w1.lock')), false);
});
