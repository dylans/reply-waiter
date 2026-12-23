import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addPending,
  claimWorker,
  continueWith,
  deliverReply,
  queueArgs,
  queueMode,
  liveThreads,
  nextReply,
  readPending,
  removePending,
} from '../codex-reply-waiter.mjs';

const hookPath = fileURLToPath(new URL('../codex-reply-waiter.mjs', import.meta.url));

const thread = (threadId, postedAt = '2026-12-01T10:00:00Z', service = 'linear') => ({
  service,
  commentId: `${threadId}-mine`,
  threadId,
  postedAt,
  where: 'ENG-42',
});

const reply = (id, createdAt, author = 'Sam') => ({ id, body: `reply ${id}`, author, createdAt, byApp: false });

const clock = start => {
  let now = start;
  return { now: () => now, pause: async ms => { now += ms; } };
};

test('pending threads are kept once per thread and removed when answered', () => {
  process.env.REPLY_WAITER_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-waiter-'));
  addPending('s1', thread('c1'));
  addPending('s1', thread('c1'));
  addPending('s1', thread('c2'));
  assert.deepEqual(readPending('s1').map(pending => pending.threadId), ['c1', 'c2']);
  removePending('s1', thread('c1'));
  assert.deepEqual(readPending('s1').map(pending => pending.threadId), ['c2']);
  assert.deepEqual(readPending('s2'), []);
});

test('a thread older than a day is no longer waited on', () => {
  const now = Date.parse('2026-12-02T11:00:00Z');
  assert.deepEqual(
    liveThreads([thread('old', '2026-12-01T10:00:00Z'), thread('new', '2026-12-02T10:00:00Z')], now).map(
      pending => pending.threadId,
    ),
    ['new'],
  );
});

test('returns the first reply from a person, skipping the agent and earlier comments', async () => {
  const { now, pause } = clock(Date.parse('2026-12-01T10:01:00Z'));
  let polls = 0;
  const found = await nextReply({
    threads: [thread('c1'), thread('c2')],
    credentialFor: () => 'key',
    fetchReplies: async pending => {
      polls += 1;
      if (pending.threadId === 'c1') {
        return [reply('before', '2026-12-01T09:00:00Z'), reply('c1-follow-up', '2026-12-01T10:02:00Z')];
      }
      return polls > 2 ? [reply('theirs', '2026-12-01T10:03:00Z')] : [];
    },
    agentCommentIds: () => ['c1-follow-up'],
    deadline: now() + 10 * 60 * 1000,
    pause,
    now,
  });
  assert.equal(found.thread.threadId, 'c2');
  assert.equal(found.reply.id, 'theirs');
});

test('gives up at the deadline, and waits on nothing without a credential', async () => {
  const { now, pause } = clock(0);
  const quiet = await nextReply({
    threads: [thread('c1')],
    credentialFor: () => 'key',
    fetchReplies: async () => [],
    agentCommentIds: () => [],
    deadline: 90 * 1000,
    pause,
    now,
  });
  assert.equal(quiet, null);
  assert.equal(now() >= 90 * 1000, true);

  let fetched = false;
  const unkeyed = await nextReply({
    threads: [thread('c1')],
    credentialFor: () => undefined,
    fetchReplies: async () => {
      fetched = true;
      return [];
    },
    agentCommentIds: () => [],
    deadline: Number.MAX_SAFE_INTEGER,
    pause,
    now,
  });
  assert.equal(unkeyed, null);
  assert.equal(fetched, false);
});

test('a reply continues the turn with Codex block output', () => {
  assert.deepEqual(JSON.parse(continueWith('Sam replied')), { decision: 'block', reason: 'Sam replied' });
});

