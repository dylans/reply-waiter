#!/usr/bin/env node
import { setTimeout as pauseFor } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { proxyEnabled } from './proxy-client.mjs';
import { recordUsage } from './usage-routing.mjs';
import { postWatchers, startQueue, watcherPolls } from './codex-watchers.mjs';
import { shellTools, argsOf } from './hook-input.mjs';
import { carryPosition, threadStore, startWatch, letGo, withDelivered } from './thread-routing.mjs';
import { hookFeatures, stateDir, watches } from './watcher-runtime.mjs';
import { exitWhenCodeChanges, isMainModule, readHookInput, stateFiles, withFileLock } from './wake-engine/index.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { countFailure, tellOnceADay } from './poll-failures.mjs';
import { recordThreadPoll } from './watcher-health.mjs';
import {
  failingNotice, joinReplies, missingKeyNotice, newReplies, stoppedNotice, repliesFor, postedComment, readAgentComments, rememberAgentComment,
  threadCredential, wakeMessage,
} from './reply-waiter.mjs';
import { peerStore, codexPeerStop, queueArgs, registerPeerSession, runCodexQueue } from './peer-messages.mjs';

export { queueArgs };

const pollMs = 30 * 1000;
const threadLifetimeMs = 24 * 60 * 60 * 1000;
const reporter = errorReporter({ hook: 'codex-reply-waiter' });
const reportFetchError = (error, service) => reporter.reportOnce(`${service}:${error.message}`, error, { service });
const defaultStopWaitSeconds = 3300;
const answeredWaitSeconds = 8;
const workerPassMs = 5 * 60 * 1000;
const scriptPath = fileURLToPath(import.meta.url);

export const queueMode = (env = process.env) => (env.REPLY_WAITER_CODEX_MODE || 'queue') === 'queue';

const jsonFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}.json' });

const markerFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}' });

const workerFiles = () => stateFiles({ dir: stateDir(), pattern: '{kind}-{id}.pid' });

export function readPending(sessionId) {
  return jsonFiles().readJson('codex-pending', sessionId, []);
}

const changePending = (sessionId, change) =>
  withFileLock(jsonFiles().fileFor('codex-pending', sessionId), () =>
    jsonFiles().writeJson('codex-pending', sessionId, change(readPending(sessionId))));

const sameThread = (a, b) => a.service === b.service && a.threadId === b.threadId;

export function addPending(sessionId, thread) {
  changePending(sessionId, pending => {
    const [earlier] = liveThreads(pending.filter(item => sameThread(item, thread)));
    const others = pending.filter(item => !sameThread(item, thread) && (!item.answered || liveThreads([item]).length > 0));
    return [...others, earlier ? carryPosition(earlier, thread) : thread];
  });
}

const sameRegistration = (a, b) =>
  sameThread(a, b) && a.commentId === b.commentId;

export function removePending(sessionId, thread) {
  changePending(sessionId, pending => pending.filter(item => !sameRegistration(item, thread)));
}

function markAnswered(sessionId, thread, ids) {
  changePending(sessionId, pending =>
    pending.map(item => {
      if (!sameThread(item, thread)) return item;
      return { ...withDelivered(item, ids), ...(sameRegistration(item, thread) ? { answered: true } : {}) };
    }));
}

export function liveThreads(threads, now = Date.now()) {
  return threads.filter(thread => now - Date.parse(thread.postedAt) < threadLifetimeMs);
}

const fetchRepliesFor = (thread, credential, budget) => {
  if (!budget) return repliesFor(thread, credential);
  const limit = AbortSignal.timeout(Math.max(1, Math.floor(Math.min(8000, budget))));
  if (credential?.provider) return repliesFor(thread, { ...credential, signal: limit });
  return repliesFor(thread, credential, (url, init = {}) =>
    fetch(url, { ...init, signal: init.signal ? AbortSignal.any([limit, init.signal]) : limit }),
  );
};

