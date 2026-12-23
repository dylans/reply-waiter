import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { figmaReplies, firstReply, postedComment, slackReplies, wakeMessage } from '../reply-waiter.mjs';

const respond = body => async () => ({ ok: true, json: async () => body, headers: new Map() });

test('a Figma comment posted through the MCP starts watching its thread', () => {
  const thread = postedComment({
    tool_name: 'mcp__plugin_figma_figma__post_comment',
    tool_input: { fileKey: 'AbCdEfGhIjKl', message: 'Is this the final spacing?' },
    tool_response: { content: [{ type: 'text', text: JSON.stringify({ id: '901', message: 'Is this the final spacing?' }) }] },
  });

  assert.equal(thread.service, 'figma');
  assert.equal(thread.commentId, '901');
  assert.equal(thread.threadId, '901');
  assert.equal(thread.fileKey, 'AbCdEfGhIjKl');
});

test('a Figma reply keeps the thread of the comment it answers, and a curl post is watched too', () => {
  const reply = postedComment({
    tool_name: 'mcp__figma__reply_to_comment',
    tool_input: { file_url: 'https://www.figma.com/design/AbCdEfGhIjKl/Home', comment_id: '901' },
    tool_response: { id: 902, message: 'Updated.', parent_id: '901' },
  });
  assert.equal(reply.threadId, '901');

  const viaCurl = postedComment({
    tool_name: 'Bash',
    tool_input: { command: 'curl -X POST https://api.figma.com/v1/files/AbCdEfGhIjKl/comments -d @c.json' },
    tool_response: { stdout: JSON.stringify({ id: '903', file_key: 'AbCdEfGhIjKl', message: 'Hi' }) },
  });
  assert.equal(viaCurl.fileKey, 'AbCdEfGhIjKl');
});

test('reading Figma comments starts nothing', () => {
  assert.equal(
    postedComment({ tool_name: 'mcp__plugin_figma_figma__get_comments', tool_input: { fileKey: 'AbCdEfGhIjKl' }, tool_response: { id: '1', message: 'x' } }),
    null,
  );
});

test('Figma replies are the thread root and its children only', async () => {
  const thread = { service: 'figma', threadId: '901', fileKey: 'AbCdEfGhIjKl', postedAt: '2026-12-05T05:00:00Z' };
  const replies = await figmaReplies(
    thread,
    'token',
    respond({
      comments: [
        { id: '901', message: 'Is this the final spacing?', created_at: '2026-12-05T05:00:00Z', user: { handle: 'Agent' } },
        { id: '950', message: 'Yes, ship it', parent_id: '901', created_at: '2026-12-05T05:10:00Z', user: { handle: 'Steve' } },
        { id: '960', message: 'Other thread', parent_id: '700', created_at: '2026-12-05T05:11:00Z', user: { handle: 'Jo' } },
      ],
    }),
  );

  const reply = firstReply(replies, thread, ['901']);
  assert.equal(reply.author, 'Steve');
  assert.match(wakeMessage(thread, reply), /^Figma: Steve replied to your comment/);
});

test('a Slack message posted through the MCP or chat.postMessage starts watching its thread', () => {
  const viaMcp = postedComment({
    tool_name: 'mcp__slack__slack_send_message',
    tool_input: { channel_id: 'C0123ABCD', message: 'Can someone confirm?' },
    tool_response: { content: [{ type: 'text', text: 'Sent: https://acme.slack.com/archives/C0123ABCD/p1764910800123456' }] },
  });
  assert.equal(viaMcp.service, 'slack');
  assert.equal(viaMcp.channel, 'C0123ABCD');
  assert.equal(viaMcp.threadId, '1764910800.123456');

  const inThread = postedComment({
    tool_name: 'Bash',
    tool_input: { command: 'curl -s https://slack.com/api/chat.postMessage -d channel=C0123ABCD' },
    tool_response: { stdout: JSON.stringify({ ok: true, channel: 'C0123ABCD', ts: '1764910900.000200', message: { thread_ts: '1764910800.123456' } }) },
  });
  assert.equal(inThread.commentId, '1764910900.000200');
  assert.equal(inThread.threadId, '1764910800.123456');
});

test('Slack read and search tools start nothing', () => {
  const response = { channel: 'C0123ABCD', ts: '1764910800.123456' };
  assert.equal(postedComment({ tool_name: 'mcp__slack__slack_read_thread', tool_input: {}, tool_response: response }), null);
  assert.equal(postedComment({ tool_name: 'mcp__slack__slack_schedule_message', tool_input: {}, tool_response: response }), null);
});

test('Slack replies skip bots and the agent, and page through the thread', async () => {
  const thread = { service: 'slack', channel: 'C0123ABCD', threadId: '1764910800.123456', postedAt: '2025-12-05T04:59:59Z' };
  const pages = [
    { ok: true, messages: [{ ts: '1764910800.123456', user: 'U1', text: 'Can someone confirm?' }], response_metadata: { next_cursor: 'next' } },
    {
      ok: true,
      messages: [
        { ts: '1764910810.000001', bot_id: 'B1', text: 'Reminder bot' },
        { ts: '1764910820.000001', user: 'U2', text: 'Confirmed', user_profile: { real_name: 'Sam' } },
      ],
    },
  ];
  const urls = [];
  const replies = await slackReplies(thread, 'xoxp', async url => {
    urls.push(url);
    return { ok: true, json: async () => pages.shift() };
  });

  assert.equal(urls.length, 2);
  assert.match(urls[1], /cursor=next/);
  const reply = firstReply(replies, thread, ['1764910800.123456']);
  assert.equal(reply.author, 'Sam');
  assert.equal(reply.body, 'Confirmed');
});

test('a Slack error such as a missing scope fails the fetch', async () => {
  const thread = { service: 'slack', channel: 'C1', threadId: '1764910800.123456' };
  await assert.rejects(slackReplies(thread, 'xoxp', respond({ ok: false, error: 'missing_scope' })), /missing_scope/);
});
