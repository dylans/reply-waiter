#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  firstReply,
  linearReplies,
  missingKeyNotice,
  notionReplies,
  postedComment,
  readAgentComments,
  rememberAgentComment,
  serviceCredential,
  wakeMessage,
} from './reply-waiter.mjs';

const pollMs = 30 * 1000;
const threadLifetimeMs = 24 * 60 * 60 * 1000;
const defaultStopWaitSeconds = 3300;

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const stateDir = () =>
  process.env.REPLY_WAITER_STATE_DIR ??
  path.join(os.homedir(), '.cache', 'reply-waiter');

const safe = value => String(value).replace(/[^\w-]/g, '_');

const pendingFile = sessionId =>
  path.join(stateDir(), `codex-pending-${safe(sessionId)}.json`);

export function readPending(sessionId) {
  return parsed(fs.existsSync(pendingFile(sessionId)) ? fs.readFileSync(pendingFile(sessionId), 'utf8') : '[]') ?? [];
}

const writePending = (sessionId, threads) => {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(pendingFile(sessionId), JSON.stringify(threads));
};

export function addPending(sessionId, thread) {
  const others = readPending(sessionId).filter(
    pending => !(pending.service === thread.service && pending.threadId === thread.threadId),
  );
  writePending(sessionId, [...others, thread]);
}

export function removePending(sessionId, thread) {
  writePending(
    sessionId,
    readPending(sessionId).filter(
      pending => !(pending.service === thread.service && pending.threadId === thread.threadId),
    ),
  );
}

export function liveThreads(threads, now = Date.now()) {
  return threads.filter(thread => now - Date.parse(thread.postedAt) < threadLifetimeMs);
}

const fetchRepliesFor = (thread, credential) =>
  thread.service === 'linear' ? linearReplies(thread, credential) : notionReplies(thread, credential);

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function nextReply({
  threads,
  credentialFor,
  fetchReplies = fetchRepliesFor,
  agentCommentIds,
  deadline,
  pause = pauseFor,
  now = Date.now,
}) {
  const watched = threads.filter(thread => credentialFor(thread.service));
  while (watched.length > 0 && now() < deadline) {
    for (const thread of watched) {
      const replies = await fetchReplies(thread, credentialFor(thread.service)).catch(() => null);
      const reply = replies && firstReply(replies, thread, agentCommentIds());
      if (reply) {
        return { thread, reply };
      }
    }
    await pause(Math.max(0, Math.min(pollMs, deadline - now())));
  }
  return null;
}

export const continueWith = reason => JSON.stringify({ decision: 'block', reason });

const readStdin = () => parsed(fs.readFileSync(0, 'utf8') || '{}') ?? {};

const noticeFile = (sessionId, service) =>
  path.join(stateDir(), `codex-notice-${safe(sessionId)}-${service}`);

const claimOnce = file => {
  try {
    fs.mkdirSync(stateDir(), { recursive: true });
    fs.writeFileSync(file, '', { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
};

async function onPostToolUse(input, sessionId) {
  const thread = postedComment(input);
  if (!thread) {
    return;
  }
  rememberAgentComment(sessionId, thread.commentId);
  addPending(sessionId, thread);
}

async function onStop(sessionId) {
  const threads = liveThreads(readPending(sessionId));
  if (threads.length === 0) {
    return;
  }
  const missing = [...new Set(threads.map(thread => thread.service))].filter(
    service => !serviceCredential(service),
  );
  const unannounced = missing.filter(service => claimOnce(noticeFile(sessionId, service)));
  if (unannounced.length > 0) {
    process.stdout.write(continueWith(unannounced.map(missingKeyNotice).join('\n')));
    return;
  }
  const waitSeconds = Number(process.env.REPLY_WAITER_CODEX_WAIT_SECONDS) || defaultStopWaitSeconds;
  const found = await nextReply({
    threads,
    credentialFor: serviceCredential,
    agentCommentIds: () => readAgentComments(sessionId),
    deadline: Date.now() + waitSeconds * 1000,
  });
  if (found) {
    removePending(sessionId, found.thread);
    process.stdout.write(continueWith(wakeMessage(found.thread, found.reply)));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const input = readStdin();
  if (process.env.REPLY_WAITER_LOG) {
    fs.appendFileSync(process.env.REPLY_WAITER_LOG, `${JSON.stringify(input)}\n`);
  }
  const sessionId = input.session_id ?? 'session';
  const event = process.argv[2] ?? input.hook_event_name;
  if (event === 'stop' || event === 'Stop') {
    await onStop(sessionId);
  } else {
    await onPostToolUse(input, sessionId);
  }
  process.exit(0);
}
