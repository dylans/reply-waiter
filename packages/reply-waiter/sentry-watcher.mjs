#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { folderRepo, sessionRepo } from './github-watcher.mjs';
import { modeFor, muteKind, readProfile, recordOff } from './presets.mjs';
import { accessToken } from './reply-waiter.mjs';
import {
  claimLock,
  exitWhenCodeChanges,
  isLive,
  isMainModule,
  mailbox,
  readHookInput,
  readJsonFile,
  releaseLock,
  safeName,
  stateFiles,
  touchSession,
  unreadAfterMs,
  wakeSession,
  writeJsonFile,
} from './wake-engine/index.mjs';

export const eventTypes = ['new', 'regression', 'spike', 'assigned'];
const defaultPollSeconds = 120;
const defaultSpike = { events: 100, minutes: 60 };
const wakeFallbackMs = 60 * 60 * 1000;
const wakeLongPollSeconds = 25;
const giveUpAfterMs = 24 * 60 * 60 * 1000;
const keptSamplesMs = 24 * 60 * 60 * 1000;

const stateDir = () => process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter');

const configPath = () =>
  process.env.REPLY_WAITER_SENTRY_CONFIG ?? path.join(os.homedir(), '.config', 'reply-waiter', 'sentry.json');

const expandHome = (folder, home = os.homedir()) => (folder?.startsWith('~/') ? path.join(home, folder.slice(2)) : folder);

const eventSwitches = events => {
  const chosen = events ?? {};
  return {
    new: chosen.new !== false,
    regression: chosen.regression !== false,
    spike: chosen.spike === false ? false : { ...defaultSpike, ...(typeof chosen.spike === 'object' ? chosen.spike : {}) },
    assigned: chosen.assigned !== false,
  };
};

export function readConfig(file = configPath(), home = os.homedir()) {
  const config = readJsonFile(file, null);
  const instances = config?.instances ?? {};
  const projects = (config?.projects ?? [])
    .filter(project => instances[project.instance]?.url && instances[project.instance]?.org && project.project)
    .map(project => ({ ...project, folder: expandHome(project.folder, home) ?? null, repo: project.repo ?? null }));
  if (projects.length === 0) {
    return null;
  }
  return {
    instances,
    projects,
    events: eventSwitches(config.events),
    me: [config.me ?? []].flat().map(value => String(value).toLowerCase()),
    source: config.source === 'wake' ? 'wake' : 'poll',
    pollSeconds: config.pollSeconds ?? defaultPollSeconds,
  };
}

const keychainItem = (service, run = execFileSync) => {
  try {
    return run('security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5 * 1000,
    }).trim() || undefined;
  } catch {
    return undefined;
  }
};

export const tokenEnvName = instance => `REPLY_WAITER_${instance.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_TOKEN`;

export const instanceToken = (instance, env = process.env, readKeychain = keychainItem) =>
  env[tokenEnvName(instance)] || readKeychain(`reply-waiter-${instance}`) || undefined;

export const projectKey = project => `${project.instance}:${project.project}`;

export function issuesUrl(instance, project) {
  const base = instance.url.replace(/\/+$/, '');
  const query = new URLSearchParams({ query: 'is:unresolved', sort: 'date', limit: '100' });
  return `${base}/api/0/projects/${encodeURIComponent(instance.org)}/${encodeURIComponent(project.project)}/issues/?${query}`;
}

export async function fetchIssues({ instance, project, token, fetchImpl = fetch }) {
  const response = await fetchImpl(issuesUrl(instance, project), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw new Error(`${project.instance} answered ${response.status}`);
  }
  const issues = await response.json();
  return Array.isArray(issues) ? issues : [];
}

const countOf = issue => Number(issue.count ?? 0) || 0;

const assigneeNames = assigned =>
  assigned ? [assigned.email, assigned.username, assigned.name, assigned.id].filter(Boolean).map(value => String(value).toLowerCase()) : [];

