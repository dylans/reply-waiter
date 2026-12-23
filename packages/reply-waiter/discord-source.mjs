import fs from 'node:fs';
import { answerError } from './poll-failures.mjs';
import { stateDir } from './watcher-runtime.mjs';
import { stateFiles } from './wake-engine/index.mjs';

const discordApi = 'https://discord.com/api/v10';
const discordEpochMs = 1420070400000n;
const threadChannelTypes = new Set([10, 11, 12]);
const pageSize = 100;
const maxPagesPerPoll = 20;
const maxRateLimitRetries = 5;
const oldPositionMs = 2 * 24 * 60 * 60 * 1000;
const snowflake = /^\d{17,20}$/;

export const discordPostTool = /^mcp__.*discord.*__(?=.*(send|post|reply))(?!.*(schedul|draft|search|read|list|get|fetch|react|delete|edit))/i;
const discordMessagesUrl = /discord(?:app)?\.com\/api(?:\/v\d+)?\/channels\/(\d{17,20})\/messages(?![\w/])/;
const postVerb = /-X\s*POST|--request\s+POST|(?:^|\s)(?:-d|--data(?:-\w+)?|--json|-F|--form)(?:\s|=)|method\s*:\s*['"]POST/i;
export const discordLink = /https:\/\/(?:\w+\.)?discord(?:app)?\.com\/channels\/(\d{17,20}|@me)\/(\d{17,20})\/(\d{17,20})/;

export const isDiscordPostCommand = command => discordMessagesUrl.test(command) && postVerb.test(command);

export const isDiscordMessage = node =>
  snowflake.test(String(node.id ?? '')) &&
  snowflake.test(String(node.channel_id ?? '')) &&
  ('content' in node || 'author' in node);

export const snowflakeTime = id => new Date(Number((BigInt(id) >> 22n) + discordEpochMs)).toISOString();

const laterThan = (a, b) => BigInt(a) > BigInt(b);

const firstString = (...values) => values.find(value => typeof value === 'string' && snowflake.test(value)) ?? null;

export function discordThread({ args = {}, command = '', posted = null, link = null }) {
  const messageId = posted?.id ?? link?.[3] ?? null;
  const channel =
    posted?.channel_id ??
    link?.[2] ??
    discordMessagesUrl.exec(command)?.[1] ??
    firstString(args.thread_id, args.threadId, args.channel_id, args.channelId, args.channel);
  if (!messageId || !channel) {
    return null;
  }
  const guild = posted?.guild_id ?? (link && link[1] !== '@me' ? link[1] : null) ?? firstString(args.guild_id, args.guildId, args.server_id, args.serverId);
  return {
    service: 'discord',
    commentId: messageId,
    threadId: messageId,
    channel,
    authorId: posted?.author?.id ?? null,
    postedAt: posted?.timestamp ?? snowflakeTime(messageId),
    where: link?.[0] ?? (guild ? `https://discord.com/channels/${guild}/${channel}/${messageId}` : `Discord channel ${channel}`),
  };
}

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

const waitSeconds = async response => {
  const body = await response.json().catch(() => ({}));
  const seconds = Number(body.retry_after ?? response.headers?.get?.('retry-after'));
  return Number.isFinite(seconds) && seconds > 0 ? seconds : 1;
};

async function discordGet(url, token, { fetchImpl = fetch, pause = pauseFor } = {}) {
  const authorization = /^Bot\s/i.test(token) ? token : `Bot ${token}`;
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetchImpl(url, {
      headers: { authorization, 'user-agent': 'DiscordBot (https://github.com/dylans/reply-waiter, 1)' },
      signal: AbortSignal.timeout(30 * 1000),
    });
    if (response.status === 429 && attempt < maxRateLimitRetries) {
      await pause((await waitSeconds(response)) * 1000);
      continue;
    }
    if (!response.ok) {
      throw await answerError('Discord', response);
    }
    return response.json();
  }
}

const botIds = new Map();
const channelKinds = new Map();

const remembered = async (cache, key, load) => {
  if (!cache.has(key)) {
    cache.set(key, await load());
  }
  return cache.get(key);
};

export function forgetDiscordCaches() {
  botIds.clear();
  channelKinds.clear();
}

const authorName = author => author?.global_name ?? author?.username ?? 'Someone';

function discordWakeReason(message, { thread, selfIds, inThreadChannel }) {
  if (!message.author || message.author.bot || selfIds.has(message.author.id)) {
    return null;
  }
  if (message.message_reference?.message_id === thread.commentId) {
    return 'replied to your message';
  }
  if ((message.mentions ?? []).some(user => selfIds.has(user.id))) {
    return 'mentioned you';
  }
  return inThreadChannel ? 'wrote in the thread' : null;
}

const asReply = (message, action) => ({
  id: message.id,
  body: message.content ?? '',
  createdAt: message.timestamp ?? snowflakeTime(message.id),
  author: authorName(message.author),
  byApp: false,
  action,
});

const positions = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}.json' });

function forgetOldPositions(files) {
  for (const file of files.filesOf('discord-position')) {
    if (Date.now() - (fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > oldPositionMs) fs.rmSync(file, { force: true });
  }
}

export async function discordReplies(thread, token, fetchImpl = fetch, pause = pauseFor) {
  const get = url => discordGet(url, token, { fetchImpl, pause });
  const botId = await remembered(botIds, token, () => get(`${discordApi}/users/@me`).then(user => user.id ?? null));
  const channelType = await remembered(channelKinds, thread.channel, () => get(`${discordApi}/channels/${thread.channel}`).then(channel => channel.type));
  const context = {
    thread,
    selfIds: new Set([botId, thread.authorId].filter(Boolean)),
    inThreadChannel: threadChannelTypes.has(channelType),
  };
  const files = positions();
  const id = `${thread.channel}-${thread.commentId}`;
  const saved = files.readJson('discord-position', id);
  if (!saved) forgetOldPositions(files);
  const found = saved ?? { after: thread.commentId, replies: [] };
  found.replies = found.replies.filter(reply => !thread.delivered?.includes(reply.id));
  for (let page = 0; page < maxPagesPerPoll; page += 1) {
    const messages = await get(`${discordApi}/channels/${thread.channel}/messages?after=${found.after}&limit=${pageSize}`);
    const oldestFirst = [...messages].sort((a, b) => (laterThan(a.id, b.id) ? 1 : -1));
    for (const message of oldestFirst) {
      const action = discordWakeReason(message, context);
      if (action) {
        found.replies.push(asReply(message, action));
      }
    }
    if (oldestFirst.length > 0) {
      found.after = oldestFirst.at(-1).id;
      files.writeJson('discord-position', id, found);
    }
    if (oldestFirst.length < pageSize) {
      break;
    }
  }
  return found.replies;
}
