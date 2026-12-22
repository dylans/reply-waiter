import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  accessToken,
  changeMessage,
  pollWait,
  watchedWait,
  missingKeyNotice,
  keychainSecret,
  serviceCredential,
  missingWakeSignInNotice,
  waitThroughWake,
  wakeTargets,
  firstReply,
  linearReplies,
  notionReplies,
  postedComment,
  repliesFor,
  readAgentComments,
  rememberAgentComment,
  waitForReply,
  wakeMessage,
} from '../reply-waiter.mjs';

const hookPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../reply-waiter.mjs',
);

const linearPost = (comment, args = { issueId: 'ENG-42', body: 'Which?' }) => ({
  session_id: 's1',
  tool_name: 'mcp__claude_ai_Linear__save_comment',
  tool_input: args,
  tool_response: [{ type: 'text', text: JSON.stringify(comment) }],
});

const jsonResponse = (body, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});

test('finds the comment an agent posted on a Linear issue and its thread', () => {
  assert.deepEqual(
    postedComment(
      linearPost({
        id: 'c-1',
        body: 'Which supplier?',
        createdAt: '2026-11-30T10:00:00.000Z',
      }),
    ),
    {
      service: 'linear',
      commentId: 'c-1',
      threadId: 'c-1',
      postedAt: '2026-11-30T10:00:00.000Z',
      where: 'ENG-42',
    },
  );
});

test('watches the parent thread when the agent replied, and skips edits', () => {
  const reply = postedComment(
    linearPost(
      { id: 'c-2', body: 'Following up', createdAt: '2026-11-30T10:00:00Z' },
      { parentId: 'root-1', body: 'Following up' },
    ),
  );
  assert.equal(reply.threadId, 'root-1');
  assert.equal(
    postedComment(linearPost({ id: 'c-3', body: 'x' }, { id: 'c-3', body: 'x' })),
    null,
  );
});

test('finds the Notion discussion from a discussion URL in the result', () => {
  const thread = postedComment({
    session_id: 's1',
    tool_name: 'mcp__plugin_Notion_notion__notion-create-comment',
    tool_input: { page_id: 'page-1', markdown: 'Which venue?' },
    tool_response: [
      {
        type: 'text',
        text: 'Created comment in discussion://1f2a3b4c5d6e7f8091a2b3c4d5e6f708/2f2a3b4c5d6e7f8091a2b3c4d5e6f708/3f2a3b4c5d6e7f8091a2b3c4d5e6f708',
      },
    ],
  });
  assert.equal(thread.service, 'notion');
  assert.equal(thread.threadId, '3f2a3b4c5d6e7f8091a2b3c4d5e6f708');
  assert.equal(thread.blockId, '2f2a3b4c5d6e7f8091a2b3c4d5e6f708');
});

test('ignores other tools', () => {
  assert.equal(
    postedComment({ tool_name: 'mcp__claude_ai_Linear__list_comments' }),
    null,
  );
});

test("takes the earliest newer reply that isn't the agent's or an app's", () => {
  const thread = { postedAt: '2026-11-30T10:00:00Z' };
  const replies = [
    { id: 'root', createdAt: '2026-11-30T09:00:00Z', byApp: false },
    { id: 'agent-2', createdAt: '2026-11-30T10:01:00Z', byApp: false },
    { id: 'bot', createdAt: '2026-11-30T10:02:00Z', byApp: true },
    { id: 'person-late', createdAt: '2026-11-30T10:09:00Z', byApp: false },
    { id: 'person', createdAt: '2026-11-30T10:05:00Z', byApp: false },
  ];
  assert.equal(firstReply(replies, thread, ['agent-2']).id, 'person');
  assert.equal(firstReply(replies.slice(0, 3), thread, ['agent-2']), null);
});

test('reads a Linear thread with the API key and maps authors', async () => {
  const calls = [];
  const replies = await linearReplies({ threadId: 'root-1' }, 'lin_key', async (url, init) => {
    calls.push({ url, init });
    return jsonResponse({
      data: {
        comment: {
          id: 'root-1',
          body: 'Which?',
          createdAt: '2026-11-30T10:00:00Z',
          user: { name: 'Agent Person' },
          children: {
            nodes: [
              {
                id: 'r1',
                body: 'Go with Acme',
                createdAt: '2026-11-30T10:05:00Z',
                user: { name: 'Dana' },
              },
            ],
          },
        },
      },
    });
  });
  assert.equal(calls[0].init.headers.authorization, 'lin_key');
  assert.deepEqual(JSON.parse(calls[0].init.body).variables, { id: 'root-1' });
  assert.deepEqual(replies[1], {
    id: 'r1',
    body: 'Go with Acme',
    createdAt: '2026-11-30T10:05:00Z',
    author: 'Dana',
    byApp: false,
  });
});