export async function nextReply({
  threads,
  credentialFor,
  fetchReplies = fetchRepliesFor,
  agentCommentIds,
  deadline,
  pause = pauseFor,
  now = Date.now,
  onFetchError = () => {},
  onPoll = () => {},
  interrupt = () => null,
  watchers = null,
  failures = new Map(),
  mayTell = () => true,
  once = false,
}) {
  const watched = threads.filter(thread => credentialFor(thread.service, thread));
  let checkThreadsAt = 0;
  while ((watched.length || watchers?.active()) && now() < deadline) {
    const other = interrupt();
    if (other) {
      return { other };
    }
    if (watchers?.active()) {
      const message = await watchers.poll(deadline);
      if (message) return { other: message };
    }
    const due = watched.length && now() >= checkThreadsAt;
    for (const thread of due ? watched : []) {
      if (now() >= deadline) return null;
      const key = `${thread.service}:${thread.threadId}`;
      let failed = null;
      const replies = await fetchReplies(thread, credentialFor(thread.service, thread), watchers || once ? deadline - now() : null).catch(error => {
        onPoll(thread.service, error);
        onFetchError(error, thread.service);
        failed = error;
        return [];
      });
      if (failed) {
        const { lost, tell, ...counted } = countFailure(failures.get(key), failed);
        failures.set(key, counted);
        if (lost) return { thread, lost, notice: stoppedNotice(thread, failed) };
        if (tell && mayTell(thread.service)) return { thread, notice: failingNotice(thread.service, failed) };
        continue;
      }
      onPoll(thread.service);
      failures.delete(key);
      const incoming = newReplies(replies, thread, agentCommentIds());
      if (incoming.length > 0) {
        return { thread, reply: joinReplies(incoming), ids: incoming.map(item => item.id) };
      }
    }
    if (due) checkThreadsAt = now() + pollMs;
    if (due && once) break;
    if (!watched.length && !watchers?.active()) break;
    await pause(Math.max(0, Math.min(pollMs, deadline - now(), watched.length ? checkThreadsAt - now() : Infinity, watchers?.delay() ?? Infinity)));
  }
  return null;
}

export const continueWith = reason => JSON.stringify({ decision: 'block', reason });

const claimNotice = (sessionId, service) => markerFiles().claimOnce('codex-notice', `${sessionId}-${service}`, '');

const readSent = sessionId => jsonFiles().readJson('codex-sent', sessionId, {});

const writeSent = (sessionId, sent) => jsonFiles().writeJson('codex-sent', sessionId, sent);

const queueMessage = (thread, reply) =>
  [wakeMessage(thread, reply), `(${thread.service} reply ${reply.id} on thread ${thread.threadId})`].join('\n');

export function deliverReply({ sessionId, thread, reply, ids = [reply.id], runQueue = runCodexQueue, now = Date.now }) {
  const keys = ids.map(id => `${thread.service}:${thread.threadId}:${id}`);
  const recordSent = entry => withFileLock(jsonFiles().fileFor('codex-sent', sessionId), () =>
    writeSent(sessionId, { ...readSent(sessionId), ...Object.fromEntries(keys.map(key => [key, entry])) }));
  const sent = readSent(sessionId);
  if (keys.every(key => sent[key]?.accepted)) {
    markAnswered(sessionId, thread, ids);
    return 'already-sent';
  }
  const { status, stderr } = runQueue(queueArgs(sessionId, queueMessage(thread, reply)));
  if (status !== 0) {
    recordSent({ accepted: false, at: new Date(now()).toISOString(), error: stderr.trim() });
    return 'failed';
  }
  recordSent({ accepted: true, at: new Date(now()).toISOString(), ...(stderr.trim() ? { warning: stderr.trim() } : {}) });
  markAnswered(sessionId, thread, ids);
  return 'accepted';
}

export const claimWorker = (sessionId, pid = process.pid) => workerFiles().claimLock('codex-worker', sessionId, pid);

const releaseWorker = sessionId => workerFiles().releaseLock('codex-worker', sessionId);

const mayTellIn = sessionId => service => tellOnceADay(jsonFiles(), sessionId, service, Date.now());

function noticeFrom(sessionId, { thread, notice, lost }) {
  if (lost) removePending(sessionId, thread);
  return notice;
}

const startWorker = (sessionId, args) => {
  spawn(process.execPath, [scriptPath, 'watch', sessionId, ...args], { detached: true, stdio: 'ignore' }).unref();
};

const pendingThreads = (sessionId, follows) =>
  liveThreads(readPending(sessionId)).filter(thread => follows(thread.service));

async function watch(sessionId, { peers, follows }) {
  if (!claimWorker(sessionId)) {
    return;
  }
  const failures = new Map();
  try {
    for (;;) {
      if (peers) codexPeerStop({ session: sessionId, queue: true, polling: true });
      const threads = pendingThreads(sessionId, follows).filter(thread => threadCredential(thread.service, thread));
      if (threads.length === 0) {
        if (peers && peerStore().awaiting(sessionId)) {
          await pauseFor(pollMs);
          continue;
        }
        return;
      }
      const found = await nextReply({
        threads,
        credentialFor: threadCredential,
        agentCommentIds: () => readAgentComments(sessionId),
        deadline: Date.now() + workerPassMs,
        interrupt: () => peers && codexPeerStop({ session: sessionId, queue: true, polling: true }),
        onFetchError: reportFetchError,
        failures,
        onPoll: recordThreadPoll,
        mayTell: mayTellIn(sessionId),
      });
      if (found?.notice) {
        runCodexQueue(queueArgs(sessionId, noticeFrom(sessionId, found)));
        continue;
      }
      if (found && deliverReply({ sessionId, ...found }) === 'failed') {
        await pauseFor(pollMs);
      }
    }
  } finally {
    releaseWorker(sessionId);
  }
}

