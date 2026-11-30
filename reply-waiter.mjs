#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pollMs = 30 * 1000;
const giveUpAfterMs = 24 * 60 * 60 * 1000;
const linearUrl = 'https://api.linear.app/graphql';
const notionUrl = 'https://api.notion.com/v1/comments';
const notionVersion = '2022-06-28';

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const visitAll = (value, visit) => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const inner =
      trimmed.startsWith('{') || trimmed.startsWith('[')
        ? parsed(trimmed)
        : null;
    if (inner !== null) {
      visitAll(inner, visit);
    } else {
      visit(value);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach(item => visitAll(item, visit));
    return;
  }
  if (value && typeof value === 'object') {
    visit(value);
    Object.values(value).forEach(item => visitAll(item, visit));
  }
};

const argsOf = input =>
  typeof input.tool_input === 'string'
    ? (parsed(input.tool_input) ?? {})
    : (input.tool_input ?? {});

const linearComment = input => {
  const args = argsOf(input);
  if (args.id) {
    return null;
  }
  let comment = null;
  visitAll(input.tool_response, node => {
    if (
      !comment &&
      typeof node === 'object' &&
      typeof node.id === 'string' &&
      typeof node.body === 'string'
    ) {
      comment = node;
    }
  });
  if (!comment) {
    return null;
  }
  return {
    service: 'linear',
    commentId: comment.id,
    threadId:
      args.parentId ?? comment.parentId ?? comment.parent?.id ?? comment.id,
    postedAt: comment.createdAt ?? new Date().toISOString(),
    where:
      args.issueId ??
      args.projectId ??
      args.documentId ??
      args.initiativeId ??
      null,
  };
};

const discussionPattern =
  /discussion:\/\/([0-9a-f-]{32,36})\/([0-9a-f-]{32,36})\/([0-9a-f-]{32,36})/i;

const notionComment = input => {
  const args = argsOf(input);
  if (!args.page_id) {
    return null;
  }
  let commentId = null;
  let discussion = discussionPattern.exec(args.discussion_id ?? '');
  let discussionId = discussion ? null : (args.discussion_id ?? null);
  visitAll(input.tool_response, node => {
    if (typeof node === 'string') {
      discussion ??= discussionPattern.exec(node);
      return;
    }
    if (
      !commentId &&
      typeof node.id === 'string' &&
      (node.object === 'comment' || 'discussion_id' in node)
    ) {
      commentId = node.id;
    }
    if (!discussionId && typeof node.discussion_id === 'string') {
      discussionId = node.discussion_id;
    }
  });
  const [, , blockId, urlDiscussionId] = discussion ?? [];
  const threadId = urlDiscussionId ?? discussionId;
  if (!threadId) {
    return null;
  }
  return {
    service: 'notion',
    commentId,
    threadId,
    blockId: blockId ?? args.page_id,
    postedAt: new Date().toISOString(),
    where: args.page_id,
  };
};

export function postedComment(input) {
  const tool = input.tool_name ?? '';
  if (/linear/i.test(tool) && /__save_comment$/.test(tool)) {
    return linearComment(input);
  }
  if (/notion/i.test(tool) && /__notion-create-comment$/.test(tool)) {
    return notionComment(input);
  }
  return null;
}

const sameId = (a, b) =>
  a.replace(/-/g, '').toLowerCase() === b.replace(/-/g, '').toLowerCase();

const linearNode = node => ({
  id: node.id,
  body: node.body ?? '',
  createdAt: node.createdAt,
  author: node.user?.name ?? node.botActor?.name ?? 'Someone',
  byApp: Boolean(node.botActor),
});

export async function linearReplies(thread, apiKey, fetchImpl = fetch) {
  const fields = 'id body createdAt user { name } botActor { name }';
  const response = await fetchImpl(linearUrl, {
    method: 'POST',
    headers: { authorization: apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      query: `query ReplyWaiterThread($id: String!) { comment(id: $id) { ${fields} children(first: 100) { nodes { ${fields} } } } }`,
      variables: { id: thread.threadId },
    }),
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw new Error(`Linear answered ${response.status}`);
  }
  const root = (await response.json()).data?.comment;
  if (!root) {
    return [];
  }
  return [root, ...(root.children?.nodes ?? [])].map(linearNode);
}

const plainText = richText =>
  (richText ?? []).map(part => part.plain_text ?? '').join('');

