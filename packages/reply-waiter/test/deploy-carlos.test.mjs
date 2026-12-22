import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { deployRequests } from '../deploy-commands.mjs';
import { makeCarlos } from '../deploy-providers.mjs';
import { deliver, deployCredential, deployMode, deployStore, pollWatches, readConfig, wakeMessage, watchesFor } from '../deploy-watcher.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-carlos-'));
const started = Date.parse('2026-12-10T06:00:00Z');
const after = minutes => new Date(started + minutes * 60 * 1000).toISOString();
const git = { remote: () => null, branch: () => null, revParse: () => null };
const noTargets = { targets: [] };
const consoleUrl = 'https://console.example.com';

const answer = (fields = {}) => JSON.stringify({ app: 'shop', build: 'v2', channel: 'stable', result: 'promoted', ...fields });
const requestsFor = (command, output = '', cwd = '/work/shop') => deployRequests(command, { cwd, git, output });
const only = (command, output, cwd) => {
  const found = requestsFor(command, output, cwd);
  assert.equal(found.length, 1, command);
  return found[0];
};

const fakeCarlos = ({ code = 0, stdout = '', stderr = '' }) => {
  const dir = scratch();
  const log = path.join(dir, 'calls.jsonl');
  const script = path.join(dir, 'carlos');
  const setAnswer = next => fs.writeFileSync(path.join(dir, 'answer.json'), JSON.stringify({ code: 0, stdout: '', stderr: '', ...next }));
  setAnswer({ code, stdout, stderr });
  fs.writeFileSync(
    script,
    `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), console: process.env.CARLOS_CONSOLE ?? null }) + '\\n');
const { code, stdout, stderr } = JSON.parse(fs.readFileSync(path.join(__dirname, 'answer.json'), 'utf8'));
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
`,
    { mode: 0o755 },
  );
  const run = makeCarlos();
  const carlos = (...args) => {
    const before = process.env.PATH;
    process.env.PATH = dir;
    try {
      return run(...args);
    } finally {
      process.env.PATH = before;
    }
  };
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []);
  return { carlos, setAnswer, calls };
};

const statusLine = (state, reason) => `${JSON.stringify({ app: 'shop', build: 'v2', channel: 'stable', state, reason })}\n`;

const watching = (deploy = {}, reply = {}, command = 'carlos deploy --app shop --json --no-wait ./shop') => {
  const store = deployStore(scratch());
  const { watches } = watchesFor(requestsFor(command, answer(deploy), scratch()), {
    config: noTargets, session: 's1', now: started, credentialFor: () => 'ambient',
  });
  assert.equal(watches.length, 1);
  store.saveWatch(watches[0]);
  const fake = fakeCarlos(reply);
  const errors = [];
  const poll = async (minutes = 1) => {
    const result = await pollWatches({ store, now: after(minutes), tools: { carlos: fake.carlos, onError: error => errors.push(error.message) } });
    result.finished.forEach(id => store.removeWatch(id));
    return result.events;
  };
  return { store, watch: watches[0], poll, errors, ...fake };
};

test('a --json deploy that returns at once is watched with the flags it was given', () => {
  const request = only(
    `carlos deploy --app shop -c stable --console ${consoleUrl} -d prod --account acme --account-id acct1 --host shop.example.com --message "ship it" --json --no-wait ./shop 2>&1`,
    `shipped shop v2\n${answer()}\nnot watching the rollout. Check on it with carlos rollout status\n`,
  );
  assert.deepEqual(request, {
    type: 'carlos', app: 'shop', channel: 'stable', build: 'v2', result: 'promoted', heldUntil: null,
    console: consoleUrl, destination: 'prod', account: 'acme', accountId: 'acct1', host: 'shop.example.com', env: {}, cwd: '/work/shop',
  });
});

test('one-dash flags, inline settings and a cd are followed, and an inline token is never kept', () => {
  const request = only(
    `cd web && CARLOS_SERVICE_TOKEN=secret-value CARLOS_CONSOLE=${consoleUrl} CARLOS_DESTINATION="prod" carlos deploy -app=shop -no-wait ./shop`,
    'shipped shop v2\n\u001b[32mpromoted\u001b[0m shop v2 -> stable\nnot watching the rollout. Check on it with carlos rollout status',
  );
  assert.deepEqual(request.env, { CARLOS_CONSOLE: consoleUrl, CARLOS_DESTINATION: 'prod' });
  assert.equal(request.cwd, '/work/shop/web');
  assert.equal(request.app, 'shop');
  assert.ok(!JSON.stringify(request).includes('secret-value'));
});

