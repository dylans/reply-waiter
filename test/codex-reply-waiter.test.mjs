import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  addPending,
  continueWith,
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

const runHook = (event, input, stateDir) =>
  new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath, event],
      {
        env: {
          PATH: path.dirname(process.execPath),
          REPLY_WAITER_STATE_DIR: stateDir,
          LINEAR_API_KEY: '',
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