const runHook = (event, input, stateDir, extraEnv = {}) =>
  new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath, event],
      {
        env: {
          PATH: path.dirname(process.execPath),
          HOME: stateDir,
          REPLY_WAITER_CODEX_MODE: 'stop',
          REPLY_WAITER_STATE_DIR: stateDir,
          LINEAR_API_KEY: '',
          ...extraEnv,
        },
      },
      (error, stdout) => resolve({ code: error ? error.code : 0, stdout }),
    );
    child.stdin.end(JSON.stringify(input));
  });

test('the hook records a posted Linear comment, then says once at stop that the key is missing', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-waiter-'));
  const posted = await runHook(
    'post',
    {
      session_id: 's1',
      tool_name: 'mcp__linear__save_comment',
      tool_input: { issueId: 'ENG-42', body: 'Which?' },
      tool_response: [{ type: 'text', text: JSON.stringify({ id: 'c-9', body: 'Which?', createdAt: new Date().toISOString() }) }],
    },
    stateDir,
  );
  assert.equal(posted.code, 0);
  process.env.REPLY_WAITER_STATE_DIR = stateDir;
  assert.deepEqual(readPending('s1').map(pending => pending.threadId), ['c-9']);

  const first = await runHook('stop', { session_id: 's1', stop_hook_active: false }, stateDir);
  assert.equal(first.code, 0);
  assert.match(JSON.parse(first.stdout).reason, /reply-waiter-linear/);

  const second = await runHook('stop', { session_id: 's1', stop_hook_active: true }, stateDir);
  assert.equal(second.stdout, '');
});

const freshState = () => {
  process.env.REPLY_WAITER_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-waiter-'));
  return process.env.REPLY_WAITER_STATE_DIR;
};

