#!/usr/bin/env node
import { hintFolder } from './agents.mjs';
import { proxyCredential, providerFetch, proxyEnabled } from './proxy-client.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { heldProjects, usageRouter } from './usage-routing.mjs';
import { agent, updateSessions, watches, schedulePoll, stateDir, configPath, expandHome, giveUpAfterMs, projectStore, routeProjects } from './watcher-runtime.mjs';
import { eventAlert, waitForPending, wakeGate } from './wake-gate.mjs';
import { activeSnooze, afterSnooze } from './snooze.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { signInRefused } from './poll-failures.mjs';
import { dailyNotice, recordPoll } from './watcher-health.mjs';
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
const pageSize = 100;
const maxPages = 10;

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

export function issuesUrl(instance, project, cursor) {
  const base = instance.url.replace(/\/+$/, '');
  const query = new URLSearchParams({ query: 'is:unresolved', limit: String(pageSize) });
  if (cursor) query.set('cursor', cursor);
  return `${base}/api/0/projects/${encodeURIComponent(instance.org)}/${encodeURIComponent(project.project)}/issues/?${query}`;
}

const nextPage = (response, issues) => {
  const link = (response.headers?.get?.('link') ?? '').split(/,\s*(?=<)/).find(part => /rel="next"/.test(part));
  if (!link) return { more: issues.length >= pageSize };
  if (/results="false"/.test(link)) return { more: false };
  return { more: true, cursor: /cursor="([^"]+)"/.exec(link)?.[1] ?? /[?&]cursor=([^&>]+)/.exec(link)?.[1] };
};

async function fetchPage({ instance, project, token, cursor, fetchImpl }) {
  const response = await providerFetch(token, fetchImpl)(issuesUrl(instance, project, cursor), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw new Error(`${project.instance} answered ${response.status}`);
  }
  const answer = await response.json();
  const issues = Array.isArray(answer) ? answer : [];
  return { issues, ...nextPage(response, issues) };
}

