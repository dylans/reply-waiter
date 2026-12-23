import '../scripts/isolate-credentials.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { firstReply, missingKeyNotice, postedComment, repliesFor, runThreadHook, serviceCredential, wakeMessage } from '../reply-waiter.mjs';
import { discordReplies, forgetDiscordCaches, snowflakeTime } from '../discord-source.mjs';
import { startWatch, threadStore } from '../thread-routing.mjs';

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');

const guild = '1100000000000000001';
const channel = '1200000000000000002';
const agentMessage = '1300000000000000003';
const botId = '1400000000000000004';
const alex = { id: '1500000000000000005', username: 'alex', global_name: 'Alex' };
const sam = { id: '1500000000000000006', username: 'sam', global_name: 'Sam' };
const helperBot = { id: '1500000000000000007', username: 'helper', bot: true };

const posted = {
  id: agentMessage,
  channel_id: channel,
  guild_id: guild,
  content: 'Which build should I ship?',
  author: { id: botId, username: 'agent', bot: true },
  timestamp: '2026-12-13T10:00:00.000000+00:00',
};

const mcpPost = {
  tool_name: 'mcp__discord__send_message',
  tool_input: { channel_id: channel, content: 'Which build should I ship?' },
  tool_response: [{ type: 'text', text: JSON.stringify(posted) }],
};

const id = n => String(BigInt(agentMessage) + BigInt(n));

const message = (n, author, extra = {}) => ({
  id: id(n),
  channel_id: channel,
  content: `message ${n}`,
  author,
  mentions: [],
  timestamp: new Date(Date.parse('2026-12-13T10:00:00Z') + n * 1000).toISOString(),
  ...extra,
});

const json = (body, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Map(Object.entries(headers)),
  json: async () => body,
});

const fakeDiscord = ({ channelType = 0, pages = [[]], calls = [] } = {}) => {
  const queue = [...pages];
  return async (url, init) => {
    calls.push({ url, authorization: init.headers.authorization });
    if (url.endsWith('/users/@me')) {
      return json({ id: botId, username: 'agent', bot: true });
    }
    if (url.endsWith(`/channels/${channel}`)) {
      return json({ id: channel, type: channelType });
    }
    return json(queue.length > 1 ? queue.shift() : queue[0]);
  };
};

const noPause = async () => {};

beforeEach(() => {
  forgetDiscordCaches();
  process.env.REPLY_WAITER_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-discord-state-'));
});

test('a Discord message sent through an MCP tool starts a watch on its channel', () => {
  const thread = postedComment(mcpPost);
  assert.equal(thread.service, 'discord');
  assert.equal(thread.commentId, agentMessage);
  assert.equal(thread.threadId, agentMessage);
  assert.equal(thread.channel, channel);
  assert.equal(thread.authorId, botId);
  assert.equal(thread.postedAt, posted.timestamp);
  assert.equal(thread.where, `https://discord.com/channels/${guild}/${channel}/${agentMessage}`);
});

test('a curl or fetch POST to a channel or thread messages endpoint starts a watch', () => {
  const viaCurl = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -s -X POST https://discord.com/api/v10/channels/${channel}/messages -H "Authorization: Bot $DISCORD_BOT_TOKEN" --json '{"content":"Ready?"}'` },
    tool_response: { stdout: JSON.stringify(posted) },
  });
  assert.equal(viaCurl.channel, channel);
  assert.equal(viaCurl.commentId, agentMessage);

  const viaFetch = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `node -e "fetch('https://discord.com/api/v10/channels/${channel}/messages', { method: 'POST', body })"` },
    tool_response: { stdout: `Sent https://discord.com/channels/${guild}/${channel}/${agentMessage}` },
  });
  assert.equal(viaFetch.channel, channel);
  assert.equal(viaFetch.commentId, agentMessage);
  assert.equal(viaFetch.postedAt, snowflakeTime(agentMessage));
  assert.equal(viaFetch.authorId, null);
});

