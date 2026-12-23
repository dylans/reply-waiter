import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { amadanActivity, amadanInbox, amadanPost } from '../amadan-source.mjs';
import { runThreadHook } from '../reply-waiter.mjs';
import { markSeen, threadStore } from '../thread-routing.mjs';

const hub = 'https://example.org';
const repo = 'example/app';
const tip = 'a'.repeat(40);
const main = 'b'.repeat(40);
const landed = 'c'.repeat(40);
const thread = amadanPost({
  command: 'amadan branch review-request example/app topic',
  output: 'Review 1 requested on topic from reader.',
  cwd: '/checkout',
  lookup: { hub: () => hub },
});
const ok = data => ({ code: 0, stdout: JSON.stringify(data), stderr: '' });
const missing = { code: 1, stderr: 'status 404: branch not found', stdout: '' };
const stored = activity => JSON.parse(JSON.stringify(activity.snapshot));
function fixture() {
  const data = { present: true, main, items: [], handoff: {}, ledger: '', calls: [] };
  const git = async (cwd, args) => {
    if (['remote', 'ls-remote', 'init'].includes(args[0])) assert.equal(cwd, thread.cwd);
    else assert.ok(cwd.endsWith('/amadan/example.org/example/app.git'));
    if (args[0] === 'init') {
      assert.equal(args[1], '--bare');
      assert.ok(args.at(-1).endsWith('/amadan/example.org/example/app.git'));
      return '';
    }
    if (args[0] === 'fetch') {
      data.fetched = cwd;
      return '';
    }
    if (args[0] === 'remote') return hub + '/' + repo;
    if (args[0] === 'ls-remote')
      return 'ref: refs/heads/main\tHEAD\n' + data.main + '\tHEAD' + (data.present ? '\n' + tip + '\trefs/heads/topic' : '');
    if (args[0] === 'cat-file') return null;
    if (args[0] === 'merge-base' && args[1] !== '--is-ancestor') {
      assert.deepEqual(args.slice(1), [tip, data.main]);
      return data.shared ?? null;
    }
    if (args[0] === 'log') {
      assert.equal(args.at(-1), data.shared + '..' + data.main);
      return data.log ?? '';
    }
    assert.deepEqual(args.slice(0, 2), ['merge-base', '--is-ancestor']);
    assert.equal(args[3], data.main);
    return args[2] === data.ancestor ? '' : null;
  };
  const cli = async args => {
    data.calls.push(args.join(' '));
    switch (args.slice(0, 2).join(' ')) {
      case 'auth whoami':
        return { code: 0, stdout: 'reader\n' };
      case 'discuss list':
        return args.includes('-branch') && !data.present ? missing : ok(data.items);
      case 'discuss show':
        return ok({ discussion: data.items[0] });
      case 'branch handoff':
        return ok(data.handoff);
      case 'ledger show':
        return { code: 0, stdout: data.ledger };
      case 'ci status':
        return data.present ? { code: 0, stdout: 'example/app @ abc (branch topic): passed' } : missing;
      default:
        assert.fail(args.join(' '));
    }
  };
  const poll = (previous, options = {}, watch = thread) => amadanActivity(watch, cli, { git, previous, ...options });
  return { data, poll, cli };
}

test('a remembered tip distinguishes merge from abandonment across a restart', async () => {
  for (const merged of [true, false]) {
    const { data, poll } = fixture();
    const initial = await poll();
    assert.deepEqual(initial.events, []);
    data.present = false;
    data.main = landed;
    if (merged) data.ancestor = tip;
    const closed = await poll(stored(initial));
    assert.equal(closed.terminal, true);
    assert.equal(closed.events[0].text, merged ? 'topic merged into main' : 'topic closed or abandoned');
    assert.deepEqual((await poll(stored(closed))).events, []);
  }
});

test('a deleted branch is merged when the target has the squash commit the hub wrote for it', async () => {
  const cases = [
    ['add topic\n\nSquashed from topic into main.\n\nCo-Authored-By: Reader <reader@example.org>', 'topic merged via squash into main'],
    ['add topic\n\nSquashed from topic into main-next.', 'topic closed or abandoned'],
    ['mentions that it was Squashed from topic into main.', 'topic closed or abandoned'],
    ['', 'topic closed or abandoned'],
  ];
  for (const [log, text] of cases) {
    const { data, poll } = fixture();
    const initial = await poll();
    Object.assign(data, { main: landed, shared: main, log });
    assert.deepEqual((await poll(stored(initial))).events, []);
    data.present = false;
    const closed = await poll(stored(initial));
    assert.equal(closed.terminal, true);
    assert.equal(closed.events[0].text, text);
    assert.deepEqual((await poll(stored(closed))).events, []);
  }
});

test('squash requires the recorded branch tip, target and reachable landed commit', async () => {
  const { data, poll } = fixture();
  const watch = { ...thread, squash: true };
  data.ancestor = landed;
  data.ledger = 'type: merge-marker\nsha: abc\nts: now\nlanded_sha: ' + landed + '\ntarget: main\nvia: squash\nbranch_tip: ' + main + '\n';
  const initial = await poll(null, {}, watch);
  assert.deepEqual(initial.events, []);
  data.ledger = data.ledger.replace(main, tip);
  const merged = await poll(stored(initial), {}, watch);
  assert.equal(merged.events[0].text, 'topic merged via squash into main');
  assert.deepEqual((await poll(stored(merged), {}, watch)).events, []);
  assert.ok(data.calls.includes('ledger show topic'));
});

test('branch 404 with a readable repo closes the watch but repo refusal stays lost access', async () => {
  const { data, cli } = fixture();
  data.present = false;
  const watch = { ...thread, cwd: undefined };
  const result = await amadanActivity(watch, cli);
  assert.match(result.events[0].text, /closed or abandoned/);
  await assert.rejects(
    amadanActivity(watch, async () => missing),
    /Amadan answered 404/,
  );
});

