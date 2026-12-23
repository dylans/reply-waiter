import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pauseFor } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { activeSnooze, afterSnooze, clockTime, getsThrough, heldFor, holdWakes, kindsFrom, takeAbandoned, takeHeld } from './snooze.mjs';
import { stopTracking, threadStore, trackAgain } from './thread-routing.mjs';
import { agent, codexPoll, giveUpAfterMs, schedulePoll, stateDir, watcherFiles } from './watcher-runtime.mjs';
import {
  ageOf, claimIdleMs, claimLock, isMainModule, readHolder, readJsonFile, releaseLock, releaseOwnLocks, safeName, stillHolds,
  touchSession, wakeSession, withFileLock, writeJsonFile,
} from './wake-engine/index.mjs';

const tickMs = 5 * 1000;
const queueRetryMs = 30 * 1000;
const startedBy = process.ppid;

export const textAlert = (text, kinds, { personal = false } = {}) =>
  ({ entries: text ? [text] : [], kindsOf: () => kinds, render: texts => texts.join('\n'), personal });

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

const heldMessage = records => records.length > 0 && [
  `A snooze held ${howMany(records)} for this session. It is over, so here is everything together. Things may have moved on since, so check the current state before you act.`,
  ...listHeld(records),
].join('\n\n');

const abandonedMessage = records => [
  `A snooze held ${howMany(records)} for a session that has ended or gone quiet. Carry on with what fits your work; otherwise tell the person.`,
  ...listHeld(records),
].join('\n\n');

function hold(alert, blocked, { session, source, tool }) {
  const text = alert.render(blocked);
  if (!text) return;
  const threads = alert.tracked ? blocked : [];
  holdWakes(session, [{
    text, source, tool,
    kinds: [...new Set(blocked.flatMap(alert.kindsOf))],
    ...(alert.personal && { personal: true }),
    ...(threads.length > 0 && tool === 'claude' && { threads }),
  }]);
  if (threads.length > 0) stopTracking(threadStore(stateDir()), session, threads, Date.now());
}

const track = (session, records) =>
  trackAgain(threadStore(stateDir()), session, records.flatMap(({ threads = [] }) => threads), Date.now());

export function admit(alert, { session, source, tool, release = true }) {
  const snooze = activeSnooze();
  const { entries, kindsOf, render } = alert ?? nothing;
  const { passing = [], blocked = [] } = Object.groupBy(entries, entry => (getsThrough(snooze, kindsOf(entry)) ? 'passing' : 'blocked'));
  if (blocked.length > 0) hold(alert, blocked, { session, source, tool });
  const fresh = passing.length > 0 && render(passing);
  const held = release && !snooze ? takeHeld(session) : [];
  const text = [heldMessage(held), fresh].filter(Boolean).join('\n\n');
  if (!text) return null;
  track(session, held);
  return { text, kinds: [...new Set(passing.flatMap(kindsOf))], undo: () => holdWakes(session, held) };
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
  const deliver = ({ text, kinds }) => {
    if (!codexPoll) {
      releaseOwnLocks(stateDir());
      return wakeSession(text);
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
    const records = takeAbandoned(session, record =>
      record.tool === agent && record.source === source && !record.personal && accepts(record));
    if (records.length === 0) return;
    track(session, records);
    deliver({ text: abandonedMessage(records) });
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

export const queueArgs = (sessionId, message, env = process.env) => [
  'queue',
  '--thread',
  sessionId,
  '--message',
  message,
  ...(env.REPLY_WAITER_CODEX_RESUME === '1' ? ['--resume'] : []),
];

export const runCodexQueue = args => {
  const result = spawnSync(process.env.REPLY_WAITER_CODEX_BIN ?? 'codex', args, { encoding: 'utf8' });
  return { status: result.status ?? 1, stderr: `${result.stderr ?? ''}${result.error?.message ?? ''}` };
};

const releaseLockFile = session => path.join(stateDir(), `snooze-release-${safeName(session)}.lock`);

export function startRelease(session) {
  const lock = releaseLockFile(session);
  if (heldFor(session).length === 0 || stillHolds(lock, readHolder(lock))) return;
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'release', session], { detached: true, stdio: 'ignore' }).unref();
}

export function queueWake(alert, { session, source, runQueue = runCodexQueue, env = process.env }) {
  const ready = admit(alert, { session, source, tool: 'codex' });
  const { status, stderr = '' } = ready ? runQueue(queueArgs(session, ready.text, env)) : {};
  if (ready && status !== 0) ready.undo();
  startRelease(session);
  if (ready) return { status: status === 0 ? 'sent' : 'failed', stderr };
  return { status: alert?.entries.length > 0 ? 'held' : 'nothing', stderr };
}

async function releaseWhenOver(session) {
  const lock = releaseLockFile(session);
  while (heldFor(session).length > 0 && claimLock(lock)) {
    keepLive(session);
    const { status } = queueWake(null, { session });
    await pauseFor(status === 'failed' ? queueRetryMs : tickMs);
    releaseLock(lock);
  }
}

if (isMainModule(import.meta.url) && process.argv[2] === 'release') {
  await releaseWhenOver(process.argv[3]);
}
