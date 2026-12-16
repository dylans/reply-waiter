#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exitWhenCodeChanges, isMainModule, readHookInput, stateFiles } from './wake-engine/index.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import {
  firstReply,
  missingKeyNotice,
  repliesFor,
  postedComment,
  readAgentComments,
  rememberAgentComment,
  serviceCredential,
  wakeMessage,
} from './reply-waiter.mjs';
import { peerStore, codexPeerStop, queueArgs, registerPeerSession, runCodexQueue } from './peer-messages.mjs';

export { queueArgs };

const pollMs = 30 * 1000;
const threadLifetimeMs = 24 * 60 * 60 * 1000;
const reporter = errorReporter({ hook: 'codex-reply-waiter' });
const reportFetchError = (error, service) => reporter.reportOnce(`${service}:${error.message}`, error, { service });
const defaultStopWaitSeconds = 3300;
const workerPassMs = 5 * 60 * 1000;
const scriptPath = fileURLToPath(import.meta.url);

export const queueMode = (env = process.env) => env.REPLY_WAITER_CODEX_MODE === 'queue';

const stateDir = () =>
  process.env.REPLY_WAITER_STATE_DIR ??
  path.join(os.homedir(), '.cache', 'reply-waiter');

const jsonFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}.json' });

const markerFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}' });

const workerFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}.pid' });

export function readPending(sessionId) {
  return jsonFiles().readJson('codex-pending', sessionId, []);
}

const writePending = (sessionId, threads) => jsonFiles().writeJson('codex-pending', sessionId, threads);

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
  repliesFor(thread, credential);

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function nextReply({
  threads,
  credentialFor,
  fetchReplies = fetchRepliesFor,
  agentCommentIds,
  deadline,
  pause = pauseFor,
  now = Date.now,
  onFetchError = () => {},
  interrupt = () => null,
}) {
  const watched = threads.filter(thread => credentialFor(thread.service));
  while (watched.length > 0 && now() < deadline) {
    const other = interrupt();
    if (other) {
      return { other };
    }
    for (const thread of watched) {
      const replies = await fetchReplies(thread, credentialFor(thread.service)).catch(error => {
        onFetchError(error, thread.service);
        return null;
      });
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

const claimNotice = (sessionId, service) => markerFiles().claimOnce('codex-notice', `${sessionId}-${service}`, '');

const readSent = sessionId => jsonFiles().readJson('codex-sent', sessionId, {});

const writeSent = (sessionId, sent) => jsonFiles().writeJson('codex-sent', sessionId, sent);

export const queueMessage = (thread, reply) =>
  [wakeMessage(thread, reply), `(${thread.service} reply ${reply.id} on thread ${thread.threadId})`].join('\n');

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

export const claimWorker = (sessionId, pid = process.pid) => workerFiles().claimLock('codex-worker', sessionId, pid);

const releaseWorker = sessionId => workerFiles().releaseLock('codex-worker', sessionId);

const startWorker = sessionId => {
  spawn(process.execPath, [scriptPath, 'watch', sessionId], { detached: true, stdio: 'ignore' }).unref();
};

async function watch(sessionId) {
  if (!claimWorker(sessionId)) {
    return;
  }
  try {
    for (;;) {
      codexPeerStop({ session: sessionId, queue: true, polling: true });
      const threads = liveThreads(readPending(sessionId)).filter(thread => serviceCredential(thread.service));
      if (threads.length === 0) {
        if (peerStore().awaiting(sessionId)) {
          await pauseFor(pollMs);
          continue;
        }
        return;
      }
      const found = await nextReply({
        threads,
        credentialFor: serviceCredential,
        agentCommentIds: () => readAgentComments(sessionId),
        deadline: Date.now() + workerPassMs,
        interrupt: () => codexPeerStop({ session: sessionId, queue: true, polling: true }),
        onFetchError: reportFetchError,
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
  if (queueMode() && peerStore().awaiting(sessionId)) startWorker(sessionId);
  const peer = codexPeerStop({ session: sessionId, queue: queueMode() });
  if (peer) {
    process.stdout.write(continueWith(peer));
    return;
  }
  const threads = liveThreads(readPending(sessionId));
  if (threads.length === 0) {
    return;
  }
  const missing = [...new Set(threads.map(thread => thread.service))].filter(
    service => !serviceCredential(service),
  );
  const unannounced = missing.filter(service => claimNotice(sessionId, service));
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
    onFetchError: reportFetchError,
    interrupt: () => codexPeerStop({ session: sessionId, queue: false, polling: true }),
  });
  if (found?.other) {
    process.stdout.write(continueWith(found.other));
  } else if (found) {
    removePending(sessionId, found.thread);
    process.stdout.write(continueWith(wakeMessage(found.thread, found.reply)));
  }
}

if (isMainModule(import.meta.url)) {
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  if (process.argv[2] === 'watch') {
    await watch(process.argv[3]);
    process.exit(0);
  }
  const input = readHookInput();
  if (process.env.REPLY_WAITER_LOG) {
    fs.appendFileSync(process.env.REPLY_WAITER_LOG, `${JSON.stringify(input)}\n`);
  }
  const sessionId = input.session_id ?? 'session';
  const event = process.argv[2] ?? input.hook_event_name;
  try {
    registerPeerSession({ session: input.session_id, cwd: input.cwd, tool: 'codex', mode: queueMode() ? 'queue' : 'block' });
  } catch (error) {
    reporter.reportOnce(`peer-register:${error.message}`, error, { service: 'peer' });
  }
  if (event === 'stop' || event === 'Stop') {
    await onStop(sessionId);
  } else {
    await onPostToolUse(input, sessionId);
  }
  process.exit(0);
}