test('pages through Notion comments and keeps the one discussion', async () => {
  const pages = [
    {
      results: [
        {
          id: 'n1',
          discussion_id: '3f2a3b4c-5d6e-7f80-91a2-b3c4d5e6f708',
          created_time: '2026-11-30T10:05:00.000Z',
          rich_text: [{ plain_text: 'The ' }, { plain_text: 'barn' }],
        },
      ],
      has_more: true,
      next_cursor: 'next',
    },
    {
      results: [
        {
          id: 'n2',
          discussion_id: 'other',
          created_time: '2026-11-30T10:06:00.000Z',
          rich_text: [],
        },
      ],
      has_more: false,
    },
  ];
  const urls = [];
  const replies = await notionReplies(
    { blockId: 'block-1', threadId: '3f2a3b4c5d6e7f8091a2b3c4d5e6f708' },
    'secret_token',
    async url => {
      urls.push(url);
      return jsonResponse(pages.shift());
    },
  );
  assert.equal(urls.length, 2);
  assert.match(urls[1], /start_cursor=next/);
  assert.deepEqual(
    replies.map(({ id, body }) => ({ id, body })),
    [{ id: 'n1', body: 'The barn' }],
  );
});

test('only a Notion thread sends credentials to Notion', async () => {
  const urls = [];
  const fetch = async url => {
    urls.push(String(url));
    return jsonResponse({ results: [] });
  };
  await assert.rejects(repliesFor({ service: 'unknown' }, 'other', fetch), /Unsupported/);
  assert.deepEqual(urls, []);
  await repliesFor({ service: 'notion', blockId: 'block' }, 'notion', fetch);
  assert.equal(new URL(urls[0]).host, 'api.notion.com');
});

test('keeps polling through errors and stops on a lost token', async () => {
  const thread = { postedAt: '2026-11-30T10:00:00Z' };
  const answers = [
    () => {
      throw new Error('Linear answered 500');
    },
    () => [],
    () => [{ id: 'r1', createdAt: '2026-11-30T10:05:00Z', byApp: false }],
  ];
  const reply = await waitForReply({
    thread,
    fetchReplies: async () => answers.shift()(),
    agentCommentIds: () => [],
    giveUpAt: Date.now() + 60_000,
    pause: async () => {},
  });
  assert.equal(reply.id, 'r1');

  const stopped = await waitForReply({
    thread,
    fetchReplies: async () => {
      throw new Error('Linear answered 401');
    },
    agentCommentIds: () => [],
    giveUpAt: Date.now() + 60_000,
    pause: async () => {},
  });
  assert.equal(stopped, null);
});

test('says who replied, where, and what they said', () => {
  assert.equal(
    wakeMessage(
      { service: 'linear', where: 'ENG-42' },
      { author: 'Dana', body: ' Go with Acme ' },
    ),
    'Linear: Dana replied to your comment on ENG-42:\nGo with Acme\nCarry on with the work that was waiting on this reply.',
  );
});

test('remembers the comments the agent posted in a session', () => {
  process.env.REPLY_WAITER_STATE_DIR = fs.mkdtempSync(
    path.join(os.tmpdir(), 'reply-waiter-'),
  );
  rememberAgentComment('s1', 'c-1');
  rememberAgentComment('s1', 'c-1');
  rememberAgentComment('s1', 'c-2');
  assert.deepEqual(readAgentComments('s1'), ['c-1', 'c-2']);
  assert.deepEqual(readAgentComments('s2'), []);
});

test('the hook records the comment and says once that the key is missing', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-'));
  const code = await new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath],
      {
        env: {
          ...process.env,
          PATH: path.dirname(process.execPath),
          LINEAR_API_KEY: '',
          REPLY_WAITER_STATE_DIR: stateDir,
        },
      },
      error => resolve(error ? error.code : 0),
    );
    child.stdin.end(
      JSON.stringify(
        linearPost({ id: 'c-9', body: 'Which?', createdAt: '2026-11-30T10:00:00Z' }),
      ),
    );
  });
  assert.equal(code, 2);
  process.env.REPLY_WAITER_STATE_DIR = stateDir;
  assert.deepEqual(readAgentComments('s1'), ['c-9']);

  const secondCode = await new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath],
      {
        env: {
          ...process.env,
          PATH: path.dirname(process.execPath),
          LINEAR_API_KEY: '',
          REPLY_WAITER_STATE_DIR: stateDir,
        },
      },
      error => resolve(error ? error.code : 0),
    );
    child.stdin.end(
      JSON.stringify(
        linearPost({ id: 'c-10', body: 'And?', createdAt: '2026-11-30T10:05:00Z' }),
      ),
    );
  });
  assert.equal(secondCode, 0);
});

