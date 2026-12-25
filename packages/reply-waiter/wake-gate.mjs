import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pauseFor } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  activeSnooze, afterSnooze, claimAbandoned, claimHeld, clockTime, confirmSent, getsThrough, heldFor, holdWakes, kindsFrom, returnUnsent,
} from './snooze.mjs';
import { agents, queueAgent, queueArgs } from './agents.mjs';
import { stopTracking, threadStore, trackAgain } from './thread-routing.mjs';
import { agent, codexPoll, giveUpAfterMs, schedulePoll, stateDir, watcherFiles } from './watcher-runtime.mjs';
import {
  ageOf, claimIdleMs, claimLock, isMainModule, readHolder, readJsonFile, releaseLock, releaseOwnLocks, safeName, stillHolds,
  touchSession, wakeSession, withFileLock, writeJsonFile,
} from './wake-engine/index.mjs';

const tickMs = 5 * 1000;
const queueRetryMs = 30 * 1000;
const startedBy = process.ppid;

export const textAlert = (text, kinds, { personal = false, keptByCaller = false } = {}) =>
  ({ entries: text ? [text] : [], kindsOf: () => kinds, render: texts => texts.join('\n'), personal, keptByCaller });

const nothing = textAlert(null, []);

export const eventAlert = ({ source, notices = [], events, kindsOf, render }) => ({
  entries: [...notices.map(notice => ({ notice })), ...events.map(event => ({ event }))],
  kindsOf: ({ notice, event }) => (notice ? kindsFrom(source) : kindsOf(event)),
  render: entries => [
    ...entries.flatMap(({ notice }) => notice ?? []),
    render(entries.flatMap(({ event }) => event ?? [])),
  ].filter(Boolean).join('\n'),
});

const listHeld = records => records.map(({ queuedAt, text }) => `[held ${clockTime(queuedAt)}]\n${text}`);

const howMany = records => `${records.length} ${records.length === 1 ? 'update' : 'updates'}`;

const repeatWarning = records => records.some(({ interrupted }) => interrupted)
  && 'An earlier delivery was cut short before it was confirmed, so you may have seen some of this already.';

const heldMessage = records => records.length > 0 && [
  `A snooze held ${howMany(records)} for this session, so here is everything together. Things may have moved on since, so check the current state before you act.`,
  ...listHeld(records),
].join('\n\n');

const claimedMessage = records => [
  repeatWarning(records),
  heldMessage(records.filter(({ fresh }) => !fresh)),
  ...records.filter(({ fresh }) => fresh).map(({ text }) => text),
].filter(Boolean).join('\n\n');

const abandonedMessage = records => [
  ...[repeatWarning(records) || []].flat(),
  `A snooze held ${howMany(records)} for a session that has ended or gone quiet. Carry on with what fits your work; otherwise tell the person.`,
  ...listHeld(records),
].join('\n\n');

function hold(alert, entries, { session, source, tool, fresh }) {
  const text = alert.render(entries);
  if (!text) return;
  const threads = alert.tracked ? entries : [];
  holdWakes(session, [{
    text, source, tool,
    kinds: [...new Set(entries.flatMap(alert.kindsOf))],
    ...(fresh && { fresh }),
    ...(alert.personal && { personal: true }),
    ...(threads.length > 0 && tool === 'claude' && { threads }),
  }]);
  if (threads.length > 0) stopTracking(threadStore(stateDir()), session, threads, Date.now());
}

const track = (session, records) =>
  trackAgain(threadStore(stateDir()), session, records.flatMap(({ threads = [] }) => threads), Date.now());

export function keepAlert(alert, context) {
  const snooze = activeSnooze();
  const { passing = [], blocked = [] } = Object.groupBy(alert.entries, entry => (getsThrough(snooze, alert.kindsOf(entry)) ? 'passing' : 'blocked'));
  if (blocked.length > 0) hold(alert, blocked, context);
  const journaled = context.tool !== 'claude' && context.release !== false && !alert.keptByCaller;
  if (!journaled) return passing;
  if (passing.length > 0) hold(alert, passing, { ...context, fresh: true });
  return [];
}

export function admit(alert, context) {
  const { kindsOf, render } = alert ?? nothing;
  const passing = keepAlert(alert ?? nothing, context);
  const fresh = passing.length > 0 && render(passing);
  const records = context.release === false ? [] : claimHeld(context.session);
  const text = [claimedMessage(records), fresh].filter(Boolean).join('\n\n');
  return text ? { text, records, kinds: [...new Set(passing.flatMap(kindsOf))] } : null;
}