test('text output gives the stored build, the held and proposed results, and the app from the ship line', () => {
  assert.equal(only('carlos deploy --no-wait ./shop', 'shipped shop 0.5.0-3\npromoted shop 0.5.0 -> stable\n').build, '0.5.0-3');
  assert.equal(only('carlos deploy ./shop', 'shipped shop v2\npromoted shop v2 -> stable\nshop is held by the stable bake window until about Thu 10 Dec 09:00 MST, then the fleet installs it.').result, 'held');
  assert.equal(only('carlos deploy ./shop', 'shipped shop v2\npromoted shop v2 -> stable\nshop is a production app: the stable bake window applies — see the console').result, 'held');
  const proposed = only('carlos deploy ./shop', `already shipped shop v2 — identical content, nothing to do\nthe ship succeeded; promoting v2 to stable is proposed and needs 1 confirmation(s) at ${consoleUrl}/x`);
  assert.deepEqual([proposed.app, proposed.build, proposed.channel, proposed.result], ['shop', 'v2', 'stable', 'proposed']);
});

test('the JSON line wins over the text lines on either side of it', () => {
  const text = 'shipped shop v2\npromoted shop v2 -> stable\nshop is held by the stable bake window until about 09:00, then';
  const json = answer({ build: 'v2-stored', result: 'held', held_until: '2026-12-10T09:00:00Z' });
  for (const output of [`${json}\n${text}`, `${text}\n${json}`]) {
    const request = only('carlos deploy --json ./shop', output);
    assert.deepEqual([request.build, request.result, request.heldUntil], ['v2-stored', 'held', '2026-12-10T09:00:00Z']);
  }
});

test('a deploy that finished, failed, has nothing to follow or never promoted is not watched', () => {
  const promoted = 'shipped shop v2\npromoted shop v2 -> stable\n';
  assert.deepEqual(requestsFor('carlos deploy ./shop', `${promoted}swapped https://shop.example.com`), []);
  assert.deepEqual(requestsFor('carlos deploy --json ./shop', answer()), []);
  assert.deepEqual(requestsFor('carlos deploy ./shop', `${promoted}deploy: build v2 did not reach every instance: 1 failed`), []);
  assert.deepEqual(requestsFor('carlos deploy --no-wait ./shop', `${promoted}no instance follows stable — promoted, nothing to watch`), []);
  assert.deepEqual(requestsFor('carlos deploy --no-wait ./site', `${promoted}not watching the rollout. Open the site to check it`), []);
  assert.deepEqual(requestsFor('carlos deploy --no-wait ./shop', 'deploy: ship: refused'), []);
  assert.deepEqual(requestsFor('carlos deploy --no-wait ./shop', answer({ build: '--console' })), []);
  assert.deepEqual(requestsFor('carlos promote --app shop v2 stable', promoted), []);
  assert.deepEqual(requestsFor('carlos rollout status --app shop v2', answer()), []);
});

test('a deploy whose own watch timed out is followed', () => {
  assert.equal(only('carlos deploy ./shop', 'shipped shop v2\npromoted shop v2 -> stable\ndeploy: timed out waiting for build v2:\n  shop.example.com: queued').build, 'v2');
});

test('several deploys in one command are matched to their own app', () => {
  const output = `${answer()}\n${answer({ app: 'blog', build: 'v9' })}`;
  assert.deepEqual(
    requestsFor('carlos deploy -a shop --json --no-wait ./shop && carlos deploy -a blog --json --no-wait ./blog', output).map(({ app, build }) => [app, build]),
    [['shop', 'v2'], ['blog', 'v9']],
  );
  assert.equal(requestsFor('carlos deploy --app "$app" --json --no-wait ./shop', output).length, 2);
});

test('the status is read with the deploy\'s app, channel, build and console, in its folder, and nothing else is run', async () => {
  const cwd = scratch();
  const request = only(`CARLOS_CONSOLE=${consoleUrl} carlos deploy --console ${consoleUrl} --account acme --json --no-wait ./shop`, answer({ app: 'shop; touch pwned' }), cwd);
  const store = deployStore(scratch());
  watchesFor([request], { config: noTargets, session: 's1', now: started, credentialFor: () => 'ambient' }).watches.forEach(watch => store.saveWatch(watch));
  const { carlos, calls } = fakeCarlos({ code: 3, stdout: statusLine('running') });
  await pollWatches({ store, now: after(1), tools: { carlos } });
  assert.deepEqual(calls(), [{
    args: ['rollout', 'status', '--json', '--app', 'shop; touch pwned', '--channel', 'stable', '--console', consoleUrl, '--account', 'acme', 'v2'],
    cwd: fs.realpathSync(cwd),
    console: consoleUrl,
  }]);
  assert.equal(fs.existsSync(path.join(cwd, 'pwned')), false);
});