const isMine = (issue, me) => me.length > 0 && assigneeNames(issue.assignedTo).some(name => me.includes(name));

const issueRef = issue => ({
  id: String(issue.id),
  shortId: issue.shortId ?? null,
  title: issue.title ?? issue.metadata?.title ?? 'Untitled issue',
  culprit: issue.culprit ?? null,
  level: issue.level ?? null,
  count: countOf(issue),
  permalink: issue.permalink ?? null,
});

export function issueEvents({ project, issues, state, events, me = [], now }) {
  const nowMs = Date.parse(now);
  if (!state) {
    const remembered = Object.fromEntries(
      issues.map(issue => [String(issue.id), { open: true, mine: isMine(issue, me), samples: [[nowMs, countOf(issue)]], spikedAt: null }]),
    );
    return { events: [], state: { since: now, issues: remembered } };
  }
  const found = [];
  const known = state.issues ?? {};
  const next = {};
  const listed = new Set();
  for (const issue of issues) {
    const id = String(issue.id);
    listed.add(id);
    const before = known[id];
    const count = countOf(issue);
    const mine = isMine(issue, me);
    const samples = [...(before?.samples ?? []), [nowMs, count]].filter(([at]) => nowMs - at <= keptSamplesMs);
    const raise = (kind, detail) => found.push({ kind, project: projectKey(project), issue: issueRef(issue), detail });
    if (!before) {
      if (Date.parse(issue.firstSeen ?? now) >= Date.parse(state.since)) {
        if (events.new) {
          raise('new', 'new issue');
        }
      } else if (events.regression && (issue.substatus === 'regressed' || issue.isRegression === true)) {
        raise('regression', 'came back after it was resolved');
      }
    } else if (events.regression && !before.open) {
      raise('regression', 'came back after it was resolved');
    }
    let spikedAt = before?.spikedAt ?? null;
    if (events.spike && before) {
      const windowMs = events.spike.minutes * 60 * 1000;
      const inWindow = samples.filter(([at]) => nowMs - at <= windowMs);
      const rise = count - inWindow[0][1];
      const quiet = !spikedAt || nowMs - spikedAt > windowMs;
      if (rise >= events.spike.events && quiet) {
        raise('spike', `${rise} events in the last ${events.spike.minutes} minutes`);
        spikedAt = nowMs;
      }
    }
    if (events.assigned && mine && !before?.mine) {
      raise('assigned', 'assigned to you');
    }
    next[id] = { open: true, mine, samples, spikedAt };
  }
  for (const [id, before] of Object.entries(known)) {
    if (!listed.has(id)) {
      next[id] = { ...before, open: false, samples: [] };
    }
  }
  return { events: found, state: { since: state.since, issues: next } };
}

export async function check({ config, state = {}, now = new Date().toISOString(), tokenFor = instanceToken, fetchImpl = fetch, onError = () => {} }) {
  const all = [];
  const nextState = { ...state };
  for (const project of config.projects) {
    const token = tokenFor(project.instance);
    if (!token) {
      continue;
    }
    try {
      const issues = await fetchIssues({ instance: config.instances[project.instance], project, token, fetchImpl });
      const key = projectKey(project);
      const found = issueEvents({ project, issues, state: state[key], events: config.events, me: config.me, now });
      all.push(...found.events);
      nextState[key] = found.state;
    } catch (error) {
      onError(error, project);
    }
  }
  return { events: all, state: nextState };
}

export const sessionPlace = (cwd, folders = {}, repoOf = sessionRepo) => ({
  repo: repoOf(cwd) ?? folderRepo(cwd, folders) ?? null,
  cwd: path.resolve(cwd),
});

export const insideFolder = (cwd, folder) => {
  const resolved = path.resolve(folder);
  return cwd === resolved || cwd.startsWith(`${resolved}${path.sep}`);
};

