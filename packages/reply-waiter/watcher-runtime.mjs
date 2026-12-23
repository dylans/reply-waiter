import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pauseFor } from 'node:timers/promises';
import {
  claimLock, mailbox, readJsonFile, releaseLock, safeName, sessionFor, stateFiles, wakeSession, withFileLock, writeJsonFile,
} from './wake-engine/index.mjs';
import { installGroups, providers } from './presets.mjs';

export const giveUpAfterMs = 24 * 60 * 60 * 1000;
export const failedPollsBeforeNotice = 3;
export const lastLine = error => String(error.message).trim().split('\n').at(-1);

export function failureNotice(file, error, now = new Date().toISOString(), describe, mayTell) {
  if (!error) {
    fs.rmSync(file, { force: true });
    return null;
  }
  const { since = now, count = 0, told = false } = readJsonFile(file, {});
  const tell = count + 1 >= failedPollsBeforeNotice && (mayTell ? mayTell() : !told);
  writeJsonFile(file, { since, count: count + 1, told: told || tell });
  return tell ? describe(since, lastLine(error)) : null;
}

export const stateDir = () => process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter');
export const configPath = (name, home = os.homedir()) =>
  process.env[`REPLY_WAITER_${name.toUpperCase()}_CONFIG`] ?? path.join(home, '.config', 'reply-waiter', `${name}.json`);
export const watcherNames = ['github', 'gitlab', 'slack', 'amadan', 'sentry', 'deploy', 'granola'];
export const sourceName = name => providers[name]?.watcher ?? name;

export function hookFeatures(args) {
  const restricted = args[0] === '--only';
  const requested = restricted ? (args[1] ?? '').split(',') : [];
  const selected = requested.flatMap(name => Object.hasOwn(installGroups, name) ? installGroups[name] : name);
  const names = restricted ? selected.map(sourceName) : args;
  const services = new Set(selected.flatMap(name => providers[name]?.services ?? []));
  const follows = service => !restricted || services.has(service);
  const has = name => !restricted || names.includes(name);
  return { names, follows, peers: has('peers'), amadan: has('amadan'), restricted };
}

export const recordsToolUse = name => ['github', 'gitlab', 'amadan', 'deploy', 'sentry', 'granola'].includes(name);
export const codexPoll = process.argv[2] === 'codex-poll';
export const agent = codexPoll || (process.argv[2] === 'post' && process.argv[3] === 'codex') ? 'codex' : 'claude';

export function watches(name, tool = agent, home) {
  const agents = readJsonFile(configPath(name, home))?.agents;
  return !Array.isArray(agents) || agents.includes(tool);
}

export const watcherFiles = session => stateFiles({
  dir: path.join(stateDir(), 'codex-wakes', safeName(session)),
  pattern: '{kind}-{id}.json',
});

export function wakeWatcher(message) {
  if (!codexPoll) return wakeSession(message);
  const [, , , session, name] = process.argv;
  watcherFiles(session).writeJson('ready', name, message);
  process.exit(0);
}

export function schedulePoll(ms) {
  if (!codexPoll) return process.argv[2] === '--once';
  fs.writeSync(1, String(ms));
  return true;
}

export const expandHome = (folder, home = os.homedir()) => (folder?.startsWith('~/') ? path.join(home, folder.slice(2)) : folder);

export function updateSessions(store, change) {
  return withFileLock(store.sessionsFile, () => store.saveSessions(change(store.sessions())));
}

export function projectStore(dir, name, field) {
  const sessionsFile = path.join(dir, `${name}-sessions.json`);
  const stateFile = path.join(dir, `${name}-watcher.json`);
  return {
    dir, sessionsFile,
    box: mailbox({ files: stateFiles({ dir, pattern: `${name}-{kind}-{id}.json` }), fields: [field] }),
    sessions: () => readJsonFile(sessionsFile, {}),
    saveSessions: sessions => writeJsonFile(sessionsFile, sessions),
    state: () => readJsonFile(stateFile, {}),
    saveState: state => writeJsonFile(stateFile, state),
  };
}

export function routeProjects(projectKey, { events, projects, sessions, now, ownerOf = () => null, routerFor }) {
  const byKey = new Map(projects.map(project => [projectKey(project), project]));
  const routed = new Map();
  const unrouted = [];
  for (const event of events) {
    const project = byKey.get(event.project);
    const router = routerFor?.(event);
    const pick = live => sessionFor(project, live, now);
    const target = project ? ownerOf(event) ?? (router ? router.choose(pick) : pick(sessions)) : null;
    if (!target && project && router?.automatic) {
      router.hold([event]);
      if (pick(sessions)) continue;
    }
    if (!target) {
      unrouted.push(event);
      continue;
    }
    routed.set(target, [...(routed.get(target) ?? []), event]);
  }
  return { routed, unrouted };
}

export async function waitForPending(name, session, { lock, take, message, giveUpAt = Date.now() + giveUpAfterMs }) {
  const own = path.join(stateDir(), `${name}-session-${safeName(session)}.lock`);
  if (!claimLock(own)) return false;
  let polling = false;
  try {
    while (Date.now() < giveUpAt) {
      polling = claimLock(lock);
      const share = take();
      const text = share && await message(share);
      if (text) {
        if (polling) releaseLock(lock);
        releaseLock(own);
        wakeWatcher(text);
      }
      if (polling) return true;
      if (schedulePoll(15000)) break;
      await pauseFor(15000);
    }
    return false;
  } finally {
    releaseLock(own);
  }
}