test('a deploy folder that is gone does not look like a missing carlos', () => {
  const { carlos } = fakeCarlos({ stdout: statusLine('succeeded') });
  assert.equal(carlos(['rollout', 'status'], { cwd: path.join(scratch(), 'gone') }).code, 0);
});

test('exit 0 wakes as finished and exit 5 as failed with its reason', async () => {
  const done = await watching({}, { stdout: statusLine('succeeded') }).poll();
  assert.match(wakeMessage(done), /- stable deploy of shop v2 finished \(CARLOS\)\nCarry on/);
  const failed = await watching({}, { code: 5, stdout: statusLine('failed', '1 of 2 instances failed or stayed on their last good build') }).poll();
  assert.equal(failed[0].outcome, 'failed');
  assert.match(wakeMessage(failed), /- stable deploy of shop v2 failed: 1 of 2 instances failed/);
});

test('exit 3 is asked again for running and unknown', async () => {
  const { poll, setAnswer, store, calls } = watching({}, { code: 3, stdout: statusLine('running') });
  assert.deepEqual(await poll(1), []);
  setAnswer({ code: 3, stdout: statusLine('unknown') });
  assert.deepEqual(await poll(2), []);
  assert.equal(store.watches().length, 1);
  assert.equal(calls().length, 2);
});

test('exit 4 after a promote ends the watch as replaced', async () => {
  for (const result of ['promoted', 'held']) {
    const { poll, store } = watching({ result }, { code: 4, stdout: statusLine('not_current', 'stable serves v3') });
    const events = await poll();
    assert.equal(events[0].outcome, 'unresolved');
    assert.match(wakeMessage(events), /deploy of shop v2 is no longer the current build: stable serves v3 \(CARLOS\)\nCheck where/);
    assert.deepEqual(store.watches(), []);
  }
});

test('exit 4 after a proposal waits for the promote, and means replaced once the build was seen rolling out', async () => {
  const { poll, setAnswer, errors } = watching({ result: 'proposed' }, { code: 4, stdout: statusLine('not_current', 'stable serves v1') });
  assert.deepEqual(await poll(1), []);
  setAnswer({ code: 1, stderr: 'carlos rollout status: stable serves no build yet\n' });
  assert.deepEqual(await poll(2), []);
  assert.deepEqual(errors, []);
  setAnswer({ code: 3, stdout: statusLine('running') });
  assert.deepEqual(await poll(3), []);
  setAnswer({ code: 4, stdout: statusLine('not_current', 'stable serves v3') });
  assert.match((await poll(4))[0].detail, /no longer the current build/);
});

test('a proposal nobody confirms ends with one notice after 2 hours', async () => {
  const { poll, store } = watching({ result: 'proposed' }, { code: 4, stdout: statusLine('not_current') });
  assert.deepEqual(await poll(119), []);
  const events = await poll(120);
  assert.equal(events.length, 1);
  assert.match(wakeMessage(events), /shop v2 was still waiting to be promoted after 2 hours, so reply-waiter stopped watching it/);
  assert.deepEqual(store.watches(), []);
  assert.deepEqual(await poll(121), []);
});

test('an endless rollout ends with one clear notice that wakes the session', async () => {
  const { poll, store } = watching({}, { code: 3, stdout: statusLine('running') });
  assert.deepEqual(await poll(119), []);
  const events = await poll(120);
  const own = deliver({ events, store, session: 's1', profile: { preset: 'engineer' }, now: after(120) });
  assert.match(wakeMessage(own), /shop v2 was still rolling out after 2 hours, so reply-waiter stopped watching it/);
  assert.deepEqual(await poll(121), []);
});

test('a deploy that finished while nothing was polling is reported, not timed out', async () => {
  const { poll } = watching({}, { stdout: statusLine('succeeded') });
  assert.equal((await poll(600))[0].outcome, 'succeeded');
});

test('a held deploy is watched until 2 hours after its hold ends', async () => {
  const { poll, watch } = watching({ result: 'held', held_until: after(300) }, { code: 3, stdout: statusLine('running') });
  assert.equal(watch.giveUpAt, after(420));
  assert.deepEqual(await poll(419), []);
  assert.match((await poll(420))[0].detail, /after 7 hours/);
  const limit = fields => watching({ result: 'held', ...fields }).watch.giveUpAt;
  assert.equal(limit({}), after(26 * 60));
  assert.equal(limit({ held_until: 'soon' }), after(26 * 60));
  assert.equal(limit({ held_until: after(-60) }), after(120));
  assert.equal(limit({ held_until: '2099-01-01T00:00:00Z' }), after((7 * 24 + 2) * 60));
});