async function onPostToolUse(input, sessionId, args) {
  const { follows, names, restricted } = hookFeatures(args);
  recordUsage(input, 'codex', { names: restricted ? names : undefined });
  if (input.session_id && shellTools.test(input.tool_name ?? '')) {
    input = { ...input, cwd: argsOf(input).workdir ?? input.cwd };
    await postWatchers(input, restricted ? names : undefined);
  }
  const thread = postedComment(input, follows);
  if (!thread) return;
  const branch = thread.service === 'amadan' && thread.branch && watches('amadan', 'codex');
  rememberAgentComment(sessionId, thread.commentId);
  if (branch) {
    const store = threadStore(stateDir());
    const watch = startWatch(store, { session: sessionId, thread, agent: 'codex', now: Date.now() });
    if (watch) letGo(store, watch);
    return;
  }
  addPending(sessionId, thread);
  if (queueMode()) {
    startWorker(sessionId, args);
  }
}

async function onStop(sessionId, input, args) {
  const { names, peers, follows, restricted } = hookFeatures(args);
  if (queueMode()) startQueue(input, restricted ? names : undefined);
  if (peers && queueMode() && peerStore().awaiting(sessionId)) startWorker(sessionId, args);
  const peer = peers && codexPeerStop({ session: sessionId, queue: queueMode() });
  if (peer) {
    process.stdout.write(continueWith(peer));
    return;
  }
  const threads = pendingThreads(sessionId, follows);
  const watchers = queueMode() ? null : watcherPolls(input, restricted ? names : undefined);
  if (!threads.length && !watchers) return;
  const missing = [...new Set(threads.filter(thread => !threadCredential(thread.service, thread)).map(thread => thread.service))];
  const unannounced = missing.filter(service => claimNotice(sessionId, service));
  if (unannounced.length > 0) {
    process.stdout.write(continueWith(unannounced.map(missingKeyNotice).join('\n')));
    return;
  }
  if (queueMode()) {
    if (threads.some(thread => threadCredential(thread.service, thread))) startWorker(sessionId, args);
    return;
  }
  const once = !watchers && threads.every(thread => thread.answered);
  const seconds = Number(process.env.REPLY_WAITER_CODEX_WAIT_SECONDS);
  const chosenSeconds = Number.isFinite(seconds) && (watchers || seconds) ? seconds : defaultStopWaitSeconds;
  const waitSeconds = once ? Math.min(chosenSeconds, answeredWaitSeconds) : chosenSeconds;
  if (watchers && !watchers.claim()) return;
  let found;
  try {
    found = await nextReply({
      threads,
      watchers,
      credentialFor: threadCredential,
      agentCommentIds: () => readAgentComments(sessionId),
      deadline: Date.now() + waitSeconds * 1000,
      onFetchError: reportFetchError,
      onPoll: recordThreadPoll,
      mayTell: mayTellIn(sessionId),
      interrupt: () => peers && codexPeerStop({ session: sessionId, queue: false, polling: true }),
      once,
    });
  } finally {
    watchers?.release();
  }
  if (found?.other) {
    process.stdout.write(continueWith(found.other));
  } else if (found?.notice) {
    process.stdout.write(continueWith(noticeFrom(sessionId, found)));
  } else if (found) {
    markAnswered(sessionId, found.thread, found.ids);
    process.stdout.write(continueWith(wakeMessage(found.thread, found.reply)));
  }
}

if (isMainModule(import.meta.url)) {
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  if (process.argv[2] === 'watch') {
    await watch(process.argv[3], hookFeatures(process.argv.slice(4)));
    process.exit(0);
  }
  const input = readHookInput();
  if (!proxyEnabled() && process.env.REPLY_WAITER_LOG) {
    fs.appendFileSync(process.env.REPLY_WAITER_LOG, `${JSON.stringify(input)}\n`, { mode: 0o600 });
  }
  const sessionId = input.session_id ?? 'session';
  const event = process.argv[2] ?? input.hook_event_name;
  const args = process.argv.slice(3);
  if (hookFeatures(args).peers) {
    try {
      registerPeerSession({ session: input.session_id, cwd: input.cwd, tool: 'codex', mode: queueMode() ? 'queue' : 'block' });
    } catch (error) {
      reporter.reportOnce(`peer-register:${error.message}`, error, { service: 'peer' });
    }
  }
  if (event === 'stop' || event === 'Stop') {
    await onStop(sessionId, input, args);
  } else {
    await onPostToolUse(input, sessionId, args);
  }
  process.exit(0);
}