test('handoffs report changed fields once, including clearing and reapplying', async () => {
  const { data, poll } = fixture();
  const options = { handoffs: true };
  const first = await poll(undefined, options);
  data.handoff = { state: 'ready', next: 'test', blocked: 'none', decided: 'ship', at: 1 };
  const changed = await poll(stored(first), options);
  assert.match(changed.events[0].text, /state = ready.*next = test.*blocked = none.*decided = ship/);
  data.handoff.at++;
  assert.deepEqual((await poll(stored(changed), options)).events, []);
  data.handoff.next = '';
  const cleared = await poll(stored(changed), options);
  assert.match(cleared.events[0].text, /next = \(cleared\)/);
  data.handoff.next = 'test';
  assert.notEqual((await poll(stored(cleared), options)).events[0].claim, changed.events[0].claim);
});

test('dependency closures on another branch wake only once per transition', async () => {
  const { data, poll } = fixture();
  const options = { dependencies: true };
  data.items = [
    { id: 1, branch: 'topic', state: 'open', blocked_on: [2] },
    { id: 2, branch: 'other', state: 'open' },
  ];
  const first = await poll(null, options);
  data.items[1].state = 'closed';
  const changed = await poll(stored(first), options);
  assert.match(changed.events[0].text, /dependency #2 closed for discussion #1/);
  assert.deepEqual((await poll(stored(changed), options)).events, []);
  data.items[1].state = 'open';
  const reopened = await poll(stored(changed), options);
  data.items[1].state = 'closed';
  assert.notEqual((await poll(stored(reopened), options)).events[0].claim, changed.events[0].claim);
});

test('the inbox filters by holder, catches requests and claims, and persists across hook processes', async t => {
  const { data, poll } = fixture();
  const inbox = amadanInbox(repo, '/checkout', hub);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadan-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = () =>
    runThreadHook({
      thread: inbox,
      store: threadStore(dir),
      session: 'a',
      credentialFor: () => true,
      agentCommentIds: () => [],
      fetchActivity: (watch, credential, previous) => poll(previous, {}, watch),
      pause: async () => {
        data.items.push(
          { id: 1, state: 'open', claimed_by: 'reader', assigned_by: 'other', review: 'pending', branch: 'topic' },
          { id: 2, state: 'open', claimed_by: 'reader' },
          { id: 3, state: 'open', claimed_by: 'other', assigned_by: 'reader' },
          { id: 4, state: 'closed', claimed_by: 'reader' },
          { id: 5, state: 'open', claimed_by: 'reader', assigned_by: 'other' },
          { id: 6, state: 'open', review: 'pending', branch: 'public-topic', author: 'other' },
        );
      },
    });
  const result = await run();
  assert.match(result.message, /review requested on topic/);
  assert.doesNotMatch(result.message, /public-topic/);
  assert.match(result.message, /claimed by you/);
  assert.match(result.message, /assigned to you/);
  assert.doesNotMatch(result.message, /discussion\/[34]/);
  const saved = threadStore(dir).json.readJson('amadan-snapshot', hub + '/' + inbox.threadId);
  assert.deepEqual((await poll(saved, {}, inbox)).events, []);
  data.items[0].review_at = 2;
  assert.equal((await poll(saved, {}, inbox)).events.length, 1);
  assert.ok(data.calls.includes('discuss list example/app -state all -json'));
});

test('a reachable tip wakes once even when the branch survives and multiple sessions watch', async t => {
  const { data, poll } = fixture();
  data.ancestor = tip;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amadan-merged-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = session =>
    runThreadHook({
      session,
      thread,
      store: threadStore(dir),
      credentialFor: () => true,
      agentCommentIds: () => [],
      fetchActivity: (watch, credential, previous) => poll(previous, {}, watch),
      pause: async () => assert.fail('terminal watch kept polling'),
    });
  assert.match((await run('a')).message, /topic merged into main/);
  assert.ok(data.fetched.endsWith('/amadan/example.org/example/app.git'));
  threadStore(dir).json.remove('amadan-snapshot', hub + '/' + thread.threadId);
  markSeen(threadStore(dir), 'a', Date.now());
  assert.equal(await run('b'), null);
  assert.deepEqual(threadStore(dir).json.filesOf('watch'), []);
});

test('a discussion uses its own blocker data without another list call', async () => {
  const { data, poll } = fixture();
  const watch = { ...thread, branch: null };
  data.items = [{ id: 1, state: 'open', blocked_on: [2], blockers: [{ id: 2, state: 'open' }] }];
  const first = await poll(undefined, { dependencies: true }, watch);
  data.items[0].blockers[0].state = 'closed';
  const result = await poll(stored(first), { dependencies: true }, watch);
  assert.equal(result.events.length, 1);
  assert.ok(data.calls.every(call => call === 'discuss show example/app 1 -json'));
});

test('inbox baseline is quiet and unassigned branch reviews require separate opt-in', async () => {
  const { data, poll } = fixture();
  const inbox = amadanInbox(repo, '/checkout', hub);
  data.items = [{ id: 1, state: 'open', claimed_by: 'reader', assigned_by: 'other' }];
  const first = await poll(undefined, {}, inbox);
  assert.deepEqual(first.events, []);
  data.items.push({ id: 2, state: 'open', review: 'pending', branch: 'topic', author: 'other' });
  assert.deepEqual((await poll(stored(first), {}, inbox)).events, []);
  const enabled = await poll(stored(first), { amadanInboxUnassigned: true }, inbox);
  assert.equal(enabled.events.length, 1);
  assert.match(enabled.events[0].text, /unassigned review requested/);
});
