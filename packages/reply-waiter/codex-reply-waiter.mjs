#!/usr/bin/env node
import { setTimeout as pauseFor } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { queueAgent, queueArgs } from './agents.mjs';
import { proxyEnabled } from './proxy-client.mjs';
import { recordUsage } from './usage-routing.mjs';
import { postWatchers, startQueue, watcherPolls } from './codex-watchers.mjs';
import { shellTools, argsOf } from './hook-input.mjs';
import { carryPosition, threadStore, startWatch, letGo, waitLifetimeMs, withDelivered } from './thread-routing.mjs';
import { hookFeatures, stateDir, watches } from './watcher-runtime.mjs';
import { exitWhenCodeChanges, isMainModule, readHookInput, stateFiles, withFileLock } from './wake-engine/index.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { countFailure, tellOnceADay } from './poll-failures.mjs';
import { recordThreadPoll } from './watcher-health.mjs';
import {
  failingNotice, joinReplies, missingKey, newReplies, stoppedNotice, repliesFor, postedComment, readAgentComments, rememberAgentComment,
  threadCredential, wakeMessage,
} from './reply-waiter.mjs';
import { peerStore, codexPeerStop, registerPeerSession } from './peer-messages.mjs';
import { admit, queueWake, runQueueCommand, startRelease, textAlert } from './wake-gate.mjs';
import { afterSnooze, confirmSent, kindsFrom } from './snooze.mjs';

export { queueArgs };

const pollMs = 30 * 1000;
const reporter = errorReporter({ hook: 'codex-reply-waiter' });
const reportFetchError = (error, service) => reporter.reportOnce(`${service}:${error.message}`, error, { service });
const defaultStopWaitSeconds = 3300;
const answeredWaitSeconds = 8;
const workerPassMs = 5 * 60 * 1000;
const scriptPath = fileURLToPath(import.meta.url);

export const queueMode = (env = process.env) => queueAgent !== 'codex' || (env.REPLY_WAITER_CODEX_MODE || 'queue') === 'queue';

const peerMode = () => {
  if (!queueMode()) return 'block';
  return queueAgent === 'opencode' && process.env.REPLY_WAITER_OPENCODE_SERVER ? 'own-server' : 'queue';
};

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
  return threads.filter(thread => now < afterSnooze(Date.parse(thread.postedAt) + waitLifetimeMs(thread), stateDir(), now));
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

export function deliverReply({ sessionId, thread, reply, ids = [reply.id], runQueue = runQueueCommand, now = Date.now }) {
  const keys = ids.map(id => `${thread.service}:${thread.threadId}:${id}`);
  const recordSent = entry => withFileLock(jsonFiles().fileFor('codex-sent', sessionId), () =>
    writeSent(sessionId, { ...readSent(sessionId), ...Object.fromEntries(keys.map(key => [key, entry])) }));
  const sent = readSent(sessionId);
  if (keys.every(key => sent[key]?.accepted)) {
    markAnswered(sessionId, thread, ids);
    return 'already-sent';
  }
  const { status, stderr } = queueWake(textAlert(queueMessage(thread, reply), ['reply'], { keptByCaller: true }), { session: sessionId, source: 'replies', runQueue });
  if (status === 'failed') {
    recordSent({ accepted: false, at: new Date(now()).toISOString(), error: stderr.trim() });
    return 'failed';
  }
  recordSent({ accepted: true, at: new Date(now()).toISOString(), ...(stderr.trim() ? { warning: stderr.trim() } : {}) });
  markAnswered(sessionId, thread, ids);
  return status === 'held' ? 'held' : 'accepted';
}

export const claimWorker = (sessionId, pid = process.pid) => workerFiles().claimLock('codex-worker', sessionId, pid);

const releaseWorker = sessionId => workerFiles().releaseLock('codex-worker', sessionId);

const mayTellIn = sessionId => service => tellOnceADay(jsonFiles(), sessionId, service, Date.now());

const noticeFrom = ({ thread, notice }) => textAlert(notice, kindsFrom(thread.service), { personal: true });

