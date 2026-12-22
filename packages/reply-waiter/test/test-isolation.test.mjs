import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeGhJson } from '../deploy-providers.mjs';
import { makeGh } from '../github-watcher.mjs';

test('every test file switches the credential proxy off before it loads anything else', () => {
  assert.equal(process.env.REPLY_WAITER_PROXY, undefined);
  for (const name of fs.readdirSync(import.meta.dirname).filter(file => file.endsWith('.test.mjs'))) {
    const [first] = fs.readFileSync(path.join(import.meta.dirname, name), 'utf8').split('\n');
    assert.equal(first, "import '../scripts/isolate-credentials.mjs';", name);
  }
});

test('an injected command runner is used even when the credential proxy is on', t => {
  process.env.REPLY_WAITER_PROXY = '1';
  t.after(() => delete process.env.REPLY_WAITER_PROXY);
  const calls = [];
  const run = (command, args) => {
    calls.push([command, ...args]);
    return '[]';
  };
  const gh = makeGh({}, run);
  gh('repos/acme/app/pulls');
  gh.retryJob('repos/acme/app/actions/jobs/1/rerun');
  makeGhJson(run)('repos/acme/app/pulls/1');
  assert.deepEqual(calls.map(([command]) => command), ['gh', 'gh', 'gh']);
});
