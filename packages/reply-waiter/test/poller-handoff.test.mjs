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
import { pollRecords } from '../watcher-health.mjs';

const root = path.resolve(import.meta.dirname, '..');

const until = async (check, what) => {
  for (let tries = 0; tries < 400; tries += 1) {
    const found = check();
    if (found) return found;
    await pause(25);
  }
  assert.fail(`timed out waiting for ${what}`);
};

function machine(t, name, config, answer = 'Response.json([])', extra = {}) {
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
  return ${answer};
};
`,
  );
  const gh = path.join(dir, 'gh');
  fs.writeFileSync(gh, `#!/bin/sh\necho "$PPID" >> '${log}'\n[ -f '${dir}/refusal' ] && { read -r line < '${dir}/refusal'; echo "$line" >&2; exit 1; }\ncase "$4" in user) echo '[{"login":"reader"}]' ;; *) echo '[]' ;; esac\n`, { mode: 0o700 });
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
        ...extra,
      },
    });
    child.stdin.end(JSON.stringify({ session_id: session, cwd: dir }));
    children.push(child);
    return child;
  };
  const polls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(Number) : []);
  const waits = session => until(() => fs.existsSync(path.join(dir, `${name}-session-${session}.lock`)), `${session} to wait`);
  return { dir, gh, start, polls, waits };
}

const recorded = (dir, source) => pollRecords(dir).find(record => record.source === source);

const configs = {
  github: dir => ({ repos: ['acme/app'], folders: { [dir]: 'acme/app' } }),
  gitlab: dir => ({ projects: [{ project: 'acme/app', folder: dir }] }),
  sentry: () => ({ instances: { main: { url: 'https://errors.example.test', org: 'acme' } }, projects: [{ instance: 'main', project: 'app' }] }),
  granola: () => ({ titles: ['Planning'] }),
};

for (const [name, config] of Object.entries(configs)) {
  test(`${name}: when the polling process ends, exactly one waiting session takes over`, { timeout: 30000 }, async t => {
    const { start, polls, waits } = machine(t, name, config);
    const first = start('a');
    await until(() => polls().includes(first.pid), 'the first poll');
    const others = [start('b'), start('c')];
    await Promise.all([waits('b'), waits('c')]);
    await pause(200);
    assert.deepEqual([...new Set(polls())], [first.pid]);

    first.kill('SIGKILL');
    await once(first, 'exit');
    const taken = () => polls().filter(pid => others.some(child => child.pid === pid));
    await until(() => taken().length > 12, 'a waiting session to poll');
    assert.equal(new Set(taken()).size, 1);
    assert.ok(others.every(({ exitCode }) => exitCode === null));
  });
}

test('github: a poller that wakes its own session hands polling to a waiting session', { timeout: 30000 }, async t => {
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

const ending = child => {
  let text = '';
  child.stderr.on('data', data => (text += data));
  return once(child, 'exit').then(([code]) => ({ code, text }));
};

test('github: a failed first check is retried until it works', { timeout: 30000 }, async t => {
  const { dir, start, polls } = machine(t, 'github', configs.github);
  fs.writeFileSync(path.join(dir, 'refusal'), 'gh: Bad gateway (HTTP 502)\n');
  const child = start('a');
  await until(() => polls().length > 0, 'the first check');
  const failed = await until(() => recorded(dir, 'github'), 'a recorded check');
  assert.ok(failed.failures > 0);
  assert.match(failed.error, /Bad gateway \(HTTP 502\)$/);
  fs.rmSync(path.join(dir, 'refusal'));
  await until(() => fs.existsSync(path.join(dir, 'github-watcher-acme-app.json')), 'a saved check');
  assert.equal(child.exitCode, null);
  await until(() => recorded(dir, 'github').failures === 0, 'a recorded success');
});

test('github: a queued review survives a failed check and arrives once GitHub answers', { timeout: 30000 }, async t => {
  const queued = { number: 9, state: 'open', title: 'Change', user: { login: 'author' }, head: { sha: 'abc', ref: 'topic' }, base: { ref: 'main', sha: 'base' } };
  const { dir, gh, start, polls, waits } = machine(t, 'github', place => ({
    ...configs.github(place), reviewRules: [{ name: 'all', when: { authors: ['author'] }, action: 'review' }],
  }));
  const poller = start('a');
  await until(() => polls().includes(poller.pid), 'the first poll');
  const script = fs.readFileSync(gh, 'utf8');
  const waiter = start('b');
  const woke = ending(waiter);
  await waits('b');
  fs.writeFileSync(path.join(dir, 'refusal'), 'gh: Bad gateway (HTTP 502)\n');
  routingStore(dir).addPending('b', { toReview: [{ repo: 'acme/app', pull: queued, reason: 'new', decision: { action: 'review', rule: 'all' } }] });
  await until(() => polls().filter(pid => pid === waiter.pid).length > 3, 'several failed checks');
  assert.equal(waiter.exitCode, null);
  fs.writeFileSync(gh, script.replace("case \"$4\" in", `case "$4" in */pulls/9) echo '[${JSON.stringify(queued)}]' ;;`), { mode: 0o700 });
  fs.rmSync(path.join(dir, 'refusal'));
  const { code, text } = await woke;
  assert.equal(code, 2, text);
  assert.match(text, /#9/);
});

for (const [what, prepare, reason] of [
  ['is signed out', ({ dir }) => fs.writeFileSync(path.join(dir, 'refusal'), 'gh: Bad credentials (HTTP 401)\n'), /Bad credentials \(HTTP 401\)$/],
  ['is missing', ({ gh }) => fs.rmSync(gh), /^spawnSync gh ENOENT$/],
]) {
  test(`github: when gh ${what}, the session is told once and the watcher stops`, { timeout: 30000 }, async t => {
    const place = machine(t, 'github', configs.github);
    prepare(place);
    const first = await ending(place.start('a'));
    assert.equal(first.code, 2);
    assert.match(first.text, /gh is missing or signed out/);
    assert.equal(recorded(place.dir, 'github').failures, 1);
    assert.match(recorded(place.dir, 'github').error, reason);
    assert.deepEqual(await ending(place.start('a')), { code: 0, text: '' });
    assert.equal(recorded(place.dir, 'github').failures, 2);
    assert.equal(fs.existsSync(path.join(place.dir, 'github-watcher-acme-app.lock')), false);
  });
}

for (const [what, answer, extra, reason] of [
  ['is refused', "new Response('{}', { status: 403 })", {}, /GitLab answered 403/],
  ['has no token', undefined, { GITLAB_TOKEN: '' }, /no GitLab token for gitlab\.com/],
]) {
  test(`gitlab: a project that ${what} three times in a row is reported once`, { timeout: 30000 }, async t => {
    const { dir, start } = machine(t, 'gitlab', configs.gitlab, answer, extra);
    const { code, text } = await ending(start('a'));
    assert.equal(code, 2, text);
    assert.match(text, /^GitLab: every check of gitlab\.com\/acme\/app since \S+ has failed/);
    assert.match(text, reason);
    const [file] = fs.readdirSync(dir).filter(name => name.startsWith('gitlab-failing-'));
    const count = () => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')).count;
    assert.equal(count(), 3);
    assert.equal(recorded(dir, 'gitlab').failures, 3);
    assert.match(recorded(dir, 'gitlab').error, reason);
    const again = start('a');
    await until(() => count() > 6, 'more failed checks');
    assert.equal(again.exitCode, null);
  });
}
