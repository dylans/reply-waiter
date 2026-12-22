import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { amadanAdapter } from '../amadan-adapter.mjs';

const repo = 'example/app';
const branch = 'topic';
const ok = data => ({ code: 0, stdout: JSON.stringify(data) });

test('an Amadan inbox can read discussions without promising branch or approval evidence', async () => {
  const calls = [];
  const host = amadanAdapter({ repo, inbox: true }, async args => {
    calls.push(args);
    return ok([]);
  });
  assert.equal(host.capabilities.has('approvals'), false);
  assert.equal(host.capabilities.has('checks'), false);
  assert.equal(host.capabilities.has('discussions'), true);
  assert.deepEqual(await host.discussions(), []);
  assert.deepEqual(calls, [['discuss', 'list', repo, '-state', 'all', '-json']]);
});

test('a missing branch retains repository evidence and filters discussions by branch', async () => {
  const items = [{ branch, id: 1 }, { branch: 'other', id: 2 }];
  const calls = [];
  const host = amadanAdapter({ repo, branch, cwd: '/checkout' }, async args => {
    calls.push(args);
    return args.includes('-branch') ? { code: 1, stderr: 'no such branch' } : ok(items);
  });
  assert.equal(host.capabilities.has('ancestry'), true);
  assert.equal(host.capabilities.has('checks'), true);
  assert.deepEqual(await host.branchDiscussions(false), { items, listed: [items[0]], scoped: false });
  assert.deepEqual(calls, [
    ['discuss', 'list', repo, '-branch', branch, '-state', 'all', '-json'],
    ['discuss', 'list', repo, '-state', 'all', '-json'],
  ]);
});

test('a denied branch read propagates without a repository fallback', async () => {
  let calls = 0;
  const host = amadanAdapter({ repo, branch }, async () => {
    calls++;
    return { code: 1, stderr: '403 forbidden' };
  });
  assert.equal(host.capabilities.has('ancestry'), false);
  await assert.rejects(host.branchDiscussions(false), /Amadan answered 404/);
  assert.equal(calls, 1);
});
