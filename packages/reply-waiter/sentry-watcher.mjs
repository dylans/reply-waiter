#!/usr/bin/env node
import { proxyCredential, providerFetch, proxyEnabled } from './proxy-client.mjs';
import { setTimeout as pauseFor } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { heldProjects, usageRouter } from './usage-routing.mjs';
import { agent, updateSessions, wakeWatcher, watches, schedulePoll, stateDir, configPath, expandHome, giveUpAfterMs, waitForPending, projectStore, routeProjects } from './watcher-runtime.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { recordPoll } from './watcher-health.mjs';
import { folderRepo, sessionRepo } from './github-watcher.mjs';
import { modeFor, runMute, readProfile, recordOff } from './presets.mjs';
import { accessToken } from './reply-waiter.mjs';
import {
  claimLock, exitWhenCodeChanges, isMainModule, readHookInput, readJsonFile, releaseLock, touchSession,
  unreadAfterMs,
} from './wake-engine/index.mjs';

const defaultPollSeconds = 120;
const defaultSpike = { events: 100, minutes: 60 };
const wakeFallbackMs = 60 * 60 * 1000;
const wakeLongPollSeconds = 25;
const keptSamplesMs = 24 * 60 * 60 * 1000;

const eventSwitches = events => {
  const chosen = events ?? {};
  return {
    new: chosen.new !== false,
    regression: chosen.regression !== false,
    spike: chosen.spike === false ? false : { ...defaultSpike, ...(typeof chosen.spike === 'object' ? chosen.spike : {}) },
    assigned: chosen.assigned !== false,
  };
};

export function readConfig(file = configPath('sentry'), home = os.homedir()) {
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
  proxyCredential('sentry', env, instance) || env[tokenEnvName(instance)] || readKeychain(`reply-waiter-${instance}`) || undefined;

const projectKey = project => `${project.instance}:${project.project}`;

export function issuesUrl(instance, project) {
  const base = instance.url.replace(/\/+$/, '');
  const query = new URLSearchParams({ query: 'is:unresolved', limit: '100' });
  return `${base}/api/0/projects/${encodeURIComponent(instance.org)}/${encodeURIComponent(project.project)}/issues/?${query}`;
}

async function fetchIssues({ instance, project, token, fetchImpl = fetch }) {
  const response = await providerFetch(token, fetchImpl)(issuesUrl(instance, project), {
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

export async function check({ config, state = {}, now = new Date().toISOString(), tokenFor = instanceToken, fetchImpl = fetch, onError = () => {}, onPoll = () => {} }) {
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
      onPoll(project);
    } catch (error) {
      onPoll(project, error);
      onError(error, project);
    }
  }
  return { events: all, state: nextState };
}

export const sessionPlace = (cwd, folders = {}, repoOf = sessionRepo) => ({
  repo: repoOf(cwd) ?? folderRepo(cwd, folders) ?? null,
  cwd: path.resolve(cwd),
});

export const routeEvents = options => routeProjects(projectKey, options);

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

const muteHint = 'Not worth a wake? Run node ~/.claude/hooks/sentry-watcher.mjs mute issue.';

export const sentryStore = dir => projectStore(dir, 'sentry', 'issues');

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
  const router = usageRouter('sentry', { dir: store.dir, sessions, now });
  const { routed, unrouted } = routeEvents({ events, projects: config.projects, sessions, now, routerFor: () => router });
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
    ...heldProjects('sentry', store, config.projects, projectKey, session, now),
    ...(store.box.take('pending', session)?.issues ?? []),
    ...store.box.takeDue('batch', session, { now, waitMs }).issues,
  ];
}

function wakeWithHint(events, profile) {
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

if (isMainModule(import.meta.url) && process.argv[2] === 'mute') runMute();

if (isMainModule(import.meta.url)) {
  if (!watches('sentry')) process.exit(0);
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
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const folders = Object.fromEntries(config.projects.filter(project => project.folder && project.repo).map(project => [project.folder, project.repo]));
  updateSessions(store, sessions => touchSession(sessions, session, { agent, at: new Date().toISOString(), ...sessionPlace(input.cwd ?? process.cwd(), folders) }));
  const waiting = [...heldProjects('sentry', store, config.projects, projectKey, session), ...(store.box.take('pending', session)?.issues ?? []), ...(store.box.take('batch', session)?.issues ?? [])];
  if (waiting.length > 0) {
    wakeWatcher(wakeWithHint(waiting, profile));
  }
  const lock = path.join(stateDir(), 'sentry-watcher.lock');
  const giveUpAt = Date.now() + giveUpAfterMs;
  const polling = claimLock(lock) || await waitForPending('sentry', session, {
    lock, giveUpAt, take: () => store.box.take('pending', session), message: share => wakeWithHint(share.issues, profile),
  });
  if (!polling) process.exit(0);
  const wakeUrl = process.env.WAKE_URL?.replace(/\/+$/, '');
  const useWake = !proxyEnabled() && config.source === 'wake' && wakeUrl;
  try {
    while (Date.now() < giveUpAt) {
      const now = new Date().toISOString();
      const result = await check({
        config,
        state: store.state(),
        now,
        onPoll: (project, error) => recordPoll('sentry', error, { target: projectKey(project) }),
        onError: (error, project) => reporter.reportOnce(`${projectKey(project)}:${error.message}`, error, { service: project.instance }),
      }).catch(error => reporter.report(error, { service: 'sentry-watcher' }).then(() => null));
      if (result) {
        store.saveState(result.state);
        const own = deliver({ events: result.events, config, store, session, profile, now });
        const message = wakeWithHint(own, profile);
        if (message) {
          releaseLock(lock);
          wakeWatcher(message);
        }
      }
      if (schedulePoll(config.pollSeconds * 1000)) break;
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
