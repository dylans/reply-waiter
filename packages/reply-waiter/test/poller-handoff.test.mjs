import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { routingStore } from '../github-routing.mjs';

const root = path.resolve(import.meta.dirname, '..');

const until = async (check, what) => {
  for (let tries = 0; tries < 400; tries += 1) {
    const found = check();
    if (found) return found;
    await pause(25);
  }
  assert.fail(`timed out waiting for ${what}`);
};

function machine(t, name, config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-'));
  const log = path.join(dir, 'polls.log');
  const preload = path.join(dir, 'fast.mjs');
  const children = [];
  t.after(async () => {
    for (const child of children.filter(({ exitCode, signalCode }) => exitCode === null && signalCode === null)) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(
    preload,
    `import fs from 'node:fs';
import timers from 'node:timers/promises';
import { syncBuiltinESMExports } from 'node:module';
const pause = timers.setTimeout;
timers.setTimeout = ms => pause(Math.min(ms, 40));
syncBuiltinESMExports();
globalThis.fetch = async () => {
  fs.appendFileSync(${JSON.stringify(log)}, process.pid + '\\n');
  return Response.json([]);
};
`,
  );
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh\necho "$PPID" >> '${log}'\ncase "$4" in user) echo '[{"login":"reader"}]' ;; *) echo '[]' ;; esac\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config(dir)));
  const start = session => {
    const child = spawn(process.execPath, ['--import', preload, path.join(root, `${name}-watcher.mjs`)], {
      cwd: dir,
      stdio: ['pipe', 'ignore', 'pipe'],
      env: {
        HOME: dir,
        PATH: dir,
        REPLY_WAITER_STATE_DIR: dir,
        [`REPLY_WAITER_${name.toUpperCase()}_CONFIG`]: path.join(dir, 'config.json'),
        GITLAB_TOKEN: 'test',
        REPLY_WAITER_MAIN_TOKEN: 'test',
        GRANOLA_API_KEY: 'test',
      },
    });
    child.stdin.end(JSON.stringify({ session_id: session, cwd: dir }));
    children.push(child);
    return child;
  };
  const polls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(Number) : []);
  const waits = session => until(() => fs.existsSync(path.join(dir, `${name}-session-${session}.lock`)), `${session} to wait`);
  return { dir, start, polls, waits };
}

const configs = {
  github: dir => ({ repos: ['acme/app'], folders: { [dir]: 'acme/app' } }),
  gitlab: dir => ({ projects: [{ project: 'acme/app', folder: dir }] }),
  sentry: () => ({ instances: { main: { url: 'https://errors.example.test', org: 'acme' } }, projects: [{ instance: 'main', project: 'app' }] }),
  granola: () => ({ titles: ['Planning'] }),
};

for (const [name, config] of Object.entries(configs)) {
  test(`${name}: when the polling process ends, exactly one waiting session takes over`, async t => {
    const { start, polls, waits } = machine(t, name, config);
    const first = start('a');
    await until(() => polls().includes(first.pid), 'the first poll');
    const others = [start('b'), start('c')];
    await Promise.all([waits('b'), waits('c')]);
    await pause(200);
    assert.deepEqual([...new Set(polls())], [first.pid]);

    first.kill('SIGKILL');
    await once(first, 'exit');
    const before = polls().length;
    await until(() => polls().length > before + 6, 'a waiting session to poll');

    const pollers = new Set(polls().slice(before));
    assert.equal(pollers.size, 1);
    assert.ok(others.some(({ pid }) => pollers.has(pid)));
    assert.ok(others.every(({ exitCode }) => exitCode === null));
  });
}

test('github: a poller that wakes its own session hands polling to a waiting session', async t => {
  const { dir, start, polls, waits } = machine(t, 'github', configs.github);
  const first = start('a');
  await until(() => polls().includes(first.pid), 'the first poll');
  const second = start('b');
  await waits('b');
  const woke = once(first, 'exit');
  routingStore(dir).addPending('a', { closed: [{ repo: 'acme/app', pull: { number: 4, title: 'Done', head: { ref: 'topic' } }, merged: true }] });
  assert.deepEqual(await woke, [2, null]);
  await until(() => polls().includes(second.pid), 'the waiting session to poll');
  assert.equal(second.exitCode, null);
});
