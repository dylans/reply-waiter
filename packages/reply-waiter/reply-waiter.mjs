#!/usr/bin/env node
import { hintFolder } from './agents.mjs';
import { proxyCredential, providerFetch, proxyEnabled } from './proxy-client.mjs';
import { setTimeout as pauseFor } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { recordUsage, registerSession, usageRouter } from './usage-routing.mjs';
import { rememberOwner } from './watcher-ownership.mjs';
import { agent, stateDir, giveUpAfterMs, hookFeatures, watches, codexPoll, schedulePoll } from './watcher-runtime.mjs';
import { textAlert, wakeGate } from './wake-gate.mjs';
import { afterSnooze, kindsFrom } from './snooze.mjs';
import { argsOf, commandOf, shellTools, visitAll } from './hook-input.mjs';
import {
  adoptWatches, branchOwner, endWatch, letGo, markDelivered, markSeen, nextThreadEvent, queueBatch, queueDelivery, startWatch,
  takeOverdue, threadStore,
} from './thread-routing.mjs';
import { modeFor, runMute, readProfile, recordOff } from './presets.mjs';
import { oneLine, outsideNote, plainLines, quoted } from './outside-text.mjs';
import { answerError, countFailure, signInRefused, tellOnceADay } from './poll-failures.mjs';
import { gitlabCredential, gitlabFetch, glabToken, trustsGitlab } from './gitlab-fetch.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { recordThreadPoll } from './watcher-health.mjs';
import { atlassianComment, atlassianCredential, atlassianService, confluenceReplies, jiraReplies } from './atlassian.mjs';
import { driveCommentCommand, driveCommentFromCommand, driveCommentFromTool, driveCommentTool, driveReplies, driveScopeNotice, driveSignInCurrent } from './drive-comments.mjs';
import { discordLink, discordPostTool, discordReplies, discordThread, isDiscordMessage, isDiscordPostCommand } from './discord-source.mjs';
import { microsoftPost, microsoftServices } from './microsoft-graph.mjs';
import { fingerprint } from './amadan-adapter.mjs';
import { amadanInbox, amadanActivity, amadanCiKey, amadanEvents, amadanPost, amadanProblem, amadanServices, amadanThreadProblem, sharedLists } from './amadan-source.mjs';
import { ageOf, unreadAfterMs, claimDecision, digestSummary, exitWhenCodeChanges, isMainModule, readHookInput, stateFiles, turnedGreen, withFileLock } from './wake-engine/index.mjs';

const pollMs = 30 * 1000;
const linearUrl = 'https://api.linear.app/graphql';
const notionUrl = 'https://api.notion.com/v1/comments';
const notionVersion = '2022-06-28';
const wakeLongPollSeconds = 25;
const gitlabNoteUrl =
  /(https?:\/\/[^\s/]+)\/([^\s]+?)\/-\/(merge_requests|issues)\/(\d+)#note_(\d+)/g;