export function sessionFor(project, sessions, now) {
  const live = Object.entries(sessions)
    .filter(([session]) => isLive(sessions, session, now))
    .sort(([, a], [, b]) => Date.parse(b.seenAt) - Date.parse(a.seenAt));
  const match = live.find(
    ([, entry]) =>
      (project.repo && entry.repo && entry.repo.toLowerCase() === project.repo.toLowerCase()) ||
      (project.folder && entry.cwd && insideFolder(entry.cwd, project.folder)),
  );
  return match ? match[0] : null;
}

export function routeEvents({ events, projects, sessions, now }) {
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

const describe = event =>
  `- ${event.project}: ${event.issue.shortId ? `${event.issue.shortId} ` : ''}${event.issue.title}${event.issue.culprit ? ` in ${event.issue.culprit}` : ''} (${event.detail}, ${event.issue.count} ${event.issue.count === 1 ? 'event' : 'events'})${event.issue.permalink ? ` ${event.issue.permalink}` : ''}`;

export function wakeMessage(events) {
  if (events.length === 0) {
    return null;
  }
  return [
    `Error reports: ${events.length === 1 ? 'an issue needs' : `${events.length} issues need`} a look in a project this session works on:`,
    ...events.map(describe),
    'Open each one, read its latest event and stack, and fix it if it comes from this code.',
  ].join('\n');
}

export const muteHint = 'Not worth a wake? Run node ~/.claude/hooks/sentry-watcher.mjs mute issue.';

export function sentryStore(dir) {
  const sessionsFile = path.join(dir, 'sentry-sessions.json');
  const box = mailbox({ files: stateFiles({ dir, pattern: 'sentry-{kind}-{id}.json' }), fields: ['issues'] });
  return {
    dir,
    box,
    sessions: () => readJsonFile(sessionsFile, {}),
    saveSessions: sessions => writeJsonFile(sessionsFile, sessions),
    state: () => readJsonFile(path.join(dir, 'sentry-watcher.json'), {}),
    saveState: state => writeJsonFile(path.join(dir, 'sentry-watcher.json'), state),
  };
}

const digestEntry = event => ({
  kind: 'issue',
  key: event.issue.permalink ?? `${event.project}#${event.issue.id}`,
  summary: `${event.project}: ${event.issue.title} (${event.detail})`,
});

export function deliver({ events, config, store, session, profile, now, waitMs = unreadAfterMs }) {
  const sessions = store.sessions();
  const mode = modeFor(profile, 'issue') ?? 'wake';
  if (mode === 'off') {
    recordOff(store.dir, events.map(digestEntry), now);
    return [];
  }
  const { routed, unrouted } = routeEvents({ events, projects: config.projects, sessions, now });
  recordOff(store.dir, unrouted.map(digestEntry), now);
  let own = [];
  for (const [target, share] of routed) {
    if (mode === 'batch') {
      store.box.add('batch', target, { issues: share }, now);
    } else if (target === session) {
      own = share;
    } else {
      store.box.add('pending', target, { issues: share }, now);
    }
  }
  return [
    ...own,
    ...(store.box.take('pending', session)?.issues ?? []),
    ...store.box.takeDue('batch', session, { now, waitMs }).issues,
  ];
}

export function wakeWithHint(events, profile) {
  const message = wakeMessage(events);
  return message && profile ? `${message}\n${muteHint}` : message;
}

export const wakeTargets = config =>
  config.projects.map(project => {
    const instance = config.instances[project.instance];
    return `sentry:${new URL(instance.url).host}/${instance.org}/${project.project}`;
  });

export async function waitForSignal({ wakeUrl, token, targets, until, fetchImpl = fetch, pause = ms => new Promise(resolve => setTimeout(resolve, ms)), clock = Date.now }) {
  const headers = { 'cf-access-token': token, 'content-type': 'application/json' };
  const registered = await fetchImpl(`${wakeUrl}/api/waits`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ targets, ttl_hours: Math.max((until - clock()) / 3600000, 0.01) }),
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!registered.ok) {
    throw new Error(`Wake answered ${registered.status}`);
  }
  const waitId = (await registered.json()).wait_id;
  while (clock() < until) {
    let response;
    try {
      response = await fetchImpl(`${wakeUrl}/api/waits/${waitId}?timeout=${wakeLongPollSeconds}`, {
        headers,
        signal: AbortSignal.timeout((wakeLongPollSeconds + 10) * 1000),
      });
    } catch {
      await pause(5 * 1000);
      continue;
    }
    if (!response.ok) {
      if ([401, 403].includes(response.status)) {
        throw new Error(`Wake answered ${response.status}`);
      }
      await pause(5 * 1000);
      continue;
    }
    const wait = await response.json();
    if (wait.status === 'fired') {
      return 'fired';
    }
    if (wait.status === 'expired') {
      return 'timeout';
    }
  }
  return 'timeout';
}

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