async function fetchIssues({ fetchImpl = fetch, ...request }) {
  const found = new Map();
  const cursors = new Set();
  let cursor;
  for (let page = 1; page <= maxPages; page += 1) {
    const { issues, more, cursor: next } = await fetchPage({ ...request, cursor, fetchImpl });
    issues.forEach(issue => found.set(String(issue.id), issue));
    if (!more) return { issues: [...found.values()], complete: true };
    if (!next || cursors.has(next)) break;
    cursors.add(next);
    cursor = next;
  }
  return { issues: [...found.values()], complete: false };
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

const oneEventPerIssue = found => {
  const byIssue = new Map();
  for (const event of found) {
    const first = byIssue.get(event.issue.id);
    byIssue.set(event.issue.id, first ? { ...first, detail: `${first.detail}, ${event.detail}` } : event);
  }
  return [...byIssue.values()];
};

export function issueEvents({ project, issues, state, events, me = [], now, complete = true }) {
  const nowMs = Date.parse(now);
  const windowMs = events.spike ? events.spike.minutes * 60 * 1000 : 0;
  const severalPages = !complete || issues.length > pageSize;
  if (!state) {
    const remembered = Object.fromEntries(
      issues.map(issue => [String(issue.id), { open: true, mine: isMine(issue, me), samples: [[nowMs, countOf(issue)]], spikedAt: null }]),
    );
    return { events: [], state: { since: now, complete, issues: remembered } };
  }
  const found = [];
  const known = state.issues ?? {};
  const readAllPages = 'complete' in state || !severalPages;
  const knewEveryIssue = state.complete ?? !severalPages;
  const next = {};
  const listed = new Set();
  for (const issue of issues) {
    const id = String(issue.id);
    listed.add(id);
    const before = known[id];
    const count = countOf(issue);
    const mine = isMine(issue, me);
    const samples = [...(before?.samples ?? []), [nowMs, count]].filter(([at]) => nowMs - at <= windowMs);
    const raise = (kind, detail) => found.push({ kind, project: projectKey(project), issue: issueRef(issue), detail });
    if (!before) {
      if (Date.parse(issue.firstSeen ?? now) >= Date.parse(state.since)) {
        if (events.new) {
          raise('new', 'new issue');
        }
      } else if (events.regression && readAllPages && (issue.substatus === 'regressed' || issue.isRegression === true)) {
        raise('regression', 'came back after it was resolved');
      }
    } else if (events.regression && readAllPages && !before.open) {
      raise('regression', 'came back after it was resolved');
    }
    let spikedAt = before?.spikedAt ?? null;
    if (events.spike && before) {
      const rise = count - samples[0][1];
      const quiet = !spikedAt || nowMs - spikedAt > windowMs;
      if (rise >= events.spike.events && quiet) {
        raise('spike', `${rise} events in the last ${events.spike.minutes} minutes`);
        spikedAt = nowMs;
      }
    }
    const newlyMine = before ? !before.mine : knewEveryIssue || Date.parse(issue.firstSeen ?? now) >= Date.parse(state.since);
    if (events.assigned && mine && newlyMine) {
      raise('assigned', 'assigned to you');
    }
    next[id] = { open: true, mine, samples, spikedAt };
  }
  for (const [id, before] of Object.entries(known)) {
    if (listed.has(id)) continue;
    const mayHaveMoved = before.open && (!complete || (severalPages && !before.missed));
    next[id] = mayHaveMoved ? { ...before, missed: complete } : { open: false, mine: before.mine, samples: [], spikedAt: before.spikedAt };
  }
  return { events: oneEventPerIssue(found), state: { since: state.since, complete, issues: next } };
}

export async function check({ config, state = {}, now = new Date().toISOString(), tokenFor = instanceToken, fetchImpl = fetch, onError = () => {}, onPoll = () => {} }) {
  const all = [];
  const nextState = { ...state };
  const failures = new Map();
  for (const project of config.projects) {
    const token = tokenFor(project.instance);
    if (!token) {
      continue;
    }
    try {
      const { issues, complete } = await fetchIssues({ instance: config.instances[project.instance], project, token, fetchImpl });
      const key = projectKey(project);
      const found = issueEvents({ project, issues, state: state[key], events: config.events, me: config.me, now, complete });
      all.push(...found.events);
      nextState[key] = found.state;
      onPoll(project);
    } catch (error) {
      failures.set(projectKey(project), error);
      onPoll(project, error);
      onError(error, project);
    }
  }
  return { events: all, state: nextState, failures };
}

function failingInstances({ config, failures, session, dir, now }) {
  return [...new Set(config.projects.map(project => project.instance))].map(instance => {
    const failing = config.projects.filter(project => project.instance === instance && failures.has(projectKey(project)));
    const errors = failing.map(project => failures.get(projectKey(project)));
    return dailyNotice({
      service: `sentry-${instance}`,
      name: `Error reports from ${instance} (${failing.map(project => project.project).join(', ')})`,
      missing: 'New issues there',
      renew: `set ${tokenEnvName(instance)} or save a new token in Keychain as reply-waiter-${instance}`,
      error: errors.find(signInRefused) ?? errors[0],
      session, dir, now,
    });
  }).filter(Boolean);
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

const muteHint = `Not worth a wake? Run node ${hintFolder}/sentry-watcher.mjs mute issue.`;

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
  const gate = wakeGate({ session, source: 'sentry' });
  const alert = (events, notices) => eventAlert({
    source: 'sentry', notices, events, kindsOf: () => ['issue'], render: share => wakeWithHint(share, profile),
  });
  gate.wake(alert(waiting));
  const lock = path.join(stateDir(), 'sentry-watcher.lock');
  const giveUpAt = Date.now() + giveUpAfterMs;
  const polling = claimLock(lock) || await waitForPending('sentry', session, {
    gate, lock, giveUpAt, take: () => store.box.take('pending', session), alert: share => alert(share.issues),
  });
  if (!polling) process.exit(0);
  const wakeUrl = process.env.WAKE_URL?.replace(/\/+$/, '');
  const useWake = !proxyEnabled() && config.source === 'wake' && wakeUrl;
  try {
    while (Date.now() < afterSnooze(giveUpAt)) {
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
        const notices = failingInstances({ config, failures: result.failures, session, dir: store.dir, now });
        gate.wake(alert(own, notices));
      }
      if (schedulePoll(config.pollSeconds * 1000)) break;
      if (useWake && !activeSnooze()) {
        const token = accessToken(wakeUrl);
        const signal = token
          ? await waitForSignal({ wakeUrl, token, targets: wakeTargets(config), until: Math.min(giveUpAt, Date.now() + wakeFallbackMs) }).catch(() => null)
          : null;
        if (!signal) {
          await gate.pause(config.pollSeconds * 1000);
        }
      } else {
        await gate.pause(config.pollSeconds * 1000);
      }
    }
  } finally {
    releaseLock(lock);
  }
}