test('the missing-key notice says what to set', () => {
  assert.match(missingKeyNotice('linear'), /LINEAR_API_KEY or save .* reply-waiter-linear/);
  assert.match(missingKeyNotice('notion'), /NOTION_TOKEN or save .* reply-waiter-notion/);
});

test('asks Wake to watch the Linear parent comment or the Notion discussion', () => {
  assert.deepEqual(wakeTargets({ service: 'linear', threadId: 'c1' }), ['linear:comment:c1']);
  assert.deepEqual(wakeTargets({ service: 'notion', threadId: 'AB-cd-12' }), ['notion:discussion:abcd12']);
});

test('reads the Wake token from cloudflared and gives nothing when it fails', () => {
  const calls = [];
  const token = accessToken('https://wake.example.com', (command, args) => {
    calls.push([command, ...args]);
    return 'eyJ.token.sig\n';
  });
  assert.equal(token, 'eyJ.token.sig');
  assert.deepEqual(calls, [['cloudflared', 'access', 'token', '-app=https://wake.example.com']]);
  assert.equal(accessToken('https://wake.example.com', () => { throw new Error('not signed in'); }), null);
  assert.equal(accessToken('https://wake.example.com', () => 'Please login first\n'), null);
});

const wakeResponse = (status, body) => ({ ok: status < 300, status, json: async () => body });

test("wakes on Wake's change, re-registering past the agent's own reply", async () => {
  const requests = [];
  const answers = [
    wakeResponse(201, { wait_id: 'w1' }),
    wakeResponse(200, { status: 'waiting' }),
    wakeResponse(200, { status: 'fired', change: { item: 'mine', summary: 'my own' } }),
    wakeResponse(201, { wait_id: 'w2' }),
    wakeResponse(200, { status: 'fired', change: { item: 'theirs', summary: 'Use the second one.', at: '2026-11-30T20:00:00Z' } }),
  ];
  const reply = await waitThroughWake({
    thread: { service: 'linear', threadId: 'c1' },
    wakeUrl: 'https://wake.example.com',
    token: 'tok',
    agentCommentIds: () => ['mine'],
    giveUpAt: Date.now() + 60 * 1000,
    fetchImpl: async (url, init = {}) => {
      requests.push([init.method ?? 'GET', url, init.headers['cf-access-token']]);
      return answers.shift();
    },
    pause: async () => {},
  });
  assert.equal(reply.body, 'Use the second one.');
  assert.deepEqual(
    requests.map(([method, url]) => `${method} ${url.replace('https://wake.example.com', '')}`),
    ['POST /api/waits', 'GET /api/waits/w1?timeout=25', 'GET /api/waits/w1?timeout=25', 'POST /api/waits', 'GET /api/waits/w2?timeout=25'],
  );
  assert.ok(requests.every(([, , token]) => token === 'tok'));
});

test('stops waiting through Wake when sign-in lapses or the wait expires', async () => {
  for (const ending of [wakeResponse(401, {}), wakeResponse(200, { status: 'expired' })]) {
    const answers = [wakeResponse(201, { wait_id: 'w1' }), ending];
    const reply = await waitThroughWake({
      thread: { service: 'notion', threadId: 'd1' },
      wakeUrl: 'https://wake.example.com',
      token: 'tok',
      agentCommentIds: () => [],
      giveUpAt: Date.now() + 60 * 1000,
      fetchImpl: async () => answers.shift(),
      pause: async () => {},
    });
    assert.equal(reply, null);
  }
});

test('the Wake sign-in notice names the command', () => {
  assert.match(missingWakeSignInNotice('https://wake.example.com'), /cloudflared access login https:\/\/wake\.example\.com/);
});