function keepLive(session, now = Date.now()) {
  const dir = stateDir();
  if (!activeSnooze(dir, now) || !fs.existsSync(dir)) return;
  const at = new Date(now).toISOString();
  for (const name of fs.readdirSync(dir).filter(entry => entry.endsWith('-sessions.json'))) {
    const file = path.join(dir, name);
    const stale = sessions => sessions?.[session] && ageOf(sessions[session].seenAt, now) > claimIdleMs / 2;
    if (!stale(readJsonFile(file))) continue;
    withFileLock(file, () => writeJsonFile(file, touchSession(readJsonFile(file, {}), session, { at })));
  }
}

export function wakeGate({ session, source, accepts = () => true }) {
  const attended = () => !codexPoll && process.ppid === startedBy;
  const deliver = ({ text, kinds, records }) => {
    if (!codexPoll) {
      return wakeSession(text, { exit: code => {
        track(session, records);
        confirmSent();
        releaseOwnLocks(stateDir());
        process.exit(code);
      } });
    }
    const [, , , owner, name] = process.argv;
    watcherFiles(owner).writeJson('ready', name, { text, kinds });
    process.exit(0);
  };
  const admitted = alert => admit(alert, { session, source, tool: agent, release: attended() });
  const wake = alert => {
    const ready = admitted(alert);
    if (ready) deliver(ready);
  };
  const adopt = () => {
    const records = claimAbandoned(session, record =>
      record.tool === agent && record.source === source && !record.personal && accepts(record));
    if (records.length > 0) deliver({ text: abandonedMessage(records), records });
  };
  const holding = () => attended() && heldFor(session).length > 0;
  const pause = async ms => {
    if (attended()) {
      keepLive(session);
      adopt();
    }
    let left = ms;
    while (holding() && left > 0) {
      wake(null);
      const slice = Math.min(left, tickMs);
      await pauseFor(slice);
      left -= slice;
    }
    if (left > 0) await pauseFor(left);
    if (holding()) wake(null);
  };
  const settle = async () => {
    await pause(0);
    const lock = path.join(stateDir(), `snooze-wait-${safeName(session)}.lock`);
    while (holding() && claimLock(lock)) {
      await pause(tickMs);
      releaseLock(lock);
    }
  };
  return { admit: admitted, deliver, wake, pause, settle };
}

export async function waitForPending(name, session, { gate, lock, take, alert, giveUpAt = Date.now() + giveUpAfterMs }) {
  const own = path.join(stateDir(), `${name}-session-${safeName(session)}.lock`);
  if (!claimLock(own)) return false;
  try {
    while (Date.now() < afterSnooze(giveUpAt)) {
      const polling = claimLock(lock);
      const share = take();
      if (share) gate.wake(await alert(share));
      if (polling) return true;
      if (schedulePoll(15000)) break;
      await gate.pause(15000);
    }
    return false;
  } finally {
    releaseLock(own);
  }
}

export const runQueueCommand = (args, tool = queueAgent) => {
  const { binEnv, timeoutMs } = agents[tool].queue;
  const { REPLY_WAITER_AGENT, ...env } = process.env;
  const result = spawnSync(env[binEnv] ?? tool, args, { encoding: 'utf8', env, timeout: timeoutMs, killSignal: 'SIGKILL' });
  return { status: result.status ?? 1, stderr: `${result.stderr ?? ''}${result.error?.message ?? ''}` };
};

const releaseLockFile = session => path.join(stateDir(), `snooze-release-${safeName(session)}.lock`);

export function startRelease(session, tool = queueAgent) {
  const lock = releaseLockFile(session);
  if (heldFor(session).length === 0 || stillHolds(lock, readHolder(lock))) return;
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'release', session, tool], { detached: true, stdio: 'ignore' }).unref();
}

export function queueWake(alert, { session, source, tool = queueAgent, runQueue = runQueueCommand, env = process.env }) {
  const ready = admit(alert, { session, source, tool });
  let status;
  let stderr = '';
  try {
    if (ready) ({ status, stderr = '' } = runQueue(queueArgs(session, ready.text, env, tool), tool));
  } finally {
    if (status === 0) confirmSent();
    else returnUnsent();
  }
  const waiting = heldFor(session);
  if (!ready || status === 0 || waiting.some(({ fresh }) => !fresh)) startRelease(session, tool);
  if (ready) return { status: status === 0 ? 'sent' : 'failed', stderr };
  return { status: waiting.length > 0 ? 'held' : 'nothing', stderr };
}

async function releaseWhenOver(session, tool) {
  const lock = releaseLockFile(session);
  const giveUpAt = Date.now() + giveUpAfterMs;
  while (heldFor(session).length > 0 && Date.now() < afterSnooze(giveUpAt) && claimLock(lock)) {
    keepLive(session);
    const { status } = queueWake(null, { session, tool });
    await pauseFor(status === 'failed' ? queueRetryMs : tickMs);
    releaseLock(lock);
  }
}

if (isMainModule(import.meta.url) && process.argv[2] === 'release') {
  await releaseWhenOver(process.argv[3], process.argv[4]);
}