test('Codex follows just the posted Amadan discussion on its original hub and wakes once', async () => {
  const home = freshState();
  const env = {
    HOME: home,
    PATH: home,
    NODE_OPTIONS: '--import=data:text/javascript,globalThis.fetch=null',
    REPLY_WAITER_CODEX_WAIT_SECONDS: '1',
  };
  const now = Math.floor(Date.now() / 1000);
  const posts = [
    { id: 1, created: now - 60, body: 'Older reply' },
    { id: 2, created: now, body: 'My post', agent: { session: 's1' } },
    { id: 3, created: now + 1, body: 'Follow-up', author: 'Sam' },
  ];
  fs.writeFileSync(path.join(home, 'amadan'), `#!/bin/sh
case "$*" in
  hub) echo https://git.example.test ;;
  "auth whoami") echo reader ;;
  "discuss list example/app -branch topic -state all -json") echo '[{"id":7,"last_reply":${now + 1}}]' ;;
  "ci status"*) echo "run @ abc (branch topic): passed" ;;
  "discuss show example/app 7 -json")
    [ "$AMADAN_HUB" = https://git.example.test ] || exit 1
    echo '${JSON.stringify({ discussion: { id: 7 }, posts })}' ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  for (const [cmd, output] of [
    ['amadan discuss reply example/app 7 -body hi', 'Replied to discussion 7.'],
    ['amadan branch review-request example/app topic', 'Review 7 requested on topic — unassigned, any writer can claim it.'],
  ]) {
    const input = { session_id: 's1', tool_name: 'exec_command', tool_input: { cmd }, tool_response: { output } };
    const posted = await runHook('post', input, home, env);
    assert.equal(posted.code, 0);
    if (cmd.startsWith('amadan branch')) {
      const file = fs.readdirSync(home).find(name => name.startsWith('watch-s1-amadan-'));
      const watch = JSON.parse(fs.readFileSync(path.join(home, file)));
      assert.equal(watch.thread.discussion, '7');
      assert.equal(watch.thread.branch, 'topic');
      assert.equal(watch.session, 's1');
    } else {
      assert.equal(readPending('s1')[0].discussion, '7');
    }
    const result = await runHook('stop', { session_id: 's1' }, home, env);
    assert.equal(result.code, 0);
    assert.match(result.stdout, /Follow-up/);
    assert.match(JSON.parse(result.stdout).reason, /Amadan: Sam replied/);
    assert.ok(readPending('s1').every(pending => pending.answered));
  }
});

const recordingQueue = results => {
  const calls = [];
  return {
    calls,
    runQueue: args => {
      calls.push(args);
      return results[calls.length - 1] ?? { status: 0, stderr: '' };
    },
  };
};

test('queue mode defaults on and respects explicit Stop settings', () => {
  assert.equal(queueMode({}), true);
  assert.equal(queueMode({ REPLY_WAITER_CODEX_MODE: 'stop' }), false);
  assert.equal(queueMode({ REPLY_WAITER_CODEX_MODE: 'block' }), false);
  assert.equal(queueMode({ REPLY_WAITER_CODEX_MODE: 'queue' }), true);
});

test('the queued message targets the exact session and resumes only when asked', () => {
  assert.deepEqual(queueArgs('s-uuid', 'hi', {}), ['queue', '--thread', 's-uuid', '--message', 'hi']);
  assert.deepEqual(queueArgs('s-uuid', 'hi', { REPLY_WAITER_CODEX_RESUME: '1' }).at(-1), '--resume');
});

test('an accepted reply is queued once, names the reply, and keeps the thread for the next one', () => {
  freshState();
  addPending('s1', thread('c1'));
  const queue = recordingQueue([]);
  assert.equal(deliverReply({ sessionId: 's1', thread: thread('c1'), reply: reply('r1', '2026-12-01T10:05:00Z'), runQueue: queue.runQueue }), 'accepted');
  assert.equal(queue.calls[0][2], 's1');
  assert.match(queue.calls[0][4], /reply r1 on thread c1/);
  assert.deepEqual(readPending('s1').map(pending => [pending.answered, pending.delivered]), [[true, ['r1']]]);

  addPending('s1', thread('c1'));
  assert.equal(deliverReply({ sessionId: 's1', thread: thread('c1'), reply: reply('r1', '2026-12-01T10:05:00Z'), runQueue: queue.runQueue }), 'already-sent');
  assert.equal(queue.calls.length, 1);
  assert.deepEqual(readPending('s1').map(pending => [pending.answered, pending.delivered]), [[true, ['r1']]]);
});

test('a warning after acceptance counts as sent and is never retried', () => {
  const dir = freshState();
  addPending('s1', thread('c1'));
  const queue = recordingQueue([{ status: 0, stderr: 'warning: could not resume, another writer is active' }]);
  const delivery = { sessionId: 's1', thread: thread('c1'), reply: reply('r1', '2026-12-01T10:05:00Z'), runQueue: queue.runQueue };
  assert.equal(deliverReply(delivery), 'accepted');
  assert.equal(deliverReply(delivery), 'already-sent');
  assert.equal(queue.calls.length, 1);
  const sent = JSON.parse(fs.readFileSync(path.join(dir, 'codex-sent-s1.json'), 'utf8'));
  assert.match(sent['linear:c1:r1'].warning, /another writer/);
});

test('a refused queue keeps the thread watched and is tried again', () => {
  freshState();
  addPending('s1', thread('c1'));
  const queue = recordingQueue([{ status: 1, stderr: 'no such session' }, { status: 0, stderr: '' }]);
  const delivery = { sessionId: 's1', thread: thread('c1'), reply: reply('r1', '2026-12-01T10:05:00Z'), runQueue: queue.runQueue };
  assert.equal(deliverReply(delivery), 'failed');
  assert.deepEqual(readPending('s1').map(pending => pending.threadId), ['c1']);
  assert.equal(deliverReply(delivery), 'accepted');
  assert.equal(queue.calls.length, 2);
});

test('one worker per session, and a dead worker\'s lock is taken over', () => {
  freshState();
  assert.equal(claimWorker('s1', process.pid), true);
  assert.equal(claimWorker('s1', process.pid + 1), false);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  freshState();
  assert.equal(claimWorker('s2', dead), true);
  assert.equal(claimWorker('s2', process.pid), true);
});

test('in queue mode the turn end returns at once instead of waiting', async () => {
  const stateDir = freshState();
  addPending('s1', thread('c1', new Date().toISOString()));
  assert.equal(claimWorker('s1', process.pid), true);
  const started = Date.now();
  const stopped = await runHook('stop', { session_id: 's1', stop_hook_active: false }, stateDir, {
    LINEAR_API_KEY: 'key',
    REPLY_WAITER_CODEX_MODE: 'queue',
  });
  assert.equal(stopped.code, 0);
  assert.equal(stopped.stdout, '');
  assert.ok(Date.now() - started < 5000);
});

test('delivering an older reply keeps a newer comment on the same thread watched', () => {
  freshState();
  const older = thread('c1', '2026-12-01T10:00:00Z');
  const newer = { ...thread('c1', '2026-12-01T10:10:00Z'), commentId: 'c1-mine-2' };
  addPending('s1', older);
  addPending('s1', newer);
  const queue = recordingQueue([]);
  assert.equal(deliverReply({ sessionId: 's1', thread: older, reply: reply('r1', '2026-12-01T10:05:00Z'), runQueue: queue.runQueue }), 'accepted');
  assert.deepEqual(readPending('s1').map(pending => pending.commentId), ['c1-mine-2']);
});

test('a second worker cannot claim a chat whose lock appeared after its first look', () => {
  const dir = freshState();
  fs.writeFileSync(path.join(dir, 'codex-worker-s1.pid'), String(process.pid));
  assert.equal(claimWorker('s1', process.pid + 1), false);
  assert.equal(fs.readFileSync(path.join(dir, 'codex-worker-s1.pid'), 'utf8'), String(process.pid));
});

test('two claims racing for a dead worker\'s lock leave exactly one owner', () => {
  const dir = freshState();
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  fs.writeFileSync(path.join(dir, 'codex-worker-s1.pid'), String(dead));
  const first = claimWorker('s1', process.pid);
  const second = claimWorker('s1', process.ppid);
  assert.deepEqual([first, second], [true, false]);
});

test('eight workers started at once for one chat leave exactly one owner', async () => {
  const dir = freshState();
  const moduleUrl = new URL('../codex-reply-waiter.mjs', import.meta.url).href;
  const claimer = `const { claimWorker } = await import(${JSON.stringify(moduleUrl)});
    process.stdout.write(String(claimWorker('s1')));
    await new Promise(resolve => setTimeout(resolve, 800));`;
  const claims = await Promise.all(
    Array.from({ length: 8 }, () =>
      new Promise(resolve =>
        execFile(
          process.execPath,
          ['--input-type=module', '-e', claimer],
          { env: { ...process.env, REPLY_WAITER_STATE_DIR: dir } },
          (_error, stdout) => resolve(stdout),
        ),
      ),
    ),
  );
  assert.equal(claims.filter(claim => claim === 'true').length, 1);
});

test('Codex queues the first answer and its correction together exactly once', async () => {
  freshState();
  addPending('s1', thread('c1'));
  const queue = recordingQueue([]);
  const found = await nextReply({
    threads: readPending('s1'),
    credentialFor: () => 'key',
    fetchReplies: async () => [reply('correction', '2026-12-01T10:02:00Z', 'Lee'), reply('yes', '2026-12-01T10:01:00Z')],
    agentCommentIds: () => [],
    deadline: Number.MAX_SAFE_INTEGER,
  });
  const delivery = { ...found, sessionId: 's1', runQueue: queue.runQueue };
  assert.equal(deliverReply(delivery), 'accepted');
  assert.equal(deliverReply(delivery), 'already-sent');
  assert.equal(queue.calls.length, 1);
  assert.match(queue.calls[0][4], /Sam replied.*reply yes.*Lee: reply correction/s);
});