function markHandled(sessionId, { thread, lost, ids }) {
  if (lost) removePending(sessionId, thread);
  if (ids) markAnswered(sessionId, thread, ids);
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
        queueWake(noticeFrom(found), { session: sessionId, source: 'replies' });
        markHandled(sessionId, found);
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
  recordUsage(input, queueAgent, { names: restricted ? names : undefined });
  if (input.session_id && shellTools.test(input.tool_name ?? '')) {
    input = { ...input, cwd: argsOf(input).workdir ?? input.cwd };
    await postWatchers(input, restricted ? names : undefined);
  }
  const thread = postedComment(input, follows);
  if (!thread) return;
  const branch = thread.service === 'amadan' && thread.branch && watches('amadan', queueAgent);
  rememberAgentComment(sessionId, thread.commentId);
  if (branch) {
    const store = threadStore(stateDir());
    const watch = startWatch(store, { session: sessionId, thread, agent: queueAgent, now: Date.now() });
    if (watch) letGo(store, watch);
    return;
  }
  addPending(sessionId, thread);
  if (queueMode()) {
    startWorker(sessionId, args);
  }
}

const stopText = (sessionId, alert) => admit(alert, { session: sessionId, source: 'replies', tool: queueAgent })?.text;

function textFrom(sessionId, found) {
  if (found.other) return found.other;
  const text = stopText(sessionId, found.notice ? noticeFrom(found) : textAlert(wakeMessage(found.thread, found.reply), ['reply']));
  markHandled(sessionId, found);
  return text;
}

function continueTurn(text) {
  process.stdout.write(continueWith(text));
  confirmSent();
}

async function onStop(sessionId, input, args) {
  const { names, peers, follows, restricted } = hookFeatures(args);
  const queue = queueMode();
  if (queue) {
    startQueue(input, restricted ? names : undefined);
    startRelease(sessionId);
  }
  if (peers && queue && peerStore().awaiting(sessionId)) startWorker(sessionId, args);
  const interrupt = polling => () => (peers && codexPeerStop({ session: sessionId, queue, polling })) || (queue ? null : stopText(sessionId, null));
  const waiting = interrupt(false)();
  if (waiting) {
    continueTurn(waiting);
    return;
  }
  const threads = pendingThreads(sessionId, follows);
  const watchers = queue ? null : watcherPolls(input, restricted ? names : undefined);
  if (!threads.length && !watchers) return;
  const missing = new Map(threads.filter(thread => !threadCredential(thread.service, thread)).map(thread => {
    const { id, notice } = missingKey(thread);
    return [id, { notice, kinds: kindsFrom(thread.service) }];
  }));
  const unannounced = [...missing].filter(([id]) => claimNotice(sessionId, id)).map(([, entry]) => entry);
  if (unannounced.length > 0) {
    const notices = textAlert(unannounced.map(({ notice }) => notice).join('\n'), unannounced.flatMap(({ kinds }) => kinds), { personal: true });
    if (queueAgent === 'codex') {
      const text = stopText(sessionId, notices);
      if (text) {
        continueTurn(text);
        return;
      }
    } else {
      queueWake(notices, { session: sessionId, source: 'replies' });
    }
  }
  if (queue) {
    startRelease(sessionId);
    if (threads.some(thread => threadCredential(thread.service, thread))) startWorker(sessionId, args);
    return;
  }
  const once = !watchers && threads.every(thread => thread.answered);
  const seconds = Number(process.env.REPLY_WAITER_CODEX_WAIT_SECONDS);
  const chosenSeconds = Number.isFinite(seconds) && (watchers || seconds) ? seconds : defaultStopWaitSeconds;
  const waitSeconds = once ? Math.min(chosenSeconds, answeredWaitSeconds) : chosenSeconds;
  const deadline = Date.now() + waitSeconds * 1000;
  if (watchers && !watchers.claim()) return;
  const failures = new Map();
  const next = () => nextReply({
    threads: pendingThreads(sessionId, follows),
    watchers,
    credentialFor: threadCredential,
    agentCommentIds: () => readAgentComments(sessionId),
    deadline,
    failures,
    onFetchError: reportFetchError,
    onPoll: recordThreadPoll,
    mayTell: mayTellIn(sessionId),
    interrupt: interrupt(true),
    once,
  });
  let text;
  try {
    for (let found = await next(); found && !text; found = text ? null : await next()) {
      text = textFrom(sessionId, found);
    }
  } finally {
    watchers?.release();
  }
  if (text) continueTurn(text);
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
      registerPeerSession({ session: input.session_id, cwd: input.cwd, tool: queueAgent, mode: peerMode() });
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
