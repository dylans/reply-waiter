#!/usr/bin/env node
import { hintFolder } from './agents.mjs';
import { configuredOrigin, proxyEnabled } from './proxy-client.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { heldProjects, usageRouter } from './usage-routing.mjs';
import { agent, updateSessions, watches, schedulePoll, stateDir, configPath, expandHome, giveUpAfterMs, projectStore, routeProjects, failedPollsBeforeNotice, failureNotice, lastLine } from './watcher-runtime.mjs';
import { eventAlert, waitForPending, wakeGate } from './wake-gate.mjs';
import { afterSnooze } from './snooze.mjs';
import { watcherOwner } from './watcher-ownership.mjs';
import { gitlabDefaults as defaults, gitlabProjectDefaults } from './watcher-defaults.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { recordPoll } from './watcher-health.mjs';
import { modeFor, runMute, readProfile, recordOff } from './presets.mjs';
import { reviewCandidate, reviewFeatures, reviewSettings } from './review-features.mjs';
import { retryGuidance } from './review-cancellations.mjs';
import { gitlabReview } from './gitlab-review.mjs';
import { reviewRules } from './review-policy.mjs';
import { headline } from './review-commits.mjs';
import { gitlabAdapter, projectKey, projectOrigin, usernamesOf, after } from './gitlab-adapter.mjs';
import { gitlabCredential, gitlabFetch, glabToken } from './gitlab-fetch.mjs';
import { keychainSecret } from './reply-waiter.mjs';
import {
  claimLock, exitWhenCodeChanges, isMainModule, readHookInput, readJsonFile, releaseLock, safeName, touchSession,
  unreadAfterMs,
} from './wake-engine/index.mjs';

const eventKinds = Object.keys(defaults.events);
const overlapMs = 2 * 60 * 1000;
const keptNotes = 300;
const reviewNote = /^(approved this merge request|unapproved this merge request|requested changes)/i;
const readyNote = /^marked this merge request as \*\*ready\*\*/i;
const reviewRequest = /^requested review from (.+)$/i;

