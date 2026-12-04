#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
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
const workerPassMs = 5 * 60 * 1000;
const scriptPath = new URL(import.meta.url).pathname;

export const queueMode = (env = process.env) => env.REPLY_WAITER_CODEX_MODE === 'queue';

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

const sameRegistration = (a, b) =>
  a.service === b.service && a.threadId === b.threadId && a.commentId === b.commentId;

export function removePending(sessionId, thread) {
  writePending(
    sessionId,
    readPending(sessionId).filter(pending => !sameRegistration(pending, thread)),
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

const sentFile = sessionId => path.join(stateDir(), `codex-sent-${safe(sessionId)}.json`);

const readSent = sessionId =>
  parsed(fs.existsSync(sentFile(sessionId)) ? fs.readFileSync(sentFile(sessionId), 'utf8') : '{}') ?? {};

const writeSent = (sessionId, sent) => {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(sentFile(sessionId), JSON.stringify(sent));
};

export const queueMessage = (thread, reply) =>
  [wakeMessage(thread, reply), `(${thread.service} reply ${reply.id} on thread ${thread.threadId})`].join('\n');

export const queueArgs = (sessionId, message, env = process.env) => [
  'queue',
  '--thread',
  sessionId,
  '--message',
  message,
  ...(env.REPLY_WAITER_CODEX_RESUME === '1' ? ['--resume'] : []),
];

const runCodexQueue = args => {
  const result = spawnSync(process.env.REPLY_WAITER_CODEX_BIN ?? 'codex', args, { encoding: 'utf8' });
  return { status: result.status ?? 1, stderr: `${result.stderr ?? ''}${result.error?.message ?? ''}` };
};

export function deliverReply({ sessionId, thread, reply, runQueue = runCodexQueue, now = Date.now }) {
  const key = `${thread.service}:${thread.threadId}:${reply.id}`;
  const sent = readSent(sessionId);
  if (sent[key]?.accepted) {
    removePending(sessionId, thread);
    return 'already-sent';
  }
  const { status, stderr } = runQueue(queueArgs(sessionId, queueMessage(thread, reply)));
  if (status !== 0) {
    writeSent(sessionId, { ...sent, [key]: { accepted: false, at: new Date(now()).toISOString(), error: stderr.trim() } });
    return 'failed';
  }
  writeSent(sessionId, {
    ...sent,
    [key]: { accepted: true, at: new Date(now()).toISOString(), ...(stderr.trim() ? { warning: stderr.trim() } : {}) },
  });
  removePending(sessionId, thread);
  return 'accepted';
}

const lockFile = sessionId => path.join(stateDir(), `codex-worker-${safe(sessionId)}.pid`);

const isRunning = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const readHolder = file => Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : NaN);

export function claimWorker(sessionId, pid = process.pid) {
  fs.mkdirSync(stateDir(), { recursive: true });
  const file = lockFile(sessionId);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, String(pid), { flag: 'wx' });
      return true;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }
    const holder = readHolder(file);
    if (holder === pid) {
      return true;
    }
    if (holder && isRunning(holder)) {
      return false;
    }
    const stale = `${file}.stale-${pid}`;
    try {
      fs.renameSync(file, stale);
    } catch {
      continue;
    }
    if (readHolder(stale) !== holder) {
      fs.renameSync(stale, file);
      return false;
    }
    fs.rmSync(stale);
  }
  return false;
}

const releaseWorker = sessionId => {
  if (fs.existsSync(lockFile(sessionId)) && fs.readFileSync(lockFile(sessionId), 'utf8') === String(process.pid)) {
    fs.rmSync(lockFile(sessionId));
  }
};

const startWorker = sessionId => {
  spawn(process.execPath, [scriptPath, 'watch', sessionId], { detached: true, stdio: 'ignore' }).unref();
};

async function watch(sessionId) {
  if (!claimWorker(sessionId)) {
    return;
  }
  try {
    for (;;) {
      const threads = liveThreads(readPending(sessionId)).filter(thread => serviceCredential(thread.service));
      if (threads.length === 0) {
        return;
      }
      const found = await nextReply({
        threads,
        credentialFor: serviceCredential,
        agentCommentIds: () => readAgentComments(sessionId),
        deadline: Date.now() + workerPassMs,
      });
      if (found && deliverReply({ sessionId, ...found }) === 'failed') {
        await pauseFor(pollMs);
      }
    }
  } finally {
    releaseWorker(sessionId);
  }
}

async function onPostToolUse(input, sessionId) {
  const thread = postedComment(input);
  if (!thread) {
    return;
  }
  rememberAgentComment(sessionId, thread.commentId);
  addPending(sessionId, thread);
  if (queueMode()) {
    startWorker(sessionId);
  }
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
  if (queueMode()) {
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
  if (process.argv[2] === 'watch') {
    await watch(process.argv[3]);
    process.exit(0);
  }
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
