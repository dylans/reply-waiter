import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { claimLock } from '../lock.mjs';
import { codeWatch, exitWhenCodeChanges, moduleFiles, releaseOwnLocks } from '../stale.mjs';

const engineDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const hookDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stale-')));
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.writeFileSync(path.join(dir, 'hook.mjs'), "import {\n  helper,\n} from './lib/helper.mjs';\nexport { other } from './other.mjs';\nconst later = () => import('./late.mjs');\nimport fs from 'node:fs';\n");
  fs.writeFileSync(path.join(dir, 'lib', 'helper.mjs'), "import { deep } from '../deep.mjs';\nexport const helper = 1;\n");
  fs.writeFileSync(path.join(dir, 'other.mjs'), 'export const other = 2;\n');
  fs.writeFileSync(path.join(dir, 'late.mjs'), 'export const late = 3;\n');
  fs.writeFileSync(path.join(dir, 'deep.mjs'), 'export const deep = 4;\n');
  fs.writeFileSync(path.join(dir, 'unrelated.mjs'), 'export const unrelated = 5;\n');
  return dir;
};

test('a hook watches its own file and every local module it imports, and nothing else', () => {
  const dir = hookDir();
  assert.deepEqual(
    moduleFiles(path.join(dir, 'hook.mjs')).map(file => path.relative(dir, file)).sort(),
    ['deep.mjs', 'hook.mjs', 'late.mjs', 'lib/helper.mjs', 'other.mjs'],
  );
});

test('a changed imported file makes the loop release only its own locks and exit without waking', () => {
  const dir = hookDir();
  const locks = path.join(dir, 'state');
  fs.mkdirSync(locks);
  assert.ok(claimLock(path.join(locks, 'watcher.lock'), 4242));
  assert.ok(claimLock(path.join(locks, 'session-a.lock'), 4242));
  fs.writeFileSync(path.join(locks, 'worker-a.pid'), '4242');
  fs.writeFileSync(path.join(locks, 'other.lock'), String(process.pid));
  const exits = [];
  const guard = exitWhenCodeChanges(pathToFileURL(path.join(dir, 'hook.mjs')).href, { lockDir: locks, pid: 4242, everyMs: 60 * 60 * 1000, exit: file => exits.push(file) });
  try {
    assert.equal(guard.look(), null);
    fs.writeFileSync(path.join(dir, 'deep.mjs'), 'export const deep = 5;\n');
    assert.equal(guard.look(), path.join(dir, 'deep.mjs'));
    assert.deepEqual(exits, [path.join(dir, 'deep.mjs')]);
    assert.deepEqual(fs.readdirSync(locks).sort(), ['other.lock']);
  } finally {
    guard.stop();
  }
});

test('an unchanged hook keeps running and keeps its locks, and an unrelated file changing does not count', () => {
  const dir = hookDir();
  const locks = path.join(dir, 'state');
  fs.mkdirSync(locks);
  assert.ok(claimLock(path.join(locks, 'watcher.lock'), 4343));
  const exits = [];
  const guard = exitWhenCodeChanges(pathToFileURL(path.join(dir, 'hook.mjs')).href, { lockDir: locks, pid: 4343, everyMs: 60 * 60 * 1000, exit: file => exits.push(file) });
  try {
    fs.writeFileSync(path.join(dir, 'unrelated.mjs'), 'export const unrelated = 6;\n');
    fs.utimesSync(path.join(dir, 'hook.mjs'), new Date(), new Date());
    assert.equal(guard.look(), null);
    assert.deepEqual(exits, []);
    assert.deepEqual(fs.readdirSync(locks), ['watcher.lock']);
  } finally {
    guard.stop();
  }
});

test('a deleted imported file counts as changed', () => {
  const dir = hookDir();
  const watch = codeWatch(path.join(dir, 'hook.mjs'));
  fs.rmSync(path.join(dir, 'other.mjs'));
  assert.equal(watch.changed(), path.join(dir, 'other.mjs'));
});

test('releasing own locks leaves another process\'s locks and non-lock files alone', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-locks-'));
  fs.writeFileSync(path.join(dir, 'mine.lock'), '77');
  fs.writeFileSync(path.join(dir, 'mine.lock.takeover'), '77');
  fs.writeFileSync(path.join(dir, 'theirs.lock'), '78');
  fs.writeFileSync(path.join(dir, 'state.json'), '77');
  assert.equal(releaseOwnLocks(dir, 77).length, 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['state.json', 'theirs.lock']);
  assert.deepEqual(releaseOwnLocks(path.join(dir, 'missing'), 77), []);
});

const runHook = (dir, { touch }) =>
  new Promise(resolve => {
    const child = execFile(process.execPath, [path.join(dir, 'hook.mjs')], { cwd: dir }, (error, stdout) =>
      resolve({ code: error ? error.code : 0, stdout, lockLeft: fs.existsSync(path.join(dir, 'state', 'watcher.lock')) }),
    );
    child.stdout.once('data', () => {
      if (touch) {
        fs.writeFileSync(path.join(dir, 'lib', 'helper.mjs'), 'export const helper = 2;\n');
      }
    });
  });

const liveHook = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stale-live-')));
  fs.mkdirSync(path.join(dir, 'lib'));
  fs.mkdirSync(path.join(dir, 'state'));
  fs.writeFileSync(path.join(dir, 'lib', 'helper.mjs'), 'export const helper = 1;\n');
  fs.writeFileSync(
    path.join(dir, 'hook.mjs'),
    [
      `import { claimLock, exitWhenCodeChanges } from ${JSON.stringify(pathToFileURL(path.join(engineDir, 'index.mjs')).href)};`,
      "import { helper } from './lib/helper.mjs';",
      "const lockDir = new URL('./state/', import.meta.url).pathname;",
      "claimLock(lockDir + 'watcher.lock');",
      'exitWhenCodeChanges(import.meta.url, { lockDir, everyMs: 50 });',
      "process.stdout.write('polling\\n');",
      "setTimeout(() => { process.stdout.write('woke\\n'); process.exit(2); }, 1500);",
    ].join('\n'),
  );
  return dir;
};

test('a running hook whose code changes exits 0 and frees its lock without waking; an unchanged one goes on', async () => {
  const changed = await runHook(liveHook(), { touch: true });
  assert.deepEqual(changed, { code: 0, stdout: 'polling\n', lockLeft: false });
  const unchanged = await runHook(liveHook(), { touch: false });
  assert.equal(unchanged.code, 2);
  assert.equal(unchanged.stdout, 'polling\nwoke\n');
  assert.equal(unchanged.lockLeft, true);
});

test('the watch never keeps a hook alive that has nothing left to do', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stale-done-')));
  fs.writeFileSync(
    path.join(dir, 'hook.mjs'),
    `import { exitWhenCodeChanges } from ${JSON.stringify(pathToFileURL(path.join(engineDir, 'index.mjs')).href)};\nexitWhenCodeChanges(import.meta.url, { everyMs: 50 });\nprocess.stdout.write('done\\n');\n`,
  );
  const started = Date.now();
  const result = await new Promise(resolve =>
    execFile(process.execPath, [path.join(dir, 'hook.mjs')], { timeout: 5000 }, (error, stdout) => resolve({ code: error ? (error.killed ? 'killed' : error.code) : 0, stdout })),
  );
  assert.deepEqual(result, { code: 0, stdout: 'done\n' });
  assert.ok(Date.now() - started < 4000);
});
