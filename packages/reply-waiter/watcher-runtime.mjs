import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pauseFor } from 'node:timers/promises';
import {
  claimLock, mailbox, readJsonFile, releaseLock, safeName, sessionFor, stateFiles, wakeSession, writeJsonFile,
} from './wake-engine/index.mjs';

export const giveUpAfterMs = 24 * 60 * 60 * 1000;
export const stateDir = () => process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter');
export const configPath = name =>
  process.env[`REPLY_WAITER_${name.toUpperCase()}_CONFIG`] ?? path.join(os.homedir(), '.config', 'reply-waiter', `${name}.json`);
export const expandHome = (folder, home = os.homedir()) => (folder?.startsWith('~/') ? path.join(home, folder.slice(2)) : folder);

export function withStateLock(target, change) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const lock = `${target}.lock`;
  const giveUpAt = Date.now() + 5000;
  while (!claimLock(lock)) {
    if (Date.now() > giveUpAt) throw new Error(`Another process holds ${lock}.`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  try {
    return change();
  } finally {
    releaseLock(lock);
  }
}

export function projectStore(dir, name, field) {
  const sessionsFile = path.join(dir, `${name}-sessions.json`);
  const stateFile = path.join(dir, `${name}-watcher.json`);
  return {
    dir,
    box: mailbox({ files: stateFiles({ dir, pattern: `${name}-{kind}-{id}.json` }), fields: [field] }),
    sessions: () => readJsonFile(sessionsFile, {}),
    saveSessions: sessions => writeJsonFile(sessionsFile, sessions),
    state: () => readJsonFile(stateFile, {}),
    saveState: state => writeJsonFile(stateFile, state),
  };
}

export function routeProjects(projectKey, { events, projects, sessions, now }) {
  const byKey = new Map(projects.map(project => [projectKey(project), project]));
  const routed = new Map();
  const unrouted = [];
  for (const event of events) {
    const project = byKey.get(event.project);
    const target = project ? sessionFor(project, sessions, now) : null;
    if (!target) {
      unrouted.push(event);
      continue;
    }
    routed.set(target, [...(routed.get(target) ?? []), event]);
  }
  return { routed, unrouted };
}

export async function waitForPending(name, session, box, message) {
  const own = path.join(stateDir(), `${name}-session-${safeName(session)}.lock`);
  if (!claimLock(own)) return;
  try {
    const giveUpAt = Date.now() + giveUpAfterMs;
    while (Date.now() < giveUpAt) {
      const share = box.take('pending', session);
      if (share) {
        releaseLock(own);
        wakeSession(message(share));
      }
      await pauseFor(15000);
    }
  } finally {
    releaseLock(own);
  }
}