test("finds the wait an agent started with Wake's watch tool", () => {
  const input = {
    tool_name: 'mcp__wake__watch',
    tool_response: [{ type: 'text', text: JSON.stringify({ wait_id: 'w9', status: 'waiting', targets: ['github:o/r#1'] }) }],
  };
  assert.deepEqual(watchedWait(input), { waitId: 'w9', targets: ['github:o/r#1'] });
  assert.equal(watchedWait({ tool_name: 'mcp__wake__check', tool_response: [] }), null);
});

test('polls a watched wait until it fires and says what changed', async () => {
  const answers = [
    { ok: true, status: 200, json: async () => ({ status: 'waiting' }) },
    { ok: true, status: 200, json: async () => ({ status: 'fired', change: { source: 'github', kind: 'review.submitted', actor: 'octocat', keys: ['github:o/r#1'], summary: 'Looks good.', url: 'https://github.com/o/r/pull/1' } }) },
  ];
  const change = await pollWait({
    wakeUrl: 'https://wake.example.com',
    token: 'tok',
    waitId: 'w9',
    giveUpAt: Date.now() + 60 * 1000,
    fetchImpl: async () => answers.shift(),
    pause: async () => {},
  });
  assert.equal(
    changeMessage(change),
    'GitHub: review.submitted by octocat on github:o/r#1 (https://github.com/o/r/pull/1):\nLooks good.\nCarry on with the work that was waiting on this.',
  );
});

test('a credential comes from the environment first, then Keychain', () => {
  const keychain = name => ({ 'reply-waiter-linear': 'lin_from_keychain' })[name];
  assert.equal(serviceCredential('linear', { LINEAR_API_KEY: 'lin_from_env' }, keychain), 'lin_from_env');
  assert.equal(serviceCredential('linear', {}, keychain), 'lin_from_keychain');
  assert.equal(serviceCredential('notion', {}, keychain), undefined);
});

test('a missing Keychain item reads as no secret', () => {
  const missing = () => {
    throw new Error('The specified item could not be found in the keychain.');
  };
  assert.equal(keychainSecret('reply-waiter-linear', missing), undefined);
});

test('one wake carries every human reply in order, including a correction after an oversized reply', () => {
  const thread = { service: 'linear', postedAt: '2026-12-01T10:00:00Z', where: 'ENG-42' };
  const post = (id, author, body) => ({ id: String(id), author, body, createdAt: `2026-12-01T10:00:0${id}Z` });
  const replies = [
    post(5, 'Lee', 'Correction, wait'),
    post(4, 'Agent', 'mine'),
    { ...post(3, 'Bot', 'automated'), byApp: true },
    post(2, 'Sam', 'Yes'),
    post(0, 'Sam', 'old'),
  ];
  const wake = () => wakeMessage(thread, firstReply(replies, thread, ['4']));
  assert.match(wake(), /Sam replied.*\nYes\n+Lee: Correction, wait\nCarry on/);
  assert.doesNotMatch(wake(), /mine|automated|old/);
  replies[3].body += '🔵'.repeat(2000);
  const large = wake();
  assert.ok(Buffer.byteLength(large) <= 4096);
  assert.match(large, /Yes🔵.*…\n+Lee: Correction, wait/);
  assert.doesNotMatch(large, /�/);
});

test('a busy thread keeps short corrections and authors visible within the reply budget', () => {
  const thread = { service: 'linear', postedAt: '2026-12-01T10:00:00Z' };
  const replies = Array.from({ length: 100 }, (_, i) => ({
    id: String(i), createdAt: '2026-12-01T10:01:00Z', author: 'Sam', body: `answer ${i}`,
  }));
  replies[0].body = 'Yes'.repeat(3000);
  replies[99] = { ...replies[99], author: 'Lee', body: 'Correction, wait' };
  const message = wakeMessage(thread, firstReply(replies, thread, []));
  assert.ok(Buffer.byteLength(message) <= 4096);
  assert.equal(message.match(/answer \d+/g)?.length, 98);
  assert.match(message, /Lee.*Correction, wait/s);
});

test('an oversized thread flags omissions and retains the latest correction', () => {
  const thread = { service: 'linear', postedAt: '2026-12-01T10:00:00Z' };
  const replies = Array.from({ length: 200 }, (_, i) => ({
    id: String(i), createdAt: '2026-12-01T10:01:00Z', author: 'Sam', body: 'Answer '.repeat(10),
  }));
  replies.at(-1).body = 'Wait!';
  const message = wakeMessage(thread, firstReply(replies, thread, []));
  assert.ok(Buffer.byteLength(message) <= 4096);
  assert.match(message, /Answer.*\[51 omitted\].*Sam: Wait!/s);
});