const figmaUrl = 'https://api.figma.com/v1/files';
const figmaFileKey = /figma\.com\/(?:v1\/files|design|file|board|proto|slides)\/([A-Za-z0-9]{10,})/;
const figmaPostTool = /^mcp__.*figma.*__(?=.*comment)(?!.*(get|list|read|delete|reaction))/i;
const figmaPostCommand = /api\.figma\.com\/v1\/files\/[A-Za-z0-9]+\/comments/;
const slackPostTool = /^mcp__.*slack.*__(?=.*(send|post|reply))(?!.*(schedul|draft|search|read|list|get|react))/i;
const slackPostCommand = /slack\.com\/api\/chat\.postMessage/;
const slackPermalink =
  /https:\/\/[\w.-]+\.slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?:\?[^\s"']*?thread_ts=(\d+\.\d+))?/;
const slackTs = /^\d{10}\.\d{6}$/;
const gmailSendTool = /^mcp__.*gmail.*__(?=.*(send|reply))(?!.*(draft|search|read|get|list|label))/i;
const calendarCreateTool = /^mcp__.*calendar.*__create_event$/i;
const googleTokenUrl = 'https://oauth2.googleapis.com/token';
const wakeRetryMs = 5 * 1000;
const wakeRegisterAttempts = 3;
const wakeMaxFailures = 12;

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

const gitlabComment = input => {
  if (!/\bglab\b/.test(commandOf(input)) || !/\bnote\b/.test(commandOf(input))) {
    return null;
  }
  const links = [];
  visitAll(input.tool_response, node => {
    if (typeof node === 'string') {
      links.push(...node.matchAll(gitlabNoteUrl));
    }
  });
  if (links.length === 0) {
    return null;
  }
  const known = links.find(link => trustsGitlab(link[1]));
  const [url, host, project, kind, iid, noteId] = known ?? links[0];
  return {
    service: 'gitlab',
    commentId: noteId,
    threadId: noteId,
    host: known ? host : null,
    project,
    kind,
    iid,
    postedAt: new Date().toISOString(),
    where: url.replace(/#note_\d+$/, ''),
  };
};

const firstObject = (value, matches) => {
  let found = null;
  visitAll(value, node => {
    if (!found && node && typeof node === 'object' && !Array.isArray(node) && matches(node)) {
      found = node;
    }
  });
  return found;
};

const firstMatch = (values, pattern) => {
  let match = null;
  values.forEach(value =>
    visitAll(value, node => {
      if (!match && typeof node === 'string') {
        match = pattern.exec(node);
      }
    }),
  );
  return match;
};

const figmaComment = input => {
  const args = argsOf(input);
  const comment = firstObject(
    input.tool_response,
    node => (typeof node.id === 'string' || typeof node.id === 'number') && typeof node.message === 'string',
  );
  if (!comment) {
    return null;
  }
  const fileKey =
    comment.file_key ??
    args.file_key ??
    args.fileKey ??
    firstMatch([args, commandOf(input)], figmaFileKey)?.[1];
  if (!fileKey) {
    return null;
  }
  const commentId = String(comment.id);
  return {
    service: 'figma',
    commentId,
    threadId: String(comment.parent_id || args.comment_id || args.commentId || args.parent_id || args.parentId || commentId),
    fileKey,
    postedAt: new Date().toISOString(),
    where: `https://www.figma.com/design/${fileKey}`,
  };
};

const slackComment = input => {
  const args = argsOf(input);
  const posted = firstObject(
    input.tool_response,
    node => typeof node.channel === 'string' && slackTs.test(String(node.ts ?? '')),
  );
  const link = firstMatch([input.tool_response], slackPermalink);
  const channel = posted?.channel ?? link?.[1];
  const ts = posted?.ts ?? (link ? `${link[2]}.${link[3]}` : null);
  if (!channel || !ts) {
    return null;
  }
  const threadTs = args.thread_ts ?? args.threadTs ?? posted?.message?.thread_ts ?? link?.[4] ?? ts;
  return {
    service: 'slack',
    commentId: ts,
    threadId: String(threadTs),
    channel,
    postedAt: new Date(Number(ts) * 1000 - 1000).toISOString(),
    where: link?.[0] ?? `Slack channel ${channel}`,
  };
};

const discordComment = input =>
  discordThread({
    args: argsOf(input),
    command: commandOf(input),
    posted: firstObject(input.tool_response, isDiscordMessage),
    link: firstMatch([input.tool_response], discordLink),
  });

const gmailMessage = input => {
  const sent = firstObject(
    input.tool_response,
    node => typeof node.threadId === 'string' && typeof node.id === 'string',
  );
  if (!sent) {
    return null;
  }
  return {
    service: 'gmail',
    commentId: sent.id,
    threadId: sent.threadId,
    postedAt: new Date(Date.now() - 1000).toISOString(),
    where: `https://mail.google.com/mail/u/0/#all/${sent.threadId}`,
  };
};

const calendarInvite = input => {
  const args = argsOf(input);
  const event = firstObject(
    input.tool_response,
    node => typeof node.id === 'string' && ('attendees' in node || 'htmlLink' in node || 'summary' in node),
  );
  const invited = (event?.attendees ?? args.attendees ?? args.attendeeEmails ?? []).length;
  if (!event || invited === 0) {
    return null;
  }
  return {
    service: 'calendar',
    commentId: event.id,
    threadId: event.id,
    calendarId: args.calendarId ?? 'primary',
    postedAt: new Date(Date.now() - 1000).toISOString(),
    where: event.htmlLink ?? event.summary ?? args.summary ?? 'your invite',
  };
};

export function postedComment(input, follows = () => true) {
  const thread = parseComment(input, follows);
  return thread && follows(thread.service) ? thread : null;
}

function parseComment(input, follows) {
  const tool = input.tool_name ?? '';
  if (atlassianService(input)) {
    return atlassianComment(input);
  }
  const microsoft = microsoftPost({ tool, shell: shellTools.test(tool), command: commandOf(input), args: argsOf(input), response: input.tool_response });
  if (microsoft) {
    return microsoft;
  }
  if (shellTools.test(tool)) {
    const command = commandOf(input);
    if (figmaPostCommand.test(command)) {
      return figmaComment(input);
    }
    if (slackPostCommand.test(command)) {
      return slackComment(input);
    }
    if (driveCommentCommand.test(command)) {
      return driveCommentFromCommand(input);
    }
    if (isDiscordPostCommand(command)) {
      return discordComment(input);
    }
    const amadan = follows('amadan') && amadanPost({ command, output: input.tool_response, session: input.session_id, cwd: input.cwd });
    if (amadan) {
      return amadan;
    }
    return gitlabComment(input);
  }
  if (figmaPostTool.test(tool)) {
    return figmaComment(input);
  }
  if (slackPostTool.test(tool)) {
    return slackComment(input);
  }
  if (discordPostTool.test(tool)) {
    return discordComment(input);
  }
  if (gmailSendTool.test(tool)) {
    return gmailMessage(input);
  }
  if (calendarCreateTool.test(tool)) {
    return calendarInvite(input);
  }
  if (/linear/i.test(tool) && /__save_comment$/.test(tool)) {
    return linearComment(input);
  }
  if (/notion/i.test(tool) && /__notion-create-comment$/.test(tool)) {
    return notionComment(input);
  }
  if (driveCommentTool.test(tool)) {
    return driveCommentFromTool(input);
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
  const response = await providerFetch(apiKey, fetchImpl)(linearUrl, {
    method: 'POST',
    headers: { authorization: apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      query: `query ReplyWaiterThread($id: String!) { comment(id: $id) { ${fields} children(first: 100) { nodes { ${fields} } } } }`,
      variables: { id: thread.threadId },
    }),
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('Linear', response);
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

const gitlabProject = thread => `${thread.host}/api/v4/projects/${encodeURIComponent(thread.project)}`;

export { gitlabFetch };

export async function gitlabDiscussions(thread, token, fetchImpl = fetch) {
  const replies = [];
  const discussions = [];
  const base = `${gitlabProject(thread)}/${thread.kind}/${thread.iid}/discussions`;
  let page = '1';
  while (page) {
    const response = await gitlabFetch(`${base}?per_page=100&page=${page}`, token, fetchImpl);
    if (!response.ok) {
      throw await answerError('GitLab', response);
    }
    for (const discussion of await response.json()) {
      const notes = discussion.notes ?? [];
      const ours = notes.some(note => String(note.id) === thread.threadId);
      notes.forEach(note => replies.push(gitlabNote(note, ours ? thread.threadId : null, thread.threadId)));
      const resolvable = notes.filter(note => note.resolvable);
      if (resolvable.length > 0) {
        discussions.push({
          id: String(discussion.id),
          ours,
          resolved: resolvable.every(note => note.resolved),
          resolvedBy: resolvable.find(note => note.resolved_by)?.resolved_by?.name ?? null,
        });
      }
    }
    page = response.headers.get('x-next-page') || '';
  }
  return { replies, discussions };
}

export async function gitlabReplies(thread, token, fetchImpl = fetch) {
  return (await gitlabDiscussions(thread, token, fetchImpl)).replies;
}

const gitlabGet = async (url, token, fetchImpl) => {
  const response = await gitlabFetch(url, token, fetchImpl);
  if (!response.ok) {
    throw await answerError('GitLab', response);
  }
  return response.json();
};

const gitlabLogins = new Map();

const gitlabLogin = async (host, token, fetchImpl) => {
  const key = `${host} ${token}`;
  if (!gitlabLogins.has(key)) {
    const user = await gitlabGet(`${host}/api/v4/user`, token, fetchImpl).catch(() => null);
    if (!user) {
      return null;
    }
    gitlabLogins.set(key, user.username ?? null);
  }
  return gitlabLogins.get(key);
};

export async function gitlabActivity(thread, token, fetchImpl = fetch) {
  const { replies, discussions } = await gitlabDiscussions(thread, token, fetchImpl);
  if (thread.kind !== 'merge_requests') {
    return { replies, discussions, own: false, pipeline: null };
  }
  const login = await gitlabLogin(thread.host, token, fetchImpl);
  const request = await gitlabGet(`${gitlabProject(thread)}/merge_requests/${thread.iid}`, token, fetchImpl).catch(() => null);
  return {
    replies,
    discussions,
    own: Boolean(login) && request?.author?.username === login,
    pipeline: request?.head_pipeline ? { head: request.sha ?? request.head_pipeline.sha, status: request.head_pipeline.status } : null,
  };
}

const pipelineRunning = new Set(['created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled']);

export function gitlabEvents({ activity, seenDiscussions, ciSeen }) {
  const events = [];
  const watched = (activity.discussions ?? []).filter(discussion => activity.own || discussion.ours);
  if (seenDiscussions) {
    for (const discussion of watched) {
      if (discussion.id in seenDiscussions && seenDiscussions[discussion.id] !== discussion.resolved) {
        const state = discussion.resolved ? 'resolved' : 'unresolved';
        const by = discussion.resolved && discussion.resolvedBy ? ` by ${discussion.resolvedBy}` : '';
        events.push({ kind: 'thread', id: `thread:${discussion.id}:${state}`, text: `a discussion was ${state}${by}` });
      }
    }
  }
  let ci = ciSeen ?? null;
  if (activity.own && activity.pipeline?.head) {
    const { head, status } = activity.pipeline;
    const green = turnedGreen(ciSeen, { head, failing: status === 'failed', pending: pipelineRunning.has(status), passed: status === 'success' });
    ci = green.next;
    if (green.report) {
      events.push({ kind: 'green', id: `green:${head}`, head, text: 'the pipeline passed after a failing or pending run' });
    }
  }
  return { events, discussions: Object.fromEntries(watched.map(discussion => [discussion.id, discussion.resolved])), ci };
}

export async function figmaReplies(thread, token, fetchImpl = fetch) {
  const response = await providerFetch(token, fetchImpl)(`${figmaUrl}/${thread.fileKey}/comments`, {
    headers: { 'x-figma-token': token },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('Figma', response);
  }
  const { comments = [] } = await response.json();
  return comments
    .filter(comment => String(comment.id) === thread.threadId || String(comment.parent_id) === thread.threadId)
    .map(comment => ({
      id: String(comment.id),
      body: comment.message ?? '',
      createdAt: comment.created_at,
      author: comment.user?.handle ?? 'Someone',
      byApp: false,
    }));
}

const slackMessage = message => ({
  id: message.ts,
  body: message.text ?? '',
  createdAt: new Date(Number(message.ts) * 1000).toISOString(),
  author: message.user_profile?.real_name ?? (message.user ? `Slack user ${message.user}` : 'Someone'),
  byApp: Boolean(message.bot_id) || message.subtype === 'bot_message',
});

export async function slackReplies(thread, token, fetchImpl = fetch) {
  const replies = [];
  let cursor = '';
  do {
    const query = new URLSearchParams({ channel: thread.channel, ts: thread.threadId, limit: '200' });
    if (cursor) {
      query.set('cursor', cursor);
    }
    const response = await providerFetch(token, fetchImpl)(`https://slack.com/api/conversations.replies?${query}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30 * 1000),
    });
    const page = response.ok ? await response.json() : { ok: false, error: response.status };
    if (!page.ok) {
      throw new Error(`Slack answered ${page.error}`);
    }
    replies.push(...(page.messages ?? []).map(slackMessage));
    cursor = page.response_metadata?.next_cursor ?? '';
  } while (cursor);
  return replies;
}

async function googleAccessToken(credential, fetchImpl = fetch) {
  const { client_id, client_secret, refresh_token } = JSON.parse(credential);
  const response = await fetchImpl(googleTokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('Google sign-in', response);
  }
  return (await response.json()).access_token;
}

const googleGet = async (url, credential, fetchImpl) => {
  const token = credential?.provider ? undefined : await googleAccessToken(credential, fetchImpl);
  const response = await providerFetch(credential, fetchImpl)(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('Google', response);
  }
  return response.json();
};

const headerValue = (message, name) =>
  message.payload?.headers?.find(header => header.name.toLowerCase() === name)?.value;

export async function gmailReplies(thread, credential, fetchImpl = fetch) {
  const { messages = [] } = await googleGet(
    `https://gmail.googleapis.com/gmail/v1/users/me/threads/${thread.threadId}?format=metadata&metadataHeaders=From`,
    credential,
    fetchImpl,
  );
  return messages.map(message => ({
    id: message.id,
    body: message.snippet ?? '',
    createdAt: new Date(Number(message.internalDate)).toISOString(),
    author: headerValue(message, 'from') ?? 'Someone',
    byApp: false,
  }));
}

export async function calendarReplies(thread, credential, fetchImpl = fetch) {
  const event = await googleGet(
    `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(thread.calendarId)}/events/${encodeURIComponent(thread.threadId)}`,
    credential,
    fetchImpl,
  );
  return (event.attendees ?? [])
    .filter(attendee => !attendee.self && !attendee.organizer && !attendee.resource)
    .filter(attendee => attendee.responseStatus && attendee.responseStatus !== 'needsAction')
    .map(attendee => ({
      id: `${attendee.email}:${attendee.responseStatus}`,
      body: [attendee.responseStatus, attendee.comment].filter(Boolean).join(': '),
      createdAt: event.updated ?? new Date().toISOString(),
      author: attendee.displayName ?? attendee.email,
      byApp: false,
      action: 'answered your invite',
    }));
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
    const response = await providerFetch(token, fetchImpl)(`${notionUrl}?${query}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'notion-version': notionVersion,
      },
      signal: AbortSignal.timeout(30 * 1000),
    });
    if (!response.ok) {
      throw await answerError('Notion', response);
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

const replyBodyBytes = 3500;
const separatorBytes = Buffer.byteLength('\n>\n');
const maxReplyPreviews = 150;

const cost = text => Buffer.byteLength(quoted(text));

const shortened = (text, budget) => {
  const bytes = Buffer.from(quoted(text)).subarray(0, budget - 3);
  return new TextDecoder().decode(bytes, { stream: true }).replace(/^> ?/gm, '') + '…';
};

function replyBatchBody(replies) {
  const parts = replies.map((reply, index) => {
    const body = plainLines(reply.body).trim();
    if (!index) return body;
    if (!reply.action && reply.inThread !== false) return `${oneLine(reply.author)}: ${body}`;
    return `${oneLine(reply.author)} ${actionOf(reply)}:\n${body}`;
  });
  const body = parts.join('\n\n');
  if (cost(body) <= replyBodyBytes) return body;
  if (parts.length > maxReplyPreviews) {
    const omitted = parts.length - maxReplyPreviews + 1;
    parts.splice(1, omitted, `[${omitted} omitted]`);
  }
  let remaining = replyBodyBytes - separatorBytes * (parts.length - 1);
  const sizes = parts.map(cost).sort((a, b) => a - b);
  let budget = 0;
  for (const [index, size] of sizes.entries()) {
    budget = Math.floor(remaining / (parts.length - index));
    if (size > budget) break;
    remaining -= size;
  }
  return parts.map(part => (cost(part) <= budget ? part : shortened(part, budget))).join('\n\n');
}

export function newReplies(replies, thread, agentCommentIds, accept = () => true) {
  const after = Date.parse(thread.since ?? thread.postedAt);
  const known = [...agentCommentIds, ...(thread.delivered ?? [])];
  return replies
    .filter(reply => !reply.byApp && Date.parse(reply.createdAt) > after && !known.some(id => sameId(id, reply.id)))
    .filter(accept)
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

export function joinReplies(incoming) {
  if (!incoming.length) return null;
  const [first] = incoming;
  if (incoming.length === 1 && cost(first.body) <= replyBodyBytes) return first;
  return { ...first, body: replyBatchBody(incoming) };
}

export const firstReply = (replies, thread, agentCommentIds, accept) => joinReplies(newReplies(replies, thread, agentCommentIds, accept));

export async function repliesFor(thread, credential, fetchImpl = fetch) {
  if (thread.service === 'amadan') {
    const { replies } = await amadanActivity({ ...thread, branch: null });
    return replies;
  }
  if (thread.service === 'notion') {
    return notionReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'linear') {
    return linearReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'gitlab') {
    return gitlabReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'figma') {
    return figmaReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'slack') {
    return slackReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'discord') {
    return discordReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'gmail') {
    return gmailReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'calendar') {
    return calendarReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'jira') {
    return jiraReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'confluence') {
    return confluenceReplies(thread, credential, fetchImpl);
  }
  if (thread.service === 'drive') {
    return driveReplies(thread, credential, fetchImpl);
  }
  if (Object.hasOwn(microsoftServices.replies, thread.service)) {
    return microsoftServices.replies[thread.service](thread, credential, fetchImpl);
  }
  throw new Error(`Unsupported reply service: ${thread.service}`);
}

export function wakeTargets(thread) {
  return thread.service === 'linear'
    ? [`linear:comment:${thread.threadId}`]
    : [`notion:discussion:${thread.threadId.replace(/-/g, '').toLowerCase()}`];
}

export function accessToken(wakeUrl, run = execFileSync) {
  if (proxyEnabled()) return null;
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

async function longPoll({ wakeUrl, token, waitId, giveUpAt, fetchImpl, pause, maxFailures = Infinity }) {
  let failures = 0;
  while (Date.now() < giveUpAt) {
    const response = await fetchImpl(`${wakeUrl}/api/waits/${waitId}?timeout=${wakeLongPollSeconds}`, {
      headers: { 'cf-access-token': token },
      signal: AbortSignal.timeout((wakeLongPollSeconds + 10) * 1000),
    }).catch(() => null);
    if (response?.ok) {
      failures = 0;
      const wait = await response.json();
      if (wait.status === 'expired') return { expired: true };
      if (wait.status === 'fired') return { change: wait.change ?? {} };
      continue;
    }
    if ([401, 403, 404].includes(response?.status)) return { problem: response.status };
    failures += 1;
    if (failures >= maxFailures) return { problem: response?.status ?? 'nothing' };
    await pause(wakeRetryMs);
  }
  return { expired: true };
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
  const register = async () => {
    for (let attempt = 1; ; attempt += 1) {
      const response = await fetchImpl(`${wakeUrl}/api/waits`, {
        method: 'POST',
        headers: { 'cf-access-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({
          targets: wakeTargets(thread),
          ttl_hours: Math.max((giveUpAt - Date.now()) / 3600000, 0.01),
        }),
        signal: AbortSignal.timeout(30 * 1000),
      }).catch(() => null);
      if (response?.ok) return (await response.json()).wait_id;
      if (attempt >= wakeRegisterAttempts || [401, 403].includes(response?.status)) {
        throw new Error(`Wake answered ${response?.status ?? 'nothing'}`);
      }
      await pause(wakeRetryMs);
    }
  };
  let waitId = await register();
  let lostWaits = 0;
  while (Date.now() < giveUpAt) {
    const { change, expired, problem } = await longPoll({ wakeUrl, token, waitId, giveUpAt, fetchImpl, pause, maxFailures: wakeMaxFailures });
    if (expired) return null;
    if (problem) {
      lostWaits += 1;
      if (problem !== 404 || lostWaits >= wakeRegisterAttempts) throw new Error(`Wake answered ${problem}`);
      waitId = await register();
      continue;
    }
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
  return (await longPoll({ wakeUrl, token, waitId, giveUpAt, fetchImpl, pause })).change ?? null;
}

const sourceName = { calendar: 'Google Calendar', discord: 'Discord', gmail: 'Gmail', figma: 'Figma', github: 'GitHub', gitlab: 'GitLab', linear: 'Linear', notion: 'Notion', slack: 'Slack', ...microsoftServices.names, ...amadanServices.names };

export function changeMessage(change) {
  const who = change.actor ? ` by ${oneLine(change.actor)}` : '';
  const where = oneLine((change.keys ?? []).join(', '));
  return [
    `${sourceName[change.source] ?? 'Wake'}: ${oneLine(change.kind ?? 'a change')}${who} on ${where}${change.url ? ` (${oneLine(change.url)})` : ''}:`,
    ...(change.summary?.trim() ? [quoted(change.summary), outsideNote] : []),
    'Carry on with the work that was waiting on this.',
  ].filter(Boolean).join('\n');
}

const serviceName = { calendar: 'Google Calendar', confluence: 'Confluence', discord: 'Discord', drive: 'Google Drive', figma: 'Figma', gitlab: 'GitLab', gmail: 'Gmail', jira: 'Jira', linear: 'Linear', notion: 'Notion', slack: 'Slack', ...microsoftServices.names, ...amadanServices.names };
const wakeServices = new Set(['linear', 'notion']);

const credentialSource = {
  linear: { env: 'LINEAR_API_KEY', keychain: 'reply-waiter-linear' },
  notion: { env: 'NOTION_TOKEN', keychain: 'reply-waiter-notion' },
  figma: { env: 'FIGMA_TOKEN', keychain: 'reply-waiter-figma' },
  slack: { env: 'SLACK_TOKEN', keychain: 'reply-waiter-slack' },
  discord: { env: 'DISCORD_BOT_TOKEN', keychain: 'reply-waiter-discord' },
  gmail: { env: 'GOOGLE_REPLY_WAITER', keychain: 'reply-waiter-google' },
  calendar: { env: 'GOOGLE_REPLY_WAITER', keychain: 'reply-waiter-google' },
  jira: { read: atlassianCredential },
  confluence: { read: atlassianCredential },
  drive: { env: 'GOOGLE_REPLY_WAITER', keychain: 'reply-waiter-google' },
  ...microsoftServices.credentials,
  ...amadanServices.credentials,
};

export function keychainSecret(service, run = execFileSync) {
  if (proxyEnabled()) return;
  try {
    return run('security', ['find-generic-password', '-s', service, '-w'], {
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
  host = 'https://gitlab.com',
) {
  if (service === 'gitlab') return gitlabCredential(host, { env, readKeychain, readGlab });
  if (proxyEnabled(env) && service !== 'amadan') return proxyCredential(service, env);
  const source = credentialSource[service];
  if (source.read) {
    return source.read(env, readKeychain);
  }
  return env[source.env] || readKeychain(source.keychain);
}

export const threadCredential = (service, thread) =>
  service === 'amadan'
    ? (amadanThreadProblem(thread) ? undefined : 'amadan-cli')
    : serviceCredential(service, undefined, undefined, undefined, thread.host);

const atlassianKeyHelp =
  'No Atlassian token: set ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN, or save `you@example.com:<API token>` in Keychain as reply-waiter-atlassian';

export const keyHelp = {
  linear:
    'No Linear key: set LINEAR_API_KEY or save a personal API key in Keychain as reply-waiter-linear',
  notion:
    'No Notion token: set NOTION_TOKEN or save a personal access token in Keychain as reply-waiter-notion',
  gitlab:
    'No GitLab token: sign in with `glab auth login`, set GITLAB_TOKEN, or save a personal access token with read_api in Keychain as reply-waiter-gitlab. For a self-hosted GitLab, sign in to that host with `glab` or set its `host` in ~/.config/reply-waiter/gitlab.json. If you use an environment variable',
  figma:
    'No Figma token: set FIGMA_TOKEN or save a personal access token with file_comments:read in Keychain as reply-waiter-figma',
  gmail:
    'No Google sign-in: run `node google-sign-in.mjs <client_secret.json>` from the reply-waiter folder once',
  calendar:
    'No Google sign-in: run `node google-sign-in.mjs <client_secret.json>` from the reply-waiter folder once',
  jira: atlassianKeyHelp,
  confluence: atlassianKeyHelp,
  drive:
    'No Google sign-in: run `node google-sign-in.mjs <client_secret.json>` from the reply-waiter folder once',
  slack:
    'No Slack token: set SLACK_TOKEN or save a user token with channels:history, groups:history, im:history and mpim:history in Keychain as reply-waiter-slack',
  discord:
    'No Discord bot token: set DISCORD_BOT_TOKEN or save a bot token in Keychain as reply-waiter-discord; the bot needs View Channel and Read Message History in the channel and the Message Content intent',
  ...microsoftServices.help,
};

export function missingWakeSignInNotice(wakeUrl) {
  return [
    "reply-waiter: replies to your comments won't wake this session.",
    `Sign in to Wake once with \`cloudflared access login ${wakeUrl}\`, then start a new session.`,
    'Tell the person this once, then carry on.',
  ].join('\n');
}

const amadanNotice = ({ text, fix }) =>
  [
    "reply-waiter: replies to your Amadan comments won't wake this session.",
    `${text}. ${fix}`,
    'Tell the person this once, then carry on. This thread is saved and watched once that is fixed.',
  ].join('\n');

export function missingKey(thread) {
  if (thread.service === 'amadan') {
    const problem = amadanThreadProblem(thread) ?? amadanProblem('signed-out');
    return { id: problem.id, notice: amadanNotice(problem) };
  }
  return { id: thread.service, notice: missingKeyNotice(thread.service) };
}

export function missingKeyNotice(service) {
  if (proxyEnabled() && service === 'discord') return 'Discord replies are unavailable in credential proxy mode.';
  return [
    `reply-waiter: replies to your ${serviceName[service]} comments won't wake this session.`,
    `${keyHelp[service]}, put it in your shell profile or Claude Code settings, and start a new session.`,
    'Tell the person this once, then carry on.',
  ].join('\n');
}

const renewal = service => (keyHelp[service] ?? '').split(': ').slice(1).join(': ').split('. ')[0].replace('register an Entra app, then ', '');

const amadanFailure = error => amadanProblem(/ 401$/.test(error.message) ? 'signed-out' : 'missing');

export function failingNotice(service, error) {
  const proxied = proxyEnabled() && / 503$/.test(error.message);
  return [
    `reply-waiter: checks for ${serviceName[service]} replies keep failing (${oneLine(error.message)}).`,
    ...(service === 'amadan' && / 401$| ENOENT$/.test(error.message)
      ? [`${amadanFailure(error).text}. ${amadanFailure(error).fix}`]
      : signInRefused(error) ? [`The saved sign-in was refused, so it needs renewing: ${renewal(service)}.`] : []),
    ...(proxied ? [`The credential proxy answers 503 when it has no saved ${serviceName[service]} credential.`] : []),
    "It keeps trying, but replies there won't wake this session until a check works.",
    'Tell the person this once, then carry on.',
  ].join('\n');
}

export const stoppedNotice = (thread, error) =>
  [
    `reply-waiter: stopped watching ${thread.where ? oneLine(thread.where) : `a ${serviceName[thread.service]} thread`} for replies, because the last checks were all refused (${oneLine(error.message)}).`,
    'Tell the person this once, then carry on.',
  ].join('\n');

const actionOf = reply => reply.action ?? (reply.inThread === false ? 'commented' : 'replied to your comment');

const headingFor = (thread, reply) =>
  `${serviceName[thread.service]}: ${oneLine(reply.author)} ${actionOf(reply)}${thread.where ? ` on ${oneLine(thread.where)}` : ''}`;

export function wakeMessage(thread, reply) {
  return [
    `${headingFor(thread, reply)}:`,
    quoted(reply.body),
    outsideNote,
    'Carry on with the work that was waiting on this reply.',
  ].join('\n');
}

function handoverMessage({ thread, reply }) {
  return [
    `${headingFor(thread, reply)}, in a thread that a session which has ended or gone quiet was waiting on:`,
    quoted(reply.body),
    outsideNote,
    'That session can no longer act on it. Carry on with it if it fits what you are doing; otherwise tell the person.',
  ].join('\n');
}

const jsonFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}.json' });

const markerFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}' });

export function rememberAgentComment(sessionId, commentId) {
  if (!commentId) {
    return;
  }
  withFileLock(jsonFiles().fileFor('session', sessionId), () => {
    const ids = readAgentComments(sessionId);
    if (!ids.includes(commentId)) {
      jsonFiles().writeJson('session', sessionId, [...ids, commentId].slice(-500));
    }
  });
}

export function readAgentComments(sessionId) {
  return jsonFiles().readList('session', sessionId);
}

const remembered = credentialFor => {
  const known = new Map();
  const refused = new Set();
  const keyOf = (service, thread) => `${service} ${thread.host ?? thread.hub ?? ''}`;
  const read = (service, thread) => {
    const key = keyOf(service, thread);
    if (!known.has(key) || refused.delete(key)) {
      known.set(key, credentialFor(service, thread) ?? known.get(key));
    }
    return known.get(key);
  };
  return Object.assign(read, { readAgain: (service, thread) => refused.add(keyOf(service, thread)) });
};

const defaultEventMode = kind => (kind === 'thread' ? 'batch' : 'wake');

function eventsMessage(entries, { handedOver = false } = {}) {
  const service = serviceName[entries[0].thread.service];
  return [
    handedOver
      ? `${service}: changes on what a session which has ended or gone quiet was following:`
      : entries[0].thread.inbox ? 'Amadan: changes in your inbox:' : `${service}: changes on what you commented on:`,
    ...entries.map(({ thread, reply }) => `- ${oneLine(thread.where)}: ${plainLines(reply.body).trim().replaceAll('\n', '\n  > ')}`),
    'Carry on with anything they change.',
  ].join('\n');
}

function muteLine(entries) {
  const kinds = [...new Set(entries.map(entry => entry.reply.kind).filter(Boolean))];
  return kinds.length > 0
    ? `Not worth a wake? Run node ${hintFolder}/reply-waiter.mjs mute ${kinds[0]}${kinds.length > 1 ? ` (or ${kinds.slice(1).join(', ')})` : ''}.`
    : null;
}

const mergeKey = thread => `${thread.host}/${thread.project}!${thread.iid}`;

const standingAmadan = thread => thread.service === 'amadan' && (thread.branch || thread.inbox);

export async function runThreadHook({
  session,
  thread = null,
  store,
  now = Date.now,
  credentialFor = threadCredential,
  abandoned = () => false,
  fetchActivity = (polled, credential, previous, amadanOptions) =>
    polled.service === 'gitlab'
      ? gitlabActivity(polled, credential)
      : polled.service === 'amadan'
        ? amadanActivity(polled, amadanOptions.cli, { previous, onError: onPollError, sharedList: amadanOptions.sharedList })
        : repliesFor(polled, credential).then(replies => ({ replies })),
  agentCommentIds = readAgentComments,
  pause = pauseFor,
  pid = process.pid,
  profile = null,
  endOfTurn = false,
  tool,
  accepts = () => true,
  onPollError = () => {},
  onPoll = () => {},
}) {
  const credential = remembered(credentialFor);
  const withHint = (message, entries) => {
    const hint = profile ? muteLine(entries) : null;
    return hint ? `${message}\n${hint}` : message;
  };
  const render = handed => entries => {
    const replies = entries.filter(entry => !entry.reply.kind);
    const events = entries.filter(entry => entry.reply.kind);
    const parts = [
      ...replies.map(entry => (handed ? handoverMessage(entry) : wakeMessage(entry.thread, entry.reply))),
      ...(events.length > 0 ? [withHint(eventsMessage(events, { handedOver: handed }), events)] : []),
    ];
    return parts.join('\n\n');
  };
  const delivered = (entries, handed) => ({
    message: render(handed)(entries),
    alert: { entries, kindsOf: entry => [entry.reply.kind ?? 'reply'], render: render(handed), tracked: true },
  });
  const ownBatch = all => {
    const held = store.box.takeWhere('thread-batch', session, (_, entry) =>
      !accepts(entry) || (!all && ageOf(entry.queuedAt, now()) <= unreadAfterMs),
    );
    return (held?.events ?? []).map(entry => queueDelivery(store, { session, thread: entry.thread, reply: entry.reply, owner: entry.owner, now: now() }));
  };
  const heldForTurn = ownBatch(endOfTurn);
  if (heldForTurn.length > 0) {
    return delivered(heldForTurn, false);
  }
  const overdue = codexPoll ? { handed: [] } : takeOverdue(store, { session, now: now(), accepts });
  if (overdue.handed.length > 0) {
    return delivered(overdue.handed, true);
  }
  const own = thread ? startWatch(store, { session, thread, agent: tool, now: now(), pid }) : null;
  const canPoll = (service, watch) => {
    if (!accepts(watch)) return false;
    const standing = standingAmadan(watch.thread);
    if (codexPoll && (!standing || (watch.thread.inbox && watch.session !== session))) return false;
    if (standing && !watches('amadan')) return false;
    return Boolean(credential(service, watch.thread));
  };
  const adopted = adoptWatches(store, { session, now: now(), pid, canPoll, holding: own ? [own.id] : [] });
  const activeWatches = [own, ...adopted].filter(Boolean);
  if (activeWatches.length === 0) {
    return null;
  }
  const eventSources = {
    gitlab: { key: mergeKey, find: gitlabEvents },
    amadan: { key: amadanCiKey, find: amadanEvents },
  };
  const followEvents = (watch, activity) => {
    const { service } = watch.thread;
    const key = eventSources[service].key(watch.thread);
    const since = watch.thread.since ?? watch.thread.postedAt;
    const found = eventSources[service].find({ activity, since, seenDiscussions: watch.discussions, ciSeen: store.json.readJson(`${service}-ci`, key, null) });
    if (JSON.stringify(found.discussions) !== JSON.stringify(watch.discussions ?? null)) {
      watch.discussions = found.discussions;
      store.json.writeJson('watch', watch.id, watch);
    }
    if (found.ci) {
      store.json.writeJson(`${service}-ci`, key, found.ci);
    }
    const wakeNow = [];
    for (const event of found.events) {
      if (event.claim && !claimDecision(store.markers, 'amadan-' + event.claim)) continue;
      if (service === 'amadan' && event.kind === 'feedback' && !event.claim &&
          !claimDecision(store.markers, 'amadan-' + fingerprint([key, event.id]))) continue;
      if (event.head && !claimDecision(store.markers, `${service}-${event.kind}-${key}-${event.head}`)) {
        continue;
      }
      const reply = { id: event.id, kind: event.kind, author: serviceName[service], body: event.text };
      const mode = modeFor(profile, event.kind) ?? defaultEventMode(event.kind);
      if (mode === 'off') {
        recordOff(store.dir, [{ kind: event.kind, key: watch.thread.where, summary: event.text }], new Date(now()).toISOString());
      } else if (mode === 'batch') {
        queueBatch(store, { session, thread: watch.thread, reply, owner: watch.session, now: now() });
      } else {
        wakeNow.push(reply);
      }
    }
    return wakeNow.length > 0 ? { events: wakeNow } : null;
  };
  const lists = sharedLists();
  const amadanOptions = ({ hub, repo, branch }) => ({
    cli: lists.cli({ hub }),
    sharedList: Boolean(branch) && activeWatches.some(({ thread: other }) => other.branch && other.branch !== branch && other.hub === hub && other.repo === repo),
  });
  const poll = async watch => {
    if (abandoned()) return { stopped: true };
    try {
      const owner = branchOwner(store, watch, now());
      if (owner && owner !== session) return { moved: true };
      const ids = [...new Set([...agentCommentIds(watch.session), ...agentCommentIds(session)])];
      const key = watch.thread.service === 'amadan' ? watch.thread.hub + '/' + watch.thread.threadId : null;
      const previous = key ? store.json.readJson('amadan-snapshot', key) : null;
      const activity = await fetchActivity(watch.thread, credential(watch.thread.service, watch.thread), previous, amadanOptions(watch.thread));
      if (abandoned()) return { stopped: true };
      onPoll(watch.thread.service);
      if ((watch.thread.inbox && !accepts(watch)) || (owner && branchOwner(store, watch, now()) !== session)) return { moved: true };
      if (watch.failures) {
        delete watch.failures;
        store.json.writeJson('watch', watch.id, watch);
      }
      let alreadyDelivered = false;
      const incoming = newReplies(activity.replies, watch.thread, ids, item => {
        if (watch.thread.service !== 'amadan' || !watch.thread.branch || claimDecision(store.markers, 'amadan-' + fingerprint([key, item.id]))) return true;
        alreadyDelivered = true;
        return false;
      });
      const reply = joinReplies(incoming);
      const delivering = incoming.map(item => item.id);
      const readOn = () => {
        if (activity.read) watch.thread = { ...watch.thread, read: activity.read };
      };
      if (reply && !activity.events?.length) {
        readOn();
        return { reply, delivering };
      }
      const outcome = watch.thread.service in eventSources ? followEvents(watch, activity) : null;
      const readBefore = JSON.stringify(watch.thread.read);
      readOn();
      if (!reply && JSON.stringify(watch.thread.read) !== readBefore) store.json.writeJson('watch', watch.id, watch);
      if (key && activity.snapshot && JSON.stringify(activity.snapshot) !== JSON.stringify(previous)) {
        store.json.writeJson('amadan-snapshot', key, activity.snapshot);
      }
      if (reply) return { events: [reply, ...(outcome?.events ?? [])], delivering, terminal: activity.terminal };
      if (alreadyDelivered && !outcome) return 'lost';
      return activity.terminal || alreadyDelivered ? { events: [], ...outcome, terminal: true } : outcome;
    } catch (error) {
      const { lost, tell, ...failures } = countFailure(watch.failures, error);
      onPoll(watch.thread.service, error);
      if (failures.refused === 'sign-in') credential.readAgain(watch.thread.service, watch.thread);
      if (failures.refusals === 0) onPollError(error, watch.thread.service);
      if (lost) return { notice: stoppedNotice(watch.thread, error), terminal: true };
      watch.failures = failures;
      store.json.writeJson('watch', watch.id, watch);
      return tell && tellOnceADay(store.json, session, watch.thread.service, now()) ? { notice: failingNotice(watch.thread.service, error) } : null;
    }
  };
  const found = await nextThreadEvent({
    watches: activeWatches,
    poll,
    pause,
    pollMs,
    clock: now,
    between: async () => {
      lists.clear();
      if (abandoned()) return { stopped: true };
      const due = ownBatch(false);
      if (due.length > 0) {
        return { due };
      }
      if (schedulePoll(pollMs)) return { due: [] };
      const { handed } = takeOverdue(store, { session, now: now(), accepts });
      return handed.length > 0 ? { handed } : null;
    },
    onEnded: watch => endWatch(store, watch, pid),
    deadlineOf: watch => afterSnooze(watch.giveUpAt, store.dir, now()),
  });
  if (!found) {
    return null;
  }
  found.others.forEach(watch => letGo(store, watch, pid));
  if (found.stopped) {
    if (found.watch) letGo(store, found.watch, pid);
    return null;
  }
  if (found.moved) {
    letGo(store, found.watch, pid);
    return null;
  }
  if (found.notice) {
    if (found.terminal) endWatch(store, found.watch, pid);
    else letGo(store, found.watch, pid);
    return { message: found.notice, alert: textAlert(found.notice, kindsFrom(found.watch.thread.service), { personal: true }) };
  }
  if (found.due) {
    return delivered(found.due, false);
  }
  if (found.handed) {
    return delivered(found.handed, true);
  }
  if (found.events) {
    const entries = found.events.map(reply => queueDelivery(store, { session, thread: found.watch.thread, reply, owner: found.watch.session, now: now() }));
    if (found.delivering?.length) markDelivered(store, found.watch, found.delivering);
    if (found.terminal) endWatch(store, found.watch, pid);
    else letGo(store, found.watch, pid);
    if (!entries.length) return null;
    return delivered(entries, found.watch.session !== session);
  }
  const entry = queueDelivery(store, { session, thread: found.watch.thread, reply: found.reply, owner: found.watch.session, now: now() });
  markDelivered(store, found.watch, found.delivering);
  letGo(store, found.watch, pid);
  return delivered([entry], found.watch.session !== session);
}

const startedBy = process.ppid;

const claimNotice = (sessionId, service) => markerFiles().claimOnce('notice', `${sessionId}-${service}`, new Date().toISOString());

if (isMainModule(import.meta.url) && process.argv[2] === 'mute') runMute();

if (isMainModule(import.meta.url) && process.argv[2] === 'digest') {
  const lines = digestSummary(path.join(stateDir(), 'digest.jsonl'));
  process.stdout.write(`${lines.length > 0 ? lines.join('\n') : 'Nothing was switched off in the last 7 days.'}\n`);
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  const reporter = errorReporter({ hook: 'reply-waiter' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const reportedNull = tags => error => reporter.report(error, tags).then(() => null);
  const input = readHookInput();
  if (!proxyEnabled() && process.env.REPLY_WAITER_LOG) {
    fs.appendFileSync(process.env.REPLY_WAITER_LOG, `${JSON.stringify(input)}\n`, { mode: 0o600 });
  }
  if (codexPoll && !watches('amadan')) process.exit(0);
  const { restricted, amadan, follows, names } = hookFeatures(process.argv.slice(2));
  if (input.hook_event_name !== 'Stop') {
    recordUsage(input, 'claude', { names: restricted ? names : undefined });
    rememberOwner(input, 'claude', restricted ? names : undefined);
  }
  const branches = amadan && watches('amadan');
  const inbox = input.hook_event_name === 'Stop' && branches && process.env.REPLY_WAITER_AMADAN_INBOX;
  const sessionId = input.session_id ?? 'session';
  if (inbox) registerSession('amadan', sessionId, agent);
  const handlesInbox = () => usageRouter('amadan').choose(live => live[sessionId] ? sessionId : Object.keys(live)[0]) === sessionId;
  const accepts = ({ thread }) => standingAmadan(thread) ? amadan && (!thread.inbox || handlesInbox()) : !codexPoll && follows(thread.service);
  const thread = inbox && handlesInbox() ? amadanInbox(inbox, input.cwd) : postedComment(input, follows);
  if (thread?.service === 'amadan' && thread.branch && !branches) thread.branch = null;
  if (thread && !accepts({ thread })) process.exit(0);
  const store = threadStore(stateDir());
  markSeen(store, sessionId, Date.now(), accepts);
  const watched = thread ? null : watchedWait(input);
  if (watched && restricted) {
    const selected = target => {
      const service = typeof target === 'string' && /^([a-z]+):.+/.exec(target)?.[1];
      return follows(service) || names.includes(service);
    };
    if (!Array.isArray(watched.targets) || !watched.targets.length || !watched.targets.every(selected)) process.exit(0);
  }
  const gate = wakeGate({ session: sessionId, source: 'replies', accepts: ({ threads = [] }) => threads.every(accepts) });
  const wakeWith = async (text, service) => {
    gate.wake(textAlert(text, kindsFrom(service), { personal: true }));
    await gate.settle();
  };
  const followThreads = async (first = {}) => {
    const follow = start => runThreadHook({
      ...start,
      session: sessionId,
      tool: agent,
      store,
      pause: gate.pause,
      profile: readProfile(),
      accepts,
      onPoll: recordThreadPoll,
      abandoned: () => process.ppid !== startedBy,
      onPollError: (error, service) => reporter.reportOnce(`${service}:${error.message}`, error, { service }),
    });
    for (let outcome = await follow(first); outcome?.message; outcome = await follow()) {
      if (codexPoll) markSeen(store, sessionId, Date.now(), accepts);
      gate.wake(outcome.alert);
    }
    await gate.settle();
  };
  const wakeAt = !proxyEnabled() && process.env.WAKE_URL?.replace(/\/+$/, '');
  if (watched && wakeAt) {
    const token = accessToken(wakeAt);
    if (!token) {
      if (claimNotice(sessionId, 'wake')) {
        await wakeWith(missingWakeSignInNotice(wakeAt), 'linear');
      }
      process.exit(0);
    }
    const change = await pollWait({
      wakeUrl: wakeAt,
      token,
      waitId: watched.waitId,
      giveUpAt: Date.now() + giveUpAfterMs,
    }).catch(reportedNull({ service: 'wake' }));
    if (change) {
      gate.wake(textAlert(changeMessage(change), ['reply']));
      await gate.settle();
    }
    process.exit(0);
  }
  if (thread && !thread.inbox) {
    rememberAgentComment(sessionId, thread.commentId);
  }
  if (thread && wakeAt && wakeServices.has(thread.service)) {
    const token = accessToken(wakeAt);
    if (!token) {
      if (claimNotice(sessionId, 'wake')) {
        await wakeWith(missingWakeSignInNotice(wakeAt), thread.service);
      }
      process.exit(0);
    }
    const watch = startWatch(store, { session: sessionId, thread, now: Date.now() });
    if (!watch) {
      process.exit(0);
    }
    const waitForReply = async () => {
      for (let giveUpAt = afterSnooze(watch.giveUpAt); Date.now() < giveUpAt; giveUpAt = afterSnooze(watch.giveUpAt)) {
        const reply = await waitThroughWake({ thread, wakeUrl: wakeAt, token, agentCommentIds: () => readAgentComments(sessionId), giveUpAt });
        if (reply) return reply;
      }
      return null;
    };
    const nextReply = () => waitForReply().catch(async error => {
      await reporter.report(error, { service: 'wake' });
      return 'unavailable';
    });
    const replyKey = ({ id, createdAt, body }) => id ?? `${createdAt} ${body}`;
    for (let reply = await nextReply(); reply !== 'unavailable'; reply = await nextReply()) {
      if (reply && watch.thread.delivered?.includes(replyKey(reply))) {
        await gate.pause(wakeRetryMs);
        continue;
      }
      if (reply) {
        const entry = queueDelivery(store, { session: sessionId, thread, reply, owner: sessionId, now: Date.now() });
        markDelivered(store, watch, [replyKey(reply)]);
        gate.wake({ entries: [entry], kindsOf: () => ['reply'], render: () => wakeMessage(thread, reply), tracked: true });
        gate.settle();
        continue;
      }
      endWatch(store, watch);
      await gate.settle();
      process.exit(0);
    }
    letGo(store, watch);
  }
  if (thread && !threadCredential(thread.service, thread)) {
    const saved = startWatch(store, { session: sessionId, thread, agent, now: Date.now() });
    if (saved) letGo(store, saved);
    const { id, notice } = missingKey(thread);
    if (claimNotice(sessionId, id)) {
      await wakeWith(notice, thread.service);
    }
    process.exit(0);
  }
  if (thread?.service === 'drive' && !driveSignInCurrent(serviceCredential('drive'))) {
    if (claimNotice(sessionId, 'drive-scope')) {
      await wakeWith(driveScopeNotice(), 'drive');
    }
    process.exit(0);
  }
  const accessNotice = thread && microsoftServices.accessNotices[thread.service];
  const noAccess = accessNotice ? await accessNotice(thread, serviceCredential(thread.service)) : null;
  if (noAccess) {
    if (claimNotice(sessionId, `${thread.service}-${thread.host}`)) {
      await wakeWith(noAccess, thread.service);
    }
    process.exit(0);
  }
  await followThreads({ thread, endOfTurn: input.hook_event_name === 'Stop' });
}