test('exit 1 with a status line is untracked and says so once', async () => {
  const { poll, store } = watching({}, { code: 1, stdout: statusLine('untracked', '1 of 1 instances cannot be followed from here. Check their URLs') });
  const events = await poll();
  assert.match(wakeMessage(events), /can't be followed by CARLOS: 1 of 1 instances cannot be followed from here/);
  assert.deepEqual(store.watches(), []);
});

test('exit 1 without a line is retried, a good answer starts the count again, and the tenth in a row ends it', async () => {
  const broken = { code: 1, stderr: 'carlos rollout status: the console is restarting\n' };
  const { poll, setAnswer, store, errors } = watching({}, { code: 3, stdout: statusLine('running') });
  assert.deepEqual(await poll(0), []);
  setAnswer(broken);
  for (let minute = 1; minute <= 9; minute += 1) {
    assert.deepEqual(await poll(minute), []);
  }
  assert.equal(errors.length, 9);
  setAnswer({ code: 3, stdout: statusLine('running') });
  assert.deepEqual(await poll(10), []);
  setAnswer(broken);
  for (let minute = 11; minute <= 19; minute += 1) {
    assert.deepEqual(await poll(minute), []);
  }
  const events = await poll(20);
  assert.match(wakeMessage(events), /could not be checked, so reply-waiter stopped watching it: carlos rollout status: the console is restarting/);
  assert.deepEqual(store.watches(), []);
});

test('a status that cannot be read at the time limit ends the watch', async () => {
  const { poll, store } = watching({}, { code: 1, stderr: 'carlos rollout status: the console is restarting\n' });
  assert.match((await poll(120))[0].detail, /could not be checked/);
  assert.deepEqual(store.watches(), []);
});

test('an answer whose state and exit code disagree is not trusted', async () => {
  for (const reply of [{ stdout: '' }, { stdout: statusLine('failed') }, { code: 5, stdout: statusLine('succeeded') }, { code: 9, stdout: statusLine('succeeded') }]) {
    const { poll, errors } = watching({}, reply);
    assert.deepEqual(await poll(), []);
    assert.equal(errors.length, 1);
  }
});

test('exit 2, a missing carlos and a signed-out carlos each stop the watch with one setup notice', async () => {
  const cases = [
    [{ code: 2, stderr: 'usage: carlos rollout status' }, /did not accept `carlos rollout status`.*`carlos update`/],
    [{ code: 1, stderr: 'this reads through a console: sign in with carlos auth login' }, /not signed in to that console.*`carlos auth login`/],
  ];
  for (const [reply, expected] of cases) {
    const { poll, store } = watching({}, reply);
    const events = await poll();
    assert.equal(events[0].outcome, 'notice');
    assert.match(events[0].detail, expected);
    assert.deepEqual(store.watches(), []);
    assert.equal(deliver({ events: [...events, ...events], store, session: 's1', profile: null, now: after(1) }).length, 1);
  }
  const { store } = watching();
  const { events } = await pollWatches({ store, now: after(1), tools: { carlos: makeCarlos(() => { throw Object.assign(new Error('spawn'), { code: 'ENOENT' }); }) } });
  assert.match(events[0].detail, /carlos is not installed or not on PATH/);
});

test('a target adds its environment name and console for its own channel, and needs no stored credential', () => {
  const file = path.join(scratch(), 'deploy.json');
  fs.writeFileSync(file, JSON.stringify({ targets: [
    { provider: 'carlos', app: 'shop', channel: 'beta', environment: 'staging' },
    { provider: 'carlos', app: 'shop', channel: 'stable', environment: 'production', console: consoleUrl, repo: 'acme/shop' },
  ] }));
  const config = readConfig(file);
  const [watch] = watchesFor([only('carlos deploy --json --no-wait ./shop', answer())], { config, session: 's1', now: started, credentialFor: () => 'ambient' }).watches;
  assert.deepEqual([watch.environment, watch.target.console], ['production', consoleUrl]);
  assert.deepEqual(watchesFor([{ type: 'push', host: 'github.com', repo: 'acme/shop', branch: 'main', sha: 'a' }], { config, session: 's1', now: started }).watches, []);
  assert.equal(deployCredential('carlos', {}, { env: {}, readKeychain: () => assert.fail('no Keychain read') }), 'ambient');
  assert.equal(deployCredential('carlos', {}, { env: { REPLY_WAITER_PROXY: '1' } }), undefined);
});

test('an unresolved deploy wakes unless deploy is off', () => {
  assert.equal(deployMode({ preset: 'engineer' }, 'unresolved'), 'wake');
  assert.equal(deployMode({ preset: 'product' }, 'unresolved'), 'off');
});