if (isMainModule(import.meta.url) && process.argv[2] === 'mute') {
  try {
    process.stdout.write(`${muteKind(process.argv[3] ?? '')}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  const reporter = errorReporter({ hook: 'sentry-watcher' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const config = readConfig();
  if (!config) {
    process.exit(0);
  }
  const input = readHookInput();
  const session = input.session_id ?? 'session';
  const profile = readProfile();
  const store = sentryStore(stateDir());
  fs.mkdirSync(stateDir(), { recursive: true });
  const folders = Object.fromEntries(config.projects.filter(project => project.folder && project.repo).map(project => [project.folder, project.repo]));
  store.saveSessions(touchSession(store.sessions(), session, { at: new Date().toISOString(), ...sessionPlace(input.cwd ?? process.cwd(), folders) }));
  const waiting = [...(store.box.take('pending', session)?.issues ?? []), ...(store.box.take('batch', session)?.issues ?? [])];
  if (waiting.length > 0) {
    wakeSession(wakeWithHint(waiting, profile));
  }
  const lock = path.join(stateDir(), 'sentry-watcher.lock');
  if (!claimLock(lock)) {
    const own = path.join(stateDir(), `sentry-session-${safeName(session)}.lock`);
    if (!claimLock(own)) {
      process.exit(0);
    }
    try {
      const giveUpAt = Date.now() + giveUpAfterMs;
      while (Date.now() < giveUpAt) {
        const share = store.box.take('pending', session);
        if (share) {
          releaseLock(own);
          wakeSession(wakeWithHint(share.issues, profile));
        }
        await pauseFor(15 * 1000);
      }
    } finally {
      releaseLock(own);
    }
    process.exit(0);
  }
  const wakeUrl = process.env.WAKE_URL?.replace(/\/+$/, '');
  const useWake = config.source === 'wake' && wakeUrl;
  try {
    const giveUpAt = Date.now() + giveUpAfterMs;
    while (Date.now() < giveUpAt) {
      const now = new Date().toISOString();
      const result = await check({
        config,
        state: store.state(),
        now,
        onError: (error, project) => reporter.reportOnce(`${projectKey(project)}:${error.message}`, error, { service: project.instance }),
      }).catch(error => reporter.report(error, { service: 'sentry-watcher' }).then(() => null));
      if (result) {
        store.saveState(result.state);
        const own = deliver({ events: result.events, config, store, session, profile, now });
        const message = wakeWithHint(own, profile);
        if (message) {
          releaseLock(lock);
          wakeSession(message);
        }
      }
      if (useWake) {
        const token = accessToken(wakeUrl);
        const signal = token
          ? await waitForSignal({ wakeUrl, token, targets: wakeTargets(config), until: Math.min(giveUpAt, Date.now() + wakeFallbackMs) }).catch(() => null)
          : null;
        if (!signal) {
          await pauseFor(config.pollSeconds * 1000);
        }
      } else {
        await pauseFor(config.pollSeconds * 1000);
      }
    }
  } finally {
    releaseLock(lock);
  }
}