export async function notionReplies(thread, token, fetchImpl = fetch) {
  const replies = [];
  let cursor;
  do {
    const query = new URLSearchParams({
      block_id: thread.blockId,
      page_size: '100',
    });
    if (cursor) {
      query.set('start_cursor', cursor);
    }
    const response = await fetchImpl(`${notionUrl}?${query}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'notion-version': notionVersion,
      },
      signal: AbortSignal.timeout(30 * 1000),
    });
    if (!response.ok) {
      throw new Error(`Notion answered ${response.status}`);
    }
    const page = await response.json();
    for (const comment of page.results ?? []) {
      if (sameId(comment.discussion_id ?? '', thread.threadId)) {
        replies.push({
          id: comment.id,
          body: plainText(comment.rich_text),
          createdAt: comment.created_time,
          author: 'Someone',
          byApp: comment.display_name?.type === 'integration',
        });
      }
    }
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return replies;
}

export function firstReply(replies, thread, agentCommentIds) {
  const postedAt = Date.parse(thread.postedAt);
  return (
    replies
      .filter(
        reply =>
          !reply.byApp &&
          Date.parse(reply.createdAt) > postedAt &&
          !agentCommentIds.some(id => sameId(id, reply.id)),
      )
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))[0] ??
    null
  );
}

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitForReply({
  thread,
  fetchReplies,
  agentCommentIds,
  giveUpAt,
  pause = pauseFor,
}) {
  while (Date.now() < giveUpAt) {
    try {
      const reply = firstReply(
        await fetchReplies(thread),
        thread,
        agentCommentIds(),
      );
      if (reply) {
        return reply;
      }
    } catch (error) {
      if (/ 40[134]$/.test(error.message)) {
        return null;
      }
    }
    await pause(pollMs);
  }
  return null;
}

const serviceName = { linear: 'Linear', notion: 'Notion' };

const keyHelp = {
  linear:
    'LINEAR_API_KEY is not set. Make a personal API key in Linear (Settings → Security & access)',
  notion:
    'NOTION_TOKEN is not set. Make an internal integration with "Read comments" at notion.so/my-integrations and add it to the page',
};

export function missingKeyNotice(service) {
  return [
    `reply-waiter: replies to your ${serviceName[service]} comments won't wake this session.`,
    `${keyHelp[service]}, put it in your shell profile or Claude Code settings, and start a new session.`,
    'Tell the person this once, then carry on.',
  ].join('\n');
}

export function wakeMessage(thread, reply) {
  const where = thread.where ? ` on ${thread.where}` : '';
  return [
    `${serviceName[thread.service]}: ${reply.author} replied to your comment${where}:`,
    reply.body.trim(),
    'Carry on with the work that was waiting on this reply.',
  ].join('\n');
}

const stateDir = () =>
  process.env.REPLY_WAITER_STATE_DIR ??
  path.join(os.homedir(), '.cache', 'reply-waiter');

const safe = value => String(value).replace(/[^\w-]/g, '_');

const sessionFile = sessionId =>
  path.join(stateDir(), `session-${safe(sessionId)}.json`);

export function rememberAgentComment(sessionId, commentId) {
  if (!commentId) {
    return;
  }
  fs.mkdirSync(stateDir(), { recursive: true });
  const ids = readAgentComments(sessionId);
  if (!ids.includes(commentId)) {
    fs.writeFileSync(
      sessionFile(sessionId),
      JSON.stringify([...ids, commentId].slice(-500)),
    );
  }
}

export function readAgentComments(sessionId) {
  try {
    const ids = JSON.parse(fs.readFileSync(sessionFile(sessionId), 'utf8'));
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

const isRunning = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const claim = lock => {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    const holder = Number(fs.readFileSync(lock, 'utf8'));
    if (holder && holder !== process.pid && isRunning(holder)) {
      return false;
    }
    fs.writeFileSync(lock, String(process.pid));
    return true;
  }
};

const noticeFile = (sessionId, service) =>
  path.join(stateDir(), `notice-${safe(sessionId)}-${service}`);

const claimOnce = file => {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, new Date().toISOString(), { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
};

const readStdin = () => parsed(fs.readFileSync(0, 'utf8') || '{}') ?? {};

if (import.meta.url === `file://${process.argv[1]}`) {
  const input = readStdin();
  if (process.env.REPLY_WAITER_LOG) {
    fs.appendFileSync(process.env.REPLY_WAITER_LOG, `${JSON.stringify(input)}\n`);
  }
  const thread = postedComment(input);
  const sessionId = input.session_id ?? 'session';
  if (!thread) {
    process.exit(0);
  }
  rememberAgentComment(sessionId, thread.commentId);
  const credential =
    thread.service === 'linear'
      ? process.env.LINEAR_API_KEY
      : process.env.NOTION_TOKEN;
  if (!credential) {
    if (claimOnce(noticeFile(sessionId, thread.service))) {
      process.stderr.write(missingKeyNotice(thread.service));
      process.exit(2);
    }
    process.exit(0);
  }
  const lock = path.join(
    stateDir(),
    `wait-${safe(sessionId)}-${thread.service}-${safe(thread.threadId)}.lock`,
  );
  if (!claim(lock)) {
    process.exit(0);
  }
  const reply = await waitForReply({
    thread,
    fetchReplies: current =>
      thread.service === 'linear'
        ? linearReplies(current, credential)
        : notionReplies(current, credential),
    agentCommentIds: () => readAgentComments(sessionId),
    giveUpAt: Date.now() + giveUpAfterMs,
  });
  fs.rmSync(lock, { force: true });
  if (reply) {
    process.stderr.write(`${wakeMessage(thread, reply)}\n`);
    process.exit(2);
  }
}