function hostOf(value = gitlabProjectDefaults.host) {
  if (proxyEnabled()) return configuredOrigin(value, true)?.replace(/^https:\/\//, '');
  return String(value ?? gitlabProjectDefaults.host).replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

export function readConfig(file = configPath('gitlab'), home = os.homedir()) {
  const config = readJsonFile(file, null);
  const projects = (config?.projects ?? defaults.projects)
    .filter(project => project?.project && project?.folder)
    .map(project => ({
      host: hostOf(project.host),
      project: String(project.project),
      folder: path.resolve(expandHome(project.folder, home)),
      repo: null,
      mineOnly: (project.mineOnly ?? gitlabProjectDefaults.mineOnly) === true,
    }))
    .filter(project => project.host);
  if (projects.length === 0) {
    return null;
  }
  const chosen = config.events ?? defaults.events;
  return {
    ...reviewSettings(config, defaults),
    projects,
    reviewRules: config.reviewRules,
    ignoreAuthors: (config.ignoreAuthors ?? defaults.ignoreAuthors).map(name => String(name).toLowerCase()),
    trackOwners: true,
    events: Object.fromEntries(eventKinds.map(kind => [kind, (chosen[kind] ?? defaults.events[kind]) !== false])),
    pollSeconds: config.pollSeconds ?? defaults.pollSeconds,
  };
}

export const hostToken = (host, env = process.env, readKeychain = keychainSecret, readGlab = glabToken) =>
  gitlabCredential(host, { env: { ...env, GITLAB_TOKEN: env.REPLY_WAITER_GITLAB_TOKEN || env.GITLAB_TOKEN }, readKeychain, readGlab });

function gitlabReader(token, fetchImpl) {
  const request = async (url, init) => {
    const response = await gitlabFetch(url, token, fetchImpl, init);
    if (!response.ok) {
      throw Object.assign(new Error(`GitLab answered ${response.status}`), { status: response.status });
    }
    return response.json();
  };
  const get = url => request(url);
  get.retryJob = url => request(url, { method: 'POST', redirect: 'error' });
  return get;
}

export const isMine = (request, me) =>
  request.author?.username === me || usernamesOf(request.assignees).includes(me) || usernamesOf(request.reviewers).includes(me);

const isDraft = request => request.draft === true || request.work_in_progress === true;

const requestRef = (project, request) => ({
  project: projectKey(project),
  ref: `!${request.iid}`,
  title: request.title ?? 'Untitled merge request',
  url: request.web_url ?? null,
});

async function readNotes(source, before, since) {
  const seen = new Set(before?.notes ?? []);
  const known = Boolean(before?.newestFirst);
  const enough = page => page.length < 100 || !since || page.some(note => seen.has(note.id)) || (!known && !after(page.at(-1).created_at, since));
  const page = (await source.comments('desc')) ?? [];
  const found = new Map(page.map(note => [note.id, note]));
  for (let number = 2, last = page; !enough(last); number += 1) {
    const next = await source.comments('desc', number);
    if (next[0]?.id === last[0].id) throw new Error('GitLab notes page did not advance');
    for (const note of next) found.set(note.id, note);
    last = next;
  }
  const notes = [...found.values()].reverse();
  const fresh = notes.filter(note => !seen.has(note.id) && (known || after(note.created_at, since)));
  return { page, notes, fresh, ids: [...new Set([...seen, ...notes.map(note => note.id)])].slice(-keptNotes) };
}

export async function projectEvents({ project, get, me, state, events, now, ignoreAuthors = [], ignoreReviewers = [], rules = [], onError = () => {}, ...settings }) {
  const ignored = person => ignoreAuthors.includes(String(person?.username ?? '').toLowerCase());
  const host = gitlabAdapter(get, project);
  const features = reviewFeatures(host, settings, 'gitlab');
  const since = state?.since ?? null;
  const updatedAfter = since ? new Date(Date.parse(since) - overlapMs).toISOString() : null;
  const requests = [...await host.openRequests(updatedAfter)];
  const issues = await features.issues({ host, project, updatedAfter, state, me, ignored, enabled: events.issue });

  const known = { ...state?.requests };
  await host.tracked(requests, known, saved =>
    saved.unread || (features.readiness && saved.readiness?.summary) || (features.holds && saved.reviewHold) ||
    (features.reviewCI && saved.waitingCI) || (features.cancellations && saved.trackRuns), onError);
  const nextRequests = { ...known };
  const found = [];
  const holds = [];
  const readinessDigest = [];
  const raise = (kind, ref, detail) => {
    if (events[kind]) found.push({ kind, ...ref, detail });
  };

  for (const request of requests) {
    const id = String(request.iid);
    const saved = known[id];
    const before = saved?.unread && !saved.notes ? undefined : saved;
    const lastRead = saved?.unread?.since ?? since;
    if (project.mineOnly && !isMine(request, me)) continue;
    const ref = requestRef(project, request);
    if (settings.trackOwners && request.source_branch && request.source_project_id === request.target_project_id) ref.branch = request.source_branch;
    const authoredByMe = request.author?.username === me;
    const draft = isDraft(request);
    const ignoredAuthor = ignored(request.author);
    const reviewable = reviewCandidate(request.author?.username, me, draft, ignoredAuthor);
    const candidate = request.sha && reviewable;
    const trackComment = features.commits && events.review && candidate;
    const source = host.ref(id);
    let latest, read;
    try {
      read = await readNotes(source, before, lastRead);
      latest = authoredByMe ? (await source.recentPipelines())?.[0] : null;
    } catch (error) {
      const count = (saved?.unread?.count ?? 0) + 1;
      nextRequests[id] = { ...before, unread: { count, since: lastRead } };
      await onError(error, project, `request:${id}`);
      if (count === failedPollsBeforeNotice) {
        found.push({ kind: 'pipeline', ...ref, detail: `could not be read in ${count} checks in a row (${lastLine(error)}). Its updates are not reaching this session` });
      }
      continue;
    }
    const { page, notes, fresh, ids } = read;
    const record = {
      notes: ids,
      newestFirst: true,
      failedPipeline: before?.failedPipeline ?? null,
    };
    const checkCI = features.reviewCI && events.review && candidate;
    const checkRuns = features.cancellations && events.pipeline && request.sha && !draft && !ignoredAuthor;
    const checkHold = features.holds && reviewable;
    const evidence = (checkCI || checkRuns || checkHold || trackComment) && host.reviewEvidence(request, notes, me);
    const runFeature = async (name, evidence, errorKey, options) => {
      const previous = { ...before, ciClaim: record.ciClaim ?? before?.ciClaim };
      const result = await features[name]({
        evidence, me, now, previous, current: record, ignoreReviewers, key: ref.project + ref.ref, claimChecked: Boolean(record.ciClaim), ...options,
      }).catch(error => ({ error }));
      Object.assign(record, result.state);
      if (result.error) await onError(result.error, project, errorKey);
      return result;
    };
    const finishedReview = checkCI && (await runFeature('reviewCI', evidence, `review-ci:${id}@${request.sha}`)).notice;
    if (checkRuns) {
      record.cancellations = before?.cancellations;
      const { notices } = await runFeature('cancellations', evidence, `cancelled:${id}@${request.sha}`, { config: settings, baseline: !state });
      if (state && notices) raise('pipeline', ref, notices.join('; ') + retryGuidance(settings.retryCommands));
    }
    if (checkHold && request.sha) await runFeature('holds', evidence, `comment-version:${id}`, { anchor: true });
    if (trackComment) await runFeature('commits', evidence, `review-comment:${id}`, { page });
    if (features.readiness && authoredByMe && !draft && request.sha) {
      const { digest, ready } = await runFeature('readiness', { sha: request.sha, mergeRequest: source }, `ready:${id}@${request.sha}`);
      if (digest) readinessDigest.push(digest);
      if (ready) found.push({ kind: 'mergeReady', ...ref, detail: `ready to merge: !${id} ${request.title}. Notification only. Do not merge.` });
    }
    if (state) {
      const hold = checkHold && await runFeature('holds', evidence, `review-hold:${id}`);
      const held = hold?.held;
      if (hold?.digest) holds.push(hold.digest);
      if (!held && finishedReview) raise('review', ref, finishedReview);
      const candidates = [];
      const incoming = (kind, detail) => {
        if ((held && kind !== 'review') || !events[kind]) return;
        if (!rules.length || authoredByMe) raise(kind, ref, detail);
        else if (!ignoredAuthor) candidates.push({ kind, ...ref, detail });
      };
      if (hold?.notice) incoming('review', hold.notice);
      if (!before && after(request.created_at, lastRead) && reviewable) {
        incoming('opened', `opened by ${request.author?.username ?? 'someone'}`);
      }
      for (const note of fresh) {
        if (note.author?.username === me || ignored(note.author)) continue;
        const who = note.author?.username ?? 'someone';
        const body = String(note.body ?? '').trim();
        if (!note.system) {
          raise('comment', ref, `${who}: ${headline(body)}`);
        } else if (readyNote.test(body)) {
          incoming('ready', `marked ready by ${who}`);
        } else if (reviewNote.test(body)) {
          raise('review', ref, `${who} ${headline(body)}`);
        } else if (me && reviewRequest.exec(body)?.[1].split(/[\s,]+/).includes(`@${me}`)) {
          incoming('review', `${who} asked you to review`);
        }
      }
      if (trackComment && !held) {
        const { notice } = await runFeature('commits', evidence, `compare:${id}@${request.sha}`);
        if (notice) incoming('review', notice);
      }
      if (candidates.length) {
        const asked = candidates.find(event => event.kind === 'review' && event.detail.endsWith('asked you to review'));
        let decision;
        try {
          decision = await gitlabReview({
            rules, project: project.project, request, ref: source, draft,
            direct: Boolean(asked) || usernamesOf(request.reviewers).includes(me),
          });
        } catch (error) {
          await onError(error, project, `${ref.ref}@${request.sha}`);
        }
        if (!decision) found.push(...candidates);
        else if (decision.action !== 'ignore') {
          const summary = candidates.find(item => item.detail.includes('since your review'));
          const chosen = summary ?? asked ?? candidates[0];
          const detail = summary && asked ? `${asked.detail}\n  ${summary.detail}` : chosen.detail;
          found.push({ ...chosen, detail, decision });
        }
      }
      if (latest?.status === 'failed' && latest.id !== record.failedPipeline) {
        raise('pipeline', ref, `pipeline ${latest.id} failed${latest.ref ? ` on ${latest.ref}` : ''}${latest.web_url ? ` ${latest.web_url}` : ''}`);
      }
    }
    if (latest?.status === 'failed') {
      record.failedPipeline = latest.id;
    }
    nextRequests[id] = record;
  }

  return {
    events: [...found, ...issues.events], holds, readinessDigest,
    state: { since: now, requests: nextRequests, ...issues.state },
  };
}

async function configuredRules(config, onError) {
  try {
    return reviewRules(config.reviewRules, 'gitlab');
  } catch (error) {
    await onError(error, config.projects[0], 'review-rules');
    return [];
  }
}

export async function check({ config, state = {}, now = new Date().toISOString(), tokenFor = hostToken, fetchImpl = fetch, onError = () => {}, onPoll = () => {}, rules }) {
  const all = [];
  const holds = [];
  const readinessDigest = [];
  const nextState = { ...state };
  const logins = new Map();
  const failures = new Map();
  rules ??= await configuredRules(config, onError);
  for (const project of config.projects) {
    try {
      const token = tokenFor(project.host);
      if (!token) throw new Error(`no GitLab token for ${project.host}`);
      const get = gitlabReader(token, fetchImpl);
      if (!logins.has(project.host)) {
        logins.set(project.host, (await get(`${projectOrigin(project)}/api/v4/user`))?.username ?? null);
      }
      const key = projectKey(project);
      const result = await projectEvents({
        ...config, project, get, me: logins.get(project.host), state: state[key], now, rules, onError, ignoreAuthors: config.ignoreAuthors ?? [],
      });
      all.push(...result.events);
      holds.push(...result.holds);
      readinessDigest.push(...result.readinessDigest);
      nextState[key] = result.state;
      onPoll(project);
    } catch (error) {
      failures.set(projectKey(project), error);
      onPoll(project, error);
      onError(error, project);
    }
  }
  return { events: all, state: nextState, holds, readinessDigest, failures };
}

const failureNotices = (dir, projects, failures, now) =>
  projects.map(projectKey).map(key =>
    failureNotice(path.join(dir, `gitlab-failing-${safeName(key)}.json`), failures.get(key), now, (since, reason) =>
      `GitLab: every check of ${key} since ${since} has failed (${reason}). Its updates are not reaching this session. Read them on GitLab until the watcher recovers.`)).filter(Boolean);

const kindFor = event => {
  if (event.kind === 'mergeReady') return 'green';
  if (event.kind === 'pipeline') {
    return 'attention';
  }
  if (event.kind === 'comment' || event.kind === 'review') {
    return 'feedback';
  }
  return 'opened';
};

export const routeEvents = options => routeProjects(projectKey, options);

const label = { mergeReady: 'merge readiness', opened: 'new merge request', ready: 'ready for review', issue: 'new issue', comment: 'comment', review: 'review', pipeline: 'pipeline failed' };

const describe = event => {
  const title = event.kind === 'pipeline' && event.detail.startsWith('requested rerun') ? 'job retry' :
    event.kind === 'pipeline' && event.detail.startsWith('cancelled') ? 'cancelled jobs' :
    event.kind === 'pipeline' && event.detail.startsWith('could not be read') ? 'unavailable' : label[event.kind];
  const summary = `- ${event.project} ${event.ref} ${event.title} (${title}: ${event.detail})${event.url ? ` ${event.url}` : ''}`;
  if (!event.decision) return summary;
  const { action, rule, sha } = event.decision;
  const instruction = action === 'notify'
    ? 'Human notification only. Do not review or act.'
    : 'Review only if this head is still current and the merge request is open and ready.';
  return `${summary} [${action}, rule ${rule}, head ${sha}] ${instruction}`;
};

export function wakeMessage(events) {
  if (events.length === 0) {
    return null;
  }
  return [
    `GitLab: ${events.length === 1 ? 'an update' : `${events.length} updates`} in a project this session works on:`,
    ...events.map(describe),
    events.some(event => event.decision) ? 'Leave human notifications to the user. Handle other updates under your existing instructions.' : 'Read each one and act on what needs you.',
  ].join('\n');
}

const muteHint = `Not worth a wake? Run node ${hintFolder}/gitlab-watcher.mjs mute opened (or feedback, attention).`;

function wakeWithHint(events, profile) {
  const message = wakeMessage(events);
  return message && profile ? `${message}\n${muteHint}` : message;
}

export const gitlabStore = dir => projectStore(dir, 'gitlab', 'events');

const digestEntry = event => ({ kind: kindFor(event), key: event.url ?? `${event.project}${event.ref}`, summary: `${event.project} ${event.ref}: ${label[event.kind]}` });

export function deliver({ events, config, store, session, profile, now, waitMs = unreadAfterMs }) {
  const off = [];
  const kept = [];
  const batched = new Set();
  for (const event of events) {
    const mode = modeFor(profile, kindFor(event)) ?? 'wake';
    if (mode === 'off') {
      off.push(event);
    } else {
      kept.push(event);
      if (mode === 'batch' || event.decision?.action === 'queue') {
        batched.add(event);
      }
    }
  }
  recordOff(store.dir, off.map(digestEntry), now);
  const sessions = store.sessions();
  const ownerOf = event => watcherOwner(store.dir, 'gitlab', event, sessions, now);
  const review = usageRouter('gitlab', { dir: store.dir, sessions, now });
  const issue = usageRouter('gitlab', { dir: store.dir, sessions, now, kind: 'issue' });
  const routerFor = event => event.ref?.startsWith('#') ? issue : review;
  const { routed, unrouted } = routeEvents({ events: kept, projects: config.projects, sessions, now, ownerOf, routerFor });
  recordOff(store.dir, unrouted.map(digestEntry), now);
  let own = [];
  for (const [target, share] of routed) {
    const later = share.filter(event => batched.has(event));
    const soon = share.filter(event => !batched.has(event));
    if (later.length > 0) {
      store.box.add('batch', target, { events: later }, now);
    }
    if (soon.length === 0) {
      continue;
    }
    if (target === session) {
      own = soon;
    } else {
      store.box.add('pending', target, { events: soon }, now);
    }
  }
  return [...own, ...heldProjects('gitlab', store, config.projects, projectKey, session, now), ...(store.box.take('pending', session)?.events ?? []), ...store.box.takeDue('batch', session, { now, waitMs }).events];
}

export async function dryRun({ config, hours = 24, now = new Date().toISOString(), tokenFor = hostToken, fetchImpl = fetch, sessions = {} }) {
  const since = new Date(Date.parse(now) - hours * 60 * 60 * 1000).toISOString();
  const state = Object.fromEntries(config.projects.map(project => [projectKey(project), { since, requests: {}, issues: [] }]));
  const errors = [];
  const result = await check({ config: { ...config, autoRerun: undefined }, state, now, tokenFor, fetchImpl, onError: (error, project) => errors.push(`${projectKey(project)}: ${error.message}`) });
  const { routed, unrouted } = routeEvents({ events: result.events, projects: config.projects, sessions, now });
  return { events: result.events, routed: Object.fromEntries(routed), unrouted, errors };
}

if (isMainModule(import.meta.url) && process.argv[2] === 'mute') runMute();

if (isMainModule(import.meta.url) && process.argv[2] === 'dry-run') {
  const config = readConfig();
  if (!config) {
    process.stderr.write('No GitLab projects configured.\n');
    process.exit(1);
  }
  const store = gitlabStore(stateDir());
  const result = await dryRun({ config, hours: Number(process.argv[3] ?? 24), sessions: store.sessions() });
  const lines = [
    `${result.events.length} events in the last ${Number(process.argv[3] ?? 24)} hours`,
    ...result.events.map(event => {
      const target = Object.entries(result.routed).find(([, share]) => share.includes(event))?.[0];
      return `${describe(event)} -> ${target ? `session ${target}` : 'digest (no live session in its folder)'}`;
    }),
    ...result.errors.map(error => `error ${error}`),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  process.exit(0);
}

if (isMainModule(import.meta.url)) {
  if (!watches('gitlab')) process.exit(0);
  const reporter = errorReporter({ hook: 'gitlab-watcher' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const config = readConfig();
  if (!config) {
    process.exit(0);
  }
  const input = readHookInput();
  const session = input.session_id ?? 'session';
  const profile = readProfile();
  const store = gitlabStore(stateDir());
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  updateSessions(store, sessions => touchSession(sessions, session, { agent, at: new Date().toISOString(), cwd: path.resolve(input.cwd ?? process.cwd()) }));
  const waiting = [...heldProjects('gitlab', store, config.projects, projectKey, session), ...(store.box.take('pending', session)?.events ?? []), ...(store.box.take('batch', session)?.events ?? [])];
  const gate = wakeGate({ session, source: 'gitlab' });
  const alert = (events, notices) => eventAlert({
    source: 'gitlab', notices, events, kindsOf: event => [kindFor(event)], render: share => wakeWithHint(share, profile),
  });
  gate.wake(alert(waiting));
  const lock = path.join(stateDir(), 'gitlab-watcher.lock');
  const giveUpAt = Date.now() + giveUpAfterMs;
  const polling = claimLock(lock) || await waitForPending('gitlab', session, {
    gate, lock, giveUpAt, take: () => store.box.take('pending', session), alert: share => alert(share.events),
  });
  if (!polling) process.exit(0);
  try {
    const onError = (error, project, key) => reporter.reportOnce(`${projectKey(project)}:${key ?? error.message}`, error, { service: 'gitlab' });
    const rules = await configuredRules(config, onError);
    while (Date.now() < afterSnooze(giveUpAt)) {
      const now = new Date().toISOString();
      const result = await check({
        config,
        state: store.state(),
        now,
        rules,
        onError,
        onPoll: (project, error) => recordPoll('gitlab', error, { target: projectKey(project) }),
      }).catch(error => reporter.report(error, { service: 'gitlab-watcher' }).then(() => null));
      if (result) {
        recordOff(store.dir, result.holds, now);
        recordOff(store.dir, result.readinessDigest, now);
        store.saveState(result.state);
        const notices = failureNotices(store.dir, config.projects, result.failures, now);
        gate.wake(alert(deliver({ events: result.events, config, store, session, profile, now }), notices));
      }
      if (schedulePoll(config.pollSeconds * 1000)) break;
      await gate.pause(config.pollSeconds * 1000);
    }
  } finally {
    releaseLock(lock);
  }
}
