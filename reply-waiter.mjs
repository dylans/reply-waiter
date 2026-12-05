#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pollMs = 30 * 1000;
const giveUpAfterMs = 24 * 60 * 60 * 1000;
const linearUrl = 'https://api.linear.app/graphql';
const notionUrl = 'https://api.notion.com/v1/comments';
const notionVersion = '2022-06-28';
const wakeLongPollSeconds = 25;
const gitlabNoteUrl =
  /(https?:\/\/[^\s/]+)\/([^\s]+?)\/-\/(merge_requests|issues)\/(\d+)#note_(\d+)/;
const shellTools = /^(Bash|shell|local_shell|exec_command)$/i;
const wakeRetryMs = 5 * 1000;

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

const commandOf = input => {
  const command = argsOf(input).command ?? argsOf(input).cmd;
  return Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : '';
};

const gitlabComment = input => {
  if (!/\bglab\b/.test(commandOf(input)) || !/\bnote\b/.test(commandOf(input))) {
    return null;
  }
  let match = null;
  visitAll(input.tool_response, node => {
    if (!match && typeof node === 'string') {
      match = gitlabNoteUrl.exec(node);
    }
  });
  if (!match) {
    return null;
  }
  const [url, host, project, kind, iid, noteId] = match;
  return {
    service: 'gitlab',
    commentId: noteId,
    threadId: noteId,
    host,
    project,
    kind,
    iid,
    postedAt: new Date().toISOString(),
    where: url.replace(/#note_\d+$/, ''),
  };
};

export function postedComment(input) {
  const tool = input.tool_name ?? '';
  if (shellTools.test(tool)) {
    return gitlabComment(input);
  }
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

const gitlabNote = (note, discussionId, threadId) => ({
  id: String(note.id),
  body: note.body ?? '',
  createdAt: note.created_at,
  author: note.author?.name ?? note.author?.username ?? 'Someone',
  byApp: Boolean(note.system) || note.author?.bot === true,
  inThread: discussionId === threadId,
});

export async function gitlabReplies(thread, token, fetchImpl = fetch) {
  const replies = [];
  const base = `${thread.host}/api/v4/projects/${encodeURIComponent(thread.project)}/${thread.kind}/${thread.iid}/discussions`;
  let page = '1';
  while (page) {
    const response = await fetchImpl(`${base}?per_page=100&page=${page}`, {
      headers: { 'private-token': token },
      signal: AbortSignal.timeout(30 * 1000),
    });
    if (!response.ok) {
      throw new Error(`GitLab answered ${response.status}`);
    }
    const discussions = await response.json();
    for (const discussion of discussions) {
      const notes = discussion.notes ?? [];
      const ours = notes.some(note => String(note.id) === thread.threadId);
      notes.forEach(note => replies.push(gitlabNote(note, ours ? thread.threadId : null, thread.threadId)));
    }
    page = response.headers.get('x-next-page') || '';
  }
  return replies;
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

export function repliesFor(thread, credential, fetchImpl = fetch) {
  if (thread.service === 'linear') {
    return linearReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'gitlab') {
    return gitlabReplies(thread, credential, fetchImpl);
  }
  return notionReplies(thread, credential, fetchImpl);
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

export function wakeTargets(thread) {
  return thread.service === 'linear'
    ? [`linear:comment:${thread.threadId}`]
    : [`notion:discussion:${thread.threadId.replace(/-/g, '').toLowerCase()}`];
}

export function accessToken(wakeUrl, run = execFileSync) {
  try {
    const token = run('cloudflared', ['access', 'token', `-app=${wakeUrl}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10 * 1000,
    }).trim();
    return token && !/\s/.test(token) ? token : null;
  } catch {
    return null;
  }
}

export async function waitThroughWake({
  thread,
  wakeUrl,
  token,
  agentCommentIds,
  giveUpAt,
  fetchImpl = fetch,
  pause = pauseFor,
}) {
  const headers = { 'cf-access-token': token, 'content-type': 'application/json' };
  const register = async () => {
    const response = await fetchImpl(`${wakeUrl}/api/waits`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        targets: wakeTargets(thread),
        ttl_hours: Math.max((giveUpAt - Date.now()) / 3600000, 0.01),
      }),
      signal: AbortSignal.timeout(30 * 1000),
    });
    if (!response.ok) {
      throw new Error(`Wake answered ${response.status}`);
    }
    return (await response.json()).wait_id;
  };
  let waitId = await register();
  while (Date.now() < giveUpAt) {
    let response;
    try {
      response = await fetchImpl(
        `${wakeUrl}/api/waits/${waitId}?timeout=${wakeLongPollSeconds}`,
        { headers, signal: AbortSignal.timeout((wakeLongPollSeconds + 10) * 1000) },
      );
    } catch {
      await pause(wakeRetryMs);
      continue;
    }
    if ([401, 403, 404].includes(response.status)) {
      return null;
    }
    if (!response.ok) {
      await pause(wakeRetryMs);
      continue;
    }
    const wait = await response.json();
    if (wait.status === 'expired') {
      return null;
    }
    if (wait.status !== 'fired') {
      continue;
    }
    const change = wait.change ?? {};
    if (change.item && agentCommentIds().some(id => sameId(id, change.item))) {
      waitId = await register();
      continue;
    }
    return {
      id: change.item ?? null,
      body: change.summary ?? '',
      createdAt: change.at,
      author: 'Someone',
      byApp: false,
    };
  }
  return null;
}

export function watchedWait(input) {
  const tool = input.tool_name ?? '';
  if (!/wake/i.test(tool) || !/__watch$/.test(tool)) {
    return null;
  }
  let found = null;
  visitAll(input.tool_response, node => {
    if (!found && typeof node === 'object' && typeof node.wait_id === 'string') {
      found = { waitId: node.wait_id, targets: node.targets ?? [] };
    }
  });
  return found;
}

export async function pollWait({ wakeUrl, token, waitId, giveUpAt, fetchImpl = fetch, pause = pauseFor }) {
  const headers = { 'cf-access-token': token };
  while (Date.now() < giveUpAt) {
    let response;
    try {
      response = await fetchImpl(
        `${wakeUrl}/api/waits/${waitId}?timeout=${wakeLongPollSeconds}`,
        { headers, signal: AbortSignal.timeout((wakeLongPollSeconds + 10) * 1000) },
      );
    } catch {
      await pause(wakeRetryMs);
      continue;
    }
    if ([401, 403, 404].includes(response.status)) {
      return null;
    }
    if (!response.ok) {
      await pause(wakeRetryMs);
      continue;
    }
    const wait = await response.json();
    if (wait.status === 'expired') {
      return null;
    }
    if (wait.status === 'fired') {
      return wait.change ?? {};
    }
  }
  return null;
}

const sourceName = { github: 'GitHub', gitlab: 'GitLab', linear: 'Linear', notion: 'Notion' };

export function changeMessage(change) {
  const who = change.actor ? ` by ${change.actor}` : '';
  const where = (change.keys ?? []).join(', ');
  return [
    `${sourceName[change.source] ?? 'Wake'}: ${change.kind ?? 'a change'}${who} on ${where}${change.url ? ` (${change.url})` : ''}:`,
    (change.summary ?? '').trim(),
    'Carry on with the work that was waiting on this.',
  ].filter(Boolean).join('\n');
}

const serviceName = { gitlab: 'GitLab', linear: 'Linear', notion: 'Notion' };

const credentialSource = {
  linear: { env: 'LINEAR_API_KEY', keychain: 'reply-waiter-linear' },
  notion: { env: 'NOTION_TOKEN', keychain: 'reply-waiter-notion' },
  gitlab: { env: 'GITLAB_TOKEN', keychain: 'reply-waiter-gitlab' },
};

export function keychainSecret(service, run = execFileSync) {
  try {
    return run('security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function glabToken(host = 'gitlab.com', run = execFileSync) {
  try {
    return run('glab', ['config', 'get', 'token', '--host', host], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function serviceCredential(
  service,
  env = process.env,
  readKeychain = keychainSecret,
  readGlab = glabToken,
) {
  const source = credentialSource[service];
  return env[source.env] || readKeychain(source.keychain) || (service === 'gitlab' ? readGlab() : undefined);
}

const keyHelp = {
  linear:
    'No Linear key: set LINEAR_API_KEY or save a personal API key in Keychain as reply-waiter-linear',
  notion:
    'No Notion token: set NOTION_TOKEN or save a personal access token in Keychain as reply-waiter-notion',
  gitlab:
    'No GitLab token: sign in with `glab auth login`, set GITLAB_TOKEN, or save a personal access token with read_api in Keychain as reply-waiter-gitlab',
};

export function missingWakeSignInNotice(wakeUrl) {
  return [
    "reply-waiter: replies to your comments won't wake this session.",
    `Sign in to Wake once with \`cloudflared access login ${wakeUrl}\`, then start a new session.`,
    'Tell the person this once, then carry on.',
  ].join('\n');
}

export function missingKeyNotice(service) {
  return [
    `reply-waiter: replies to your ${serviceName[service]} comments won't wake this session.`,
    `${keyHelp[service]}, put it in your shell profile or Claude Code settings, and start a new session.`,
    'Tell the person this once, then carry on.',
  ].join('\n');
}

export function wakeMessage(thread, reply) {
  const where = thread.where ? ` on ${thread.where}` : '';
  const action = reply.inThread === false ? 'commented' : 'replied to your comment';
  return [
    `${serviceName[thread.service]}: ${reply.author} ${action}${where}:`,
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
  const watched = thread ? null : watchedWait(input);
  const wakeAt = process.env.WAKE_URL?.replace(/\/+$/, '');
  if (watched && wakeAt) {
    const token = accessToken(wakeAt);
    if (!token) {
      if (claimOnce(noticeFile(sessionId, 'wake'))) {
        process.stderr.write(missingWakeSignInNotice(wakeAt));
        process.exit(2);
      }
      process.exit(0);
    }
    const change = await pollWait({
      wakeUrl: wakeAt,
      token,
      waitId: watched.waitId,
      giveUpAt: Date.now() + giveUpAfterMs,
    }).catch(() => null);
    if (change) {
      process.stderr.write(`${changeMessage(change)}\n`);
      process.exit(2);
    }
    process.exit(0);
  }
  if (!thread) {
    process.exit(0);
  }
  rememberAgentComment(sessionId, thread.commentId);
  const wakeUrl = process.env.WAKE_URL?.replace(/\/+$/, '');
  if (wakeUrl && thread.service !== 'gitlab') {
    const token = accessToken(wakeUrl);
    if (!token) {
      if (claimOnce(noticeFile(sessionId, 'wake'))) {
        process.stderr.write(missingWakeSignInNotice(wakeUrl));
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
    const reply = await waitThroughWake({
      thread,
      wakeUrl,
      token,
      agentCommentIds: () => readAgentComments(sessionId),
      giveUpAt: Date.now() + giveUpAfterMs,
    }).catch(() => null);
    fs.rmSync(lock, { force: true });
    if (reply) {
      process.stderr.write(`${wakeMessage(thread, reply)}\n`);
      process.exit(2);
    }
    process.exit(0);
  }
  const credential = serviceCredential(thread.service);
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
    fetchReplies: current => repliesFor(current, credential),
    agentCommentIds: () => readAgentComments(sessionId),
    giveUpAt: Date.now() + giveUpAfterMs,
  });
  fs.rmSync(lock, { force: true });
  if (reply) {
    process.stderr.write(`${wakeMessage(thread, reply)}\n`);
    process.exit(2);
  }
}