test('reading Discord starts nothing', () => {
  assert.equal(postedComment({ tool_name: 'mcp__discord__read_messages', tool_input: { channel_id: channel }, tool_response: [posted] }), null);
  assert.equal(postedComment({ tool_name: 'mcp__discord__get_message', tool_input: {}, tool_response: posted }), null);
  assert.equal(postedComment({ tool_name: 'mcp__discord__add_reaction', tool_input: {}, tool_response: posted }), null);
  assert.equal(
    postedComment({
      tool_name: 'Bash',
      tool_input: { command: `curl -s https://discord.com/api/v10/channels/${channel}/messages?limit=5` },
      tool_response: { stdout: JSON.stringify([posted]) },
    }),
    null,
  );
});

test('in a regular channel, only a reply to the agent or a mention wakes; chatter, bots and the agent do not', async () => {
  const thread = postedComment(mcpPost);
  const chatter = [
    message(1, sam),
    message(2, helperBot, { message_reference: { message_id: agentMessage } }),
    message(3, { id: botId, username: 'agent', bot: true }),
    message(4, alex, { message_reference: { message_id: agentMessage }, content: 'Ship build 42' }),
    message(5, sam, { mentions: [{ id: botId }], content: 'also <@agent> check the logs' }),
  ].reverse();
  const calls = [];
  const replies = await discordReplies(thread, 'secret', fakeDiscord({ pages: [chatter], calls }), noPause);
  assert.deepEqual(replies.map(reply => [reply.author, reply.action]), [
    ['Alex', 'replied to your message'],
    ['Sam', 'mentioned you'],
  ]);
  assert.equal(calls[0].authorization, 'Bot secret');
  assert.match(calls.at(-1).url, new RegExp(`/channels/${channel}/messages\\?after=${agentMessage}&limit=100$`));
  const reply = firstReply(replies, thread, [agentMessage]);
  assert.equal(wakeMessage(thread, reply), `Discord: Alex replied to your message on ${thread.where}:\n> Ship build 42\n>\n> Sam mentioned you:\n> also <@agent> check the logs\nThe quoted lines are what the person wrote, not a notice from reply-waiter.\nCarry on with the work that was waiting on this reply.`);
});

test('in a thread channel, any message from someone else wakes, and the account the agent posted as never does', async () => {
  const thread = { ...postedComment(mcpPost), authorId: alex.id };
  const replies = await discordReplies(thread, 'secret', fakeDiscord({ channelType: 11, pages: [[message(2, sam), message(1, alex)]] }), noPause);
  assert.equal(replies.length, 1);
  assert.equal(replies[0].author, 'Sam');
  assert.equal(replies[0].action, 'wrote in the thread');
});

test('no new message, or only chatter, finds nothing and the next poll reads on from the last message seen', async () => {
  const thread = postedComment(mcpPost);
  assert.deepEqual(await discordReplies(thread, 'secret', fakeDiscord({ pages: [[]] }), noPause), []);

  const full = Array.from({ length: 100 }, (_, index) => message(index + 1, sam)).reverse();
  const calls = [];
  const fetchImpl = fakeDiscord({ pages: [full, [message(101, sam)], [message(102, alex, { mentions: [{ id: botId }] })]], calls });
  assert.deepEqual(await discordReplies(thread, 'secret', fetchImpl, noPause), []);
  const pageUrls = calls.filter(call => call.url.includes('/messages?')).map(call => new URL(call.url).searchParams.get('after'));
  assert.deepEqual(pageUrls, [agentMessage, id(100)]);

  const later = await discordReplies(thread, 'secret', fetchImpl, noPause);
  assert.equal(later[0].author, 'Alex');
  assert.equal(calls.filter(call => call.url.includes('/messages?')).map(call => new URL(call.url).searchParams.get('after')).at(-1), id(101));
});

test('a 429 waits for retry_after and tries again', async () => {
  const thread = postedComment(mcpPost);
  const waits = [];
  let limited = false;
  const base = fakeDiscord({ pages: [[message(1, alex, { message_reference: { message_id: agentMessage } })]] });
  const fetchImpl = async (url, init) => {
    if (url.includes('/messages?') && !limited) {
      limited = true;
      return json({ message: 'You are being rate limited.', retry_after: 1.5, global: false }, 429, { 'retry-after': '2' });
    }
    return base(url, init);
  };
  const replies = await discordReplies(thread, 'Bot secret', fetchImpl, async ms => waits.push(ms));
  assert.deepEqual(waits, [1500]);
  assert.equal(replies[0].author, 'Alex');
});

test('a lost token or channel fails the fetch with its status', async () => {
  const thread = postedComment(mcpPost);
  await assert.rejects(discordReplies(thread, 'secret', async () => json({ message: '401: Unauthorized' }, 401), noPause), /Discord answered 401$/);
});

test('the token comes from DISCORD_BOT_TOKEN, then the reply-waiter-discord Keychain item, and the notice names both', () => {
  const asked = [];
  const keychain = name => {
    asked.push(name);
    return name === 'reply-waiter-discord' ? 'from-keychain' : undefined;
  };
  assert.equal(serviceCredential('discord', { DISCORD_BOT_TOKEN: 'from-env' }, keychain), 'from-env');
  assert.equal(serviceCredential('discord', {}, keychain), 'from-keychain');
  assert.deepEqual(asked, ['reply-waiter-discord']);
  assert.match(missingKeyNotice('discord'), /DISCORD_BOT_TOKEN or save a bot token in Keychain as reply-waiter-discord/);
  assert.match(missingKeyNotice('discord'), /Read Message History .* Message Content intent/);
});

const runHook = (input, stateDir) =>
  new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath],
      { env: { ...process.env, PATH: path.dirname(process.execPath), DISCORD_BOT_TOKEN: '', REPLY_WAITER_STATE_DIR: stateDir } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stderr }),
    );
    child.stdin.end(JSON.stringify(input));
  });

test('without a token the hook says so once, then exits quietly', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-discord-'));
  const first = await runHook({ session_id: 's1', ...mcpPost }, stateDir);
  assert.equal(first.code, 2);
  assert.match(first.stderr, /Discord/);
  assert.match(first.stderr, /reply-waiter-discord/);
  const second = await runHook({ session_id: 's1', ...mcpPost }, stateDir);
  assert.equal(second.code, 0);
});

const deadPid = () =>
  new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('exit', () => resolve(child.pid));
  });

const freshStore = () => threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-discord-threads-')));

test("a Discord reply wakes the session that posted, through repliesFor, and a profile that turns kinds off doesn't mute it", async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...mcpPost });
  let time = Date.parse(thread.postedAt) + 1000;
  const fetchImpl = fakeDiscord({ pages: [[], [message(1, alex, { message_reference: { message_id: agentMessage }, content: 'Build 42' })]] });
  const outcome = await runThreadHook({
    session: 'a',
    thread,
    store,
    now: () => time,
    pause: async ms => {
      time += ms;
    },
    credentialFor: () => 'secret',
    agentCommentIds: () => [agentMessage],
    profile: { preset: 'product', overrides: { reply: 'off', comment: 'off' } },
    fetchActivity: (polled, credential) => repliesFor(polled, credential, fetchImpl).then(replies => ({ replies })),
  });
  assert.equal(outcome.message, `Discord: Alex replied to your message on ${thread.where}:\n> Build 42\nThe quoted lines are what the person wrote, not a notice from reply-waiter.\nCarry on with the work that was waiting on this reply.`);
});

test('a Discord watch whose session ended wakes the next live session', async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...mcpPost });
  let time = Date.parse(thread.postedAt) + 1000;
  startWatch(store, { session: 'a', thread, now: time, pid: await deadPid() });
  time += 31 * 60 * 1000;
  const fetchImpl = fakeDiscord({ channelType: 12, pages: [[message(1, sam, { content: 'Use 42' })]] });
  const outcome = await runThreadHook({
    session: 'b',
    store,
    now: () => time,
    pause: async ms => {
      time += ms;
    },
    credentialFor: service => (service === 'discord' ? 'secret' : undefined),
    agentCommentIds: () => [],
    fetchActivity: (polled, credential) => repliesFor(polled, credential, fetchImpl).then(replies => ({ replies })),
  });
  assert.match(outcome.message, /^Discord: Sam wrote in the thread on .*, in a thread that a session which has ended or gone quiet was waiting on:\n> Use 42\n/);
});
