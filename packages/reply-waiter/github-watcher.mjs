#!/usr/bin/env node
import { hintFolder } from './agents.mjs';
import { proxyEnabled, proxyGithub } from './proxy-client.mjs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { usageRouter } from './usage-routing.mjs';
import { agent, updateSessions, watches, schedulePoll, stateDir, configPath, giveUpAfterMs, failedPollsBeforeNotice, failureNotice, lastLine } from './watcher-runtime.mjs';
import { eventAlert, waitForPending, wakeGate } from './wake-gate.mjs';
import { afterSnooze } from './snooze.mjs';
import { watcherOwner } from './watcher-ownership.mjs';
import { commandOf, parsed, shellTools } from './hook-input.mjs';
import { githubDefaults as defaults } from './watcher-defaults.mjs';
import { claimLock, exitWhenCodeChanges, isMainModule, readHookInput, readJsonFile, releaseLock, sessionFor, turnedGreen, withFileLock, writeJsonFile } from './wake-engine/index.mjs';
import { digestLines, modeFor, runMute, presetTable, profilePath, readProfile, recordOff, runSetup } from './presets.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { recordPoll } from './watcher-health.mjs';
import {
  emptyShare, expireClaims, followPull, isEmptyShare, mergeShares, pullKey, recordToolUse,
  routeResult, routingStore, activeBound, anyCase, bindPull, holdBound, holdClaimed, splitBatched, touchSession,
  unbindPull, unreadAfterMs,
} from './github-routing.mjs';
import { approvalNotice, checkResult, githubAdapter, login } from './github-adapter.mjs';
import { pullUrl, reviewTabNotifier } from './github-tabs.mjs';
import { githubMessage, quietSettings, reviewStance, unchangedMerge } from './github-quiet.mjs';
import { reviewFor, reviewRules, describeChanges } from './review-policy.mjs';
import { reviewCandidate, reviewFeatures, reviewSettings } from './review-features.mjs';
import { retryGuidance, watchJobs } from './review-cancellations.mjs';
import { defaultClaimHours, othersClaims } from './review-claims.mjs';

export { reviewTabNotifier };
export { reviewThreadChanges } from './github-threads.mjs';

export function readConfig(file = configPath('github'), profile = null) {
  const config = readJsonFile(file, {});
  const repos = Array.isArray(config.repos) && config.repos.length > 0 ? config.repos : (profile?.repos ?? [...defaults.repos]);
  if (repos.length === 0) {
    return null;
  }
  return {
    repos,
    ...reviewSettings(config, defaults),
    quiet: quietSettings(config.quiet),
    reviewBots: Array.isArray(config.reviewBots) ? config.reviewBots.filter(name => typeof name === 'string') : [],
    readyReviewer: config.readyReviewer,
    readyReviewerCheck: config.readyReviewerCheck,
    readyReviewerGraceSeconds: config.readyReviewerGraceSeconds,
    readyReviewerMax: config.readyReviewerMax,
    ghUser: config.ghUser ?? defaults.ghUser,
    ignoreAuthors: config.ignoreAuthors ?? structuredClone(defaults.ignoreAuthors),
    ignoreCommenters: config.ignoreCommenters ?? structuredClone(defaults.ignoreCommenters),
    pollSeconds: config.pollSeconds ?? defaults.pollSeconds,
    firstRunLookbackHours: config.firstRunLookbackHours ?? defaults.firstRunLookbackHours,
    remindMinutes: config.remindMinutes ?? defaults.remindMinutes,
    remindWithinDays: config.remindWithinDays ?? defaults.remindWithinDays,
    folders: config.folders ?? structuredClone(defaults.folders),
    watchOwnPullRequests: config.watchOwnPullRequests ?? defaults.watchOwnPullRequests,
    openReviewTabs: (config.openReviewTabs ?? defaults.openReviewTabs) === true,
    openReviewTabsQuietHours: config.openReviewTabsQuietHours ?? defaults.openReviewTabsQuietHours,
    reviewRules: config.reviewRules,
    watchReviewQueue: config.watchReviewQueue ?? defaults.watchReviewQueue,
    watchReviewThreads: config.watchReviewThreads ?? defaults.watchReviewThreads,
    scope: config.scope ?? defaults.scope,
    reviewClaimHours: config.reviewClaimHours ?? defaults.reviewClaimHours,
  };
}

export async function watcherConfig(file, profile, reporter) {
  const config = readConfig(file, profile);
  if (!config) return null;
  try {
    config.reviewRules = reviewRules(config.reviewRules);
  } catch (error) {
    await reporter.reportOnce('review-rules', error, { service: 'github' });
    config.reviewRules = [];
  }
  return config;
}

export function makeGh(config, run) {
  if (!run && proxyEnabled()) return proxyGithub(config.ghUser);
  run ??= execFileSync;
  const env = { ...process.env };
  if (config.ghUser) {
    delete env.GH_TOKEN;
    env.GH_TOKEN = run('gh', ['auth', 'token', '--user', config.ghUser], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  const api = apiPath =>
    parsed(run('gh', ['api', '--paginate', '--slurp', apiPath], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }))?.flat() ?? [];
  api.retryJob = apiPath => run('gh', ['api', '--method', 'POST', '--silent', apiPath], { env, stdio: 'ignore' });
  api.page = apiPath => parsed(run('gh', ['api', apiPath], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }));
  api.graphql = (query, variables) =>
    parsed(
      run('gh', ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(variables).flatMap(([name, value]) => ['-F', `${name}=${value}`])], {
        encoding: 'utf8',
        env,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  return api;
}

function checksTurnedGreen(runs, statuses, head, seen) {
  const none = runs.length + statuses.length === 0;
  const { failures, pending } = checkResult(runs, statuses);
  const failing = failures.length > 0;
  return turnedGreen(seen, { head, failing, pending: pending && !none, passed: !failing && !pending });
}

function ownStatuses(host, sha) {
  try {
    return host.statuses(sha);
  } catch (error) {
    if (/Resource not accessible|answered 403/.test(error.message)) return [];
    throw error;
  }
}

const hashOf = text => createHash('sha256').update(text).digest('hex').slice(0, 16);

function editsOnSameHead(pull, seen) {
  const now = { head: pull.head?.sha ?? null, title: pull.title ?? '', bodyHash: hashOf(pull.body ?? '') };
  if (!seen || seen.head !== now.head) {
    return { changes: [], next: now };
  }
  const changes = [
    ...(seen.title !== now.title ? ['the title changed without a new commit'] : []),
    ...((seen.bodyHash ?? hashOf(seen.body ?? '')) !== now.bodyHash ? ['the description changed without a new commit'] : []),
  ];
  return { changes, next: now };
}

const timeOf = item => item.submitted_at ?? item.created_at ?? '';

const feedbackId = item => item.node_id ?? `${item.submitted_at ? 'review' : item.path ? 'inline' : 'comment'}:${item.id}`;

export function feedbackSince(items, { me, since, ignore }) {
  const at = typeof since === 'string' ? since : since.at;
  const seen = since.ids && new Set(since.ids);
  return items
    .filter(item => login(item) !== me && !ignore.includes(login(item)))
    .filter(item => timeOf(item) > at || (timeOf(item) === at && seen && !seen.has(feedbackId(item))))
    .sort((a, b) => timeOf(a).localeCompare(timeOf(b)));
}

function feedbackCursor(items, fresh, previous) {
  const at = fresh.length ? timeOf(fresh.at(-1)) : previous;
  const ids = new Set(previous.at === at ? previous.ids : []);
  for (const item of items) if (timeOf(item) === at) ids.add(feedbackId(item));
  return { at, ids: [...ids] };
}

function readFeedback(host, number, { seen, start, me, ignore }) {
  const feeds = { reviews: host.reviews(number), comments: host.comments(number), inline: host.reviewComments(number) };
  const shared = typeof seen === 'string' || seen?.at ? seen : null;
  const cursors = shared ? {} : { ...seen };
  const fresh = [];
  for (const [feed, items] of Object.entries(feeds)) {
    const since = shared ?? seen?.[feed] ?? start;
    const added = feedbackSince(items, { me, since, ignore });
    if (added.length || typeof shared === 'string') cursors[feed] = feedbackCursor(items, added, since);
    else if (shared) cursors[feed] = shared;
    fresh.push(...added);
  }
  return { ...feeds, cursors, fresh: fresh.sort((a, b) => timeOf(a).localeCompare(timeOf(b))) };
}

const headlineLimit = 100;

export function headlineOf(body) {
  const lines = String(body ?? '')
    .split('\n')
    .map(line => line.replace(/<!--.*?-->/g, '').replace(/[`*_]/g, '').trim())
    .filter(line => line && !line.startsWith('#') && !line.startsWith('<') && !line.startsWith('|'));
  const line = lines.find(text => /\d+\s+blocking/i.test(text)) ?? lines[0];
  if (!line) {
    return null;
  }
  return line.length > headlineLimit ? `${line.slice(0, headlineLimit - 1)}…` : line;
}

export function summarizeFeedback(items) {
  const byPerson = new Map();
  for (const item of items) {
    const person = byPerson.get(login(item)) ?? { verdicts: [], inline: 0, comments: 0, head: null, headline: null };
    if (item.state && item.state !== 'COMMENTED') {
      person.verdicts.push(item.state.toLowerCase().replace('_', ' '));
    } else if (item.path) {
      person.inline += 1;
    } else {
      person.comments += 1;
    }
    if (item.commit_id && !item.path) {
      person.head = item.commit_id.slice(0, 10);
    }
    if (!item.path && item.body) {
      person.headline = headlineOf(item.body) ?? person.headline;
    }
    byPerson.set(login(item), person);
  }
  return [...byPerson]
    .map(([name, { verdicts, inline, comments, head, headline }]) => {
      const parts = [
        ...new Set(verdicts),
        ...(inline ? [`${inline} inline`] : []),
        ...(comments ? [`${comments} ${comments === 1 ? 'comment' : 'comments'}`] : []),
      ];
      const at = head ? ` at ${head}` : '';
      const said = headline ? ` ("${headline}")` : '';
      return `${name}: ${parts.join(', ')}${at}${said}`;
    })
    .join('; ');
}

export function newCommitsReason(rangeCommits, ownCommits, base) {
  return describeChanges(rangeCommits, ownCommits, base).reason;
}

const failingConclusions = ['failure', 'timed_out', 'startup_failure'];

const failedRuns = checkRuns => checkRuns.filter(run => failingConclusions.includes(run.conclusion));

const failedStatuses = statuses => statuses.filter(status => ['failure', 'error'].includes(status.state));

function newestFailures(sha, checkRuns, statuses, previous) {
  const known = previous?.sha === sha ? previous : {};
  const newest = (items, before = 0) => Math.max(before, ...items.map(item => Number(item.id) || 0));
  return { sha, run: newest(failedRuns(checkRuns), known.run), status: newest(failedStatuses(statuses), known.status) };
}

export function attentionFor(detail, checkRuns, statuses = []) {
  const reasons = [];
  if (detail?.mergeable_state === 'dirty') {
    reasons.push('merge conflict with the base branch');
  }
  const failing = [...new Set([
    ...failedRuns(checkRuns).map(run => run.name),
    ...failedStatuses(statuses).map(status => status.context),
  ])];
  if (failing.length > 0) {
    reasons.push(`failing checks: ${failing.join(', ')}`);
  }
  const approval = approvalNotice(checkRuns);
  if (approval) reasons.push(approval);
  return reasons;
}

const hoursBefore = (iso, hours) => new Date(Date.parse(iso) - hours * 60 * 60 * 1000).toISOString();

export function needsReview(pull, { me, ignore, myLastReviewedHead, announcedHead }) {
  if (pull.draft || login(pull) === me || ignore.includes(login(pull))) {
    return null;
  }
  const head = pull.head?.sha;
  if (!head || head === myLastReviewedHead || head === announcedHead) {
    return null;
  }
  return myLastReviewedHead ? 'new commits since your review' : 'new';
}

export const repoSlugOf = url => {
  const match = /[:/]([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/?$/.exec(String(url ?? '').trim());
  return match ? match[1] : null;
};

export const sessionRepo = (cwd, run = execFileSync) => {
  try {
    return repoSlugOf(run('git', ['-C', cwd, 'remote', 'get-url', 'origin'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch {
    return null;
  }
};

export const folderRepo = (cwd, folders) => {
  const resolved = path.resolve(cwd);
  const match = Object.keys(folders)
    .filter(folder => resolved === path.resolve(folder) || resolved.startsWith(`${path.resolve(folder)}${path.sep}`))
    .sort((a, b) => b.length - a.length)[0];
  return match ? folders[match] : null;
};

export const reposForSession = (repos, slug) =>
  slug ? repos.filter(repo => repo.toLowerCase() === slug.toLowerCase()) : [];

const repoKey = slug => slug.toLowerCase().replace(/[^a-z0-9]+/g, '-');

let stateName = 'github-watcher';

const handledFile = () => path.join(stateDir(), 'github-handled.json');

const readHandled = (file = handledFile()) => readJsonFile(file, {});

function markHandled(key, sha, file = handledFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...readHandled(file), [key]: sha }, null, 2));
}

const stateFile = () => path.join(stateDir(), `${stateName}.json`);

const readState = () => readJsonFile(stateFile(), { feedbackSeen: {}, announcedHeads: {} });

const writeState = state => writeJsonFile(stateFile(), state);


export const pollFailureNotice = (file, error, now) =>
  failureNotice(file, error, now, (since, reason) =>
    `GitHub: every check since ${since} has failed (${reason}). Reviews, comments and check results are not reaching this session. Read them on GitHub until the watcher recovers.`);

const pollReason = error => [...new Set([error.message.split('\n')[0], lastLine(error)])].join(': ');

const signInFailed = error =>
  (error.code === 'ENOENT' && error.path === 'gh') || error.status === 4 || /HTTP 401|answered 401|no oauth token/i.test(error.message);

function signInNotice(file) {
  if (readJsonFile(file, {}).signedOut) return null;
  writeJsonFile(file, { signedOut: true });
  return 'GitHub: the watcher stopped because gh is missing or signed out. Run gh auth login, or renew the credential the proxy uses. Reviews, comments and check results reach this session again from its next turn.';
}

export function explainReview(target, { profile = readProfile(), config = readConfig(configPath('github'), profile), gh, handled = readHandled(), now = new Date().toISOString() } = {}) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:\/(?:changes|files)?)?$/.exec(target);
  if (!match) throw new Error('Expected a GitHub pull request URL');
  const repo = config?.repos.find(item => item.toLowerCase() === match[1].toLowerCase());
  if (!repo || !config.watchReviewQueue) return 'ignore — repository or review queue disabled';
  reviewRules(config.reviewRules);
  gh ??= makeGh(config);
  const me = gh('user')[0]?.login;
  const pull = githubAdapter(gh, repo).request(match[2]);
  const { action, why } = currentReview({ repo, pull, gh, me, handled, profile, config, now });
  if (action === 'ignore') return `${repo}#${pull.number}@${pull.head.sha} ignore — ${why}`;
  const timing = modeFor(profile, 'review') === 'batch' || action === 'queue' ? 'batched' : 'immediate';
  return `${repo}#${pull.number}@${pull.head.sha} ${action} (${timing}) — ${why}`;
}

function currentReview({ repo, pull, gh, me, handled, profile, config, now, request }) {
  if (!me || !pull?.head?.sha) throw new Error('Cannot read GitHub account or pull request head');
  const key = pullKey(repo, pull.number);
  const skip = why => ({ action: 'ignore', why });
  if (pull.state !== 'open') return skip('closed');
  if (pull.draft) return skip('draft');
  if (login(pull) === me) return skip('own pull request');
  if (config.ignoreAuthors.includes(login(pull))) return skip('ignored author');
  if (handled[key] === pull.head.sha) return skip('already handled');
  if (activeBound(routingStore(stateDir()).bound(), now)[anyCase(key)]) return skip('bound to another watcher');
  const host = githubAdapter(gh, repo);
  const reviews = host.reviews(pull.number);
  const previous = lastReview(reviews, me);
  if (previous === pull.head.sha) {
    const requested = request && pull.requested_reviewers?.some(user => user.login === me);
    if (!requested || reviews.some(review => login(review) === me && review.commit_id === pull.head.sha &&
      Date.parse(review.submitted_at) >= Date.parse(request))) return skip('already reviewed');
  }
  const { decision, error } = reviewFor({ config, host, repo, pull, me, previous, commits: reviewFeatures(host, config).commits });
  const rule = config.reviewRules?.find(item => item.name === decision.rule);
  const why = error
    ? `policy unavailable (${error.message}), using default`
    : rule ? `rule ${rule.name} matched ${JSON.stringify(rule.when)}` : 'no matching rule';
  if (decision.action === 'ignore') return skip(why);
  if (reviewClaims(host, pull, me, now, config).length) return skip('another reviewer claimed this PR');
  if (modeFor(profile, 'review') === 'off' || (profile?.reviewAuthors && !profile.reviewAuthors.includes(login(pull)))) return skip('profile muted this review');
  return { ...decision, why, error };
}

const reportPolicyError = (reporter, key, sha, error) =>
  reporter.reportOnce(`review-policy:${key}@${sha}`, error, { service: 'github' });

export async function refreshReviews(share, { config, profile, gh, me, handled = readHandled(), now = new Date().toISOString(), reporter, keep = () => {} }) {
  const reports = [];
  const seen = new Set(share.toReview.filter(entry => !entry.queuedAt).map(entry => pullKey(entry.repo, entry.pull.number)));
  share.toReview = share.toReview.filter(entry => {
    if (!entry.decision || !entry.queuedAt) return true;
    const { repo, pull, decision } = entry;
    const key = pullKey(repo, pull.number);
    if (seen.has(key) || !config.watchReviewQueue || !config.repos.includes(repo)) return false;
    try {
      gh ??= makeGh(config);
      me ??= gh('user')[0]?.login;
      const current = githubAdapter(gh, repo).request(pull.number, { fresh: true });
      if (pull.head.sha !== current?.head?.sha) return false;
      const latest = currentReview({ repo, pull: current, config, profile, gh, me, handled, now, request: entry.request });
      if (latest.error) {
        reports.push(reportPolicyError(reporter, key, pull.head.sha, latest.error));
        entry.decision = { action: latest.action, rule: latest.rule, direct: latest.direct };
      } else if (latest.action !== decision.action || latest.rule !== decision.rule) return false;
      seen.add(key);
      return true;
    } catch (error) {
      reports.push(reportPolicyError(reporter, key, pull.head.sha, error));
      if (!/HTTP 404|answered 404/.test(error.message)) keep(entry);
      return false;
    }
  });
  await Promise.all(reports);
  return share;
}

const lastReview = (reviews, me) =>
  reviews
    .filter(review => login(review) === me && review.state !== 'PENDING').at(-1)?.commit_id;

const reviewClaims = (host, pull, me, now, config) =>
  othersClaims(host.reactions(pull.number), {
    me, author: login(pull), now, hours: config.reviewClaimHours ?? defaultClaimHours,
  });

const featureFields = { ciClaim: 'ciClaims', pendingHead: 'waitingCI', reviewHold: 'reviewHolds' };

export async function check({ config, gh, me, state, now = () => new Date().toISOString(), handled = {}, notifyReview, reporter, diffCache = new Map() }) {
  const feedback = [];
  const toReview = [];
  const attention = [];
  const updates = [];
  const readinessDigest = [];
  const holds = new Map();
  const firstRun = !state.started;
  const nextState = {
    started: state.started ?? now(),
    feedbackSeen: { ...state.feedbackSeen },
    announcedHeads: { ...state.announcedHeads },
    announcedAt: { ...state.announcedAt },
    ...(config.reviewRules?.length ? { reviewActions: { ...state.reviewActions }, reviewInputs: {} } : {}),
    attentionSeen: { ...state.attentionSeen },
    failuresSeen: { ...state.failuresSeen },
    eventsSeen: { ...state.eventsSeen },
    ownOpen: { ...state.ownOpen },
    checksSeen: { ...state.checksSeen },
    ...(watchJobs(config) ? { cancellations: { ...state.cancellations }, ciClaims: { ...state.ciClaims } } : {}),
    ...(config.watchReviewCI ? { reviewCI: { ...state.reviewCI }, waitingCI: {}, ciClaims: { ...state.ciClaims } } : {}),
    ...(config.holdReviewRequests ? { reviewHolds: {} } : {}),
    ...(config.watchReady ? { readiness: { ...state.readiness } } : {}),
    threadsSeen: { ...state.threadsSeen },
    editsSeen: { ...state.editsSeen },
    stances: {},
    unchanged: {},
    unread: { ...state.unread },
  };
  const closed = [];
  const openNow = new Set();
  const remindAfterMs = (config.remindMinutes ?? 30) * 60 * 1000;
  const announcedRecently = key =>
    Date.parse(now()) - Date.parse(nextState.announcedAt[key] ?? 0) < remindAfterMs;
  const hasCiRules = config.reviewRules?.some(rule => rule.when.ci);
  const lookbackStart = hoursBefore(nextState.started, config.firstRunLookbackHours ?? 24);
  const feedbackOn = (host, number, key) =>
    readFeedback(host, number, { seen: nextState.feedbackSeen[key], start: lookbackStart, me, ignore: config.ignoreCommenters });
  const savedPoint = (valueOf, key) => {
    const values = Object.keys(nextState).filter(field => field !== 'started' && field !== 'unread').map(field => [field, valueOf(field)]);
    const lists = [feedback, toReview, attention, updates, readinessDigest].map(list => [list, list.length]);
    return () => {
      for (const [list, length] of lists) list.length = length;
      for (const [field, value] of values) {
        if (value === undefined) delete nextState[field][key];
        else nextState[field][key] = value;
      }
    };
  };
  const unreadable = async ({ repo, pull, key, error }) => {
    nextState.unread[key] = (nextState.unread[key] ?? 0) + 1;
    await reporter?.reportOnce(`poll:${key}`, error, { service: 'github' });
    if (nextState.unread[key] === failedPollsBeforeNotice) {
      attention.push({ repo, pull, reasons: [`could not be read in ${failedPollsBeforeNotice} checks in a row (${lastLine(error)}). Its updates are not reaching this session`] });
    }
  };
  for (const repo of config.repos) {
    const host = githubAdapter(gh, repo);
    const features = reviewFeatures(host, config, 'github');
    const pulls = host.openRequests();
    const readPull = async (pull, key, keepSoFar) => {
      const runFeature = async (id, evidence, errorKey, options) => {
        const prior = state.reviewHolds?.[key];
        const previous = {
          reviewCI: nextState.reviewCI?.[key], pendingHead: state.waitingCI?.[key], ciClaim: nextState.ciClaims?.[key],
          cancellations: nextState.cancellations?.[key], reviewHold: prior?.reviewer, commentHead: prior?.sha, readiness: nextState.readiness?.[key],
        };
        const result = await features[id]({
          host, pull, reporter, evidence, key, me, now: now(), previous, config,
          claimHours: config.reviewClaimHours, ignoreReviewers: config.ignoreReviewers, ...options,
        });
        const { state: patch = {}, error, notices } = result;
        if (error) await reporter?.reportOnce(`${errorKey}:${key}@${evidence.sha}`, error, { service: 'github' });
        for (const [field, value] of Object.entries(patch)) nextState[featureFields[field] ?? field][key] = value;
        for (const update of result.updates ?? []) updates.push({ repo, pull, ...update });
        if (notices) attention.push({ repo, pull, reasons: notices });
        return result;
      };
      if (config.watchOwnPullRequests && login(pull) === me) {
        if (features.cancellations && !pull.draft) await runFeature('cancellations', host.reviewEvidence(pull, [], me), 'cancelled');
        keepSoFar();
        nextState.ownOpen[key] = { repo, number: pull.number, title: pull.title, ref: pull.head?.ref ?? null };
        const { reviews, comments, fresh, cursors } = feedbackOn(host, pull.number, key);
        if (Object.keys(cursors).length) nextState.feedbackSeen[key] = cursors;
        if (fresh.length) feedback.push({ repo, pull, items: fresh });
        const { events } = await runFeature('timeline', { seen: nextState.eventsSeen[key], start: lookbackStart, headlineOf });
        if (!pull.draft) {
          const detail = host.request(pull.number);
          const runs = host.checks(pull.head.sha);
          const statuses = ownStatuses(host, pull.head.sha);
          if (features.readiness) {
            const evidence = { sha: pull.head.sha, host, pull, detail, reviews, comments, runs, events };
            const { digest, ready } = await runFeature('readiness', evidence, 'ready');
            if (digest) readinessDigest.push(digest);
            if (ready) updates.push({ repo, pull, kind: 'green', text: `ready to queue: #${pull.number} ${pull.title}. Notification only. Do not queue or merge.` });
          }
          const reasons = attentionFor(detail, runs, statuses);
          const newest = newestFailures(pull.head.sha, runs, statuses, nextState.failuresSeen[key]);
          nextState.failuresSeen[key] = newest;
          const failure = newest.run || newest.status ? `${newest.run}:${newest.status}` : undefined;
          const signature = [pull.head.sha, reasons.join('; '), failure].filter(Boolean).join(' ');
          if (reasons.length > 0 && nextState.attentionSeen[key] !== signature) {
            attention.push({ repo, pull, reasons, ...(failure && { failure }) });
          }
          nextState.attentionSeen[key] = reasons.length > 0 ? signature : undefined;
          const green = checksTurnedGreen(runs, statuses, pull.head.sha, nextState.checksSeen[key]);
          nextState.checksSeen[key] = green.next;
          if (green.report) {
            updates.push({ repo, pull, kind: 'green', text: 'all checks passed after a failing or pending run' });
          }
        }
        const edits = editsOnSameHead(pull, nextState.editsSeen[key]);
        nextState.editsSeen[key] = edits.next;
        for (const text of edits.changes) {
          updates.push({ repo, pull, kind: 'edited', text });
        }
        if (features.threads) await runFeature('threads', { seen: nextState.threadsSeen[key] ?? {} });
        return;
      }
      const skipQueue = !config.watchReviewQueue || handled[key] === pull.head?.sha;
      const author = login(pull);
      const candidate = author && reviewCandidate(author, me, pull.draft, config.ignoreAuthors?.includes(author));
      const checkCI = features.reviewCI && candidate && !nextState.reviewCI[key]?.includes(pull.head.sha);
      const checkRuns = features.cancellations && candidate;
      if (!checkCI && !checkRuns && skipQueue) return;
      const reviews = host.reviews(pull.number);
      const lastReviewed = lastReview(reviews, me);
      const checkHold = features.holds && candidate;
      const evidence = (checkCI || checkRuns || checkHold) && host.reviewEvidence(pull, reviews, me);
      const hold = checkHold && await runFeature('holds', evidence, 'review-hold', { skipQueue });
      const askedDirectly = pull.requested_reviewers?.some(user => user.login === me);
      if (hold?.digest) holds.set(key, hold.digest);
      if (checkCI) {
        const { notice } = await runFeature('reviewCI', evidence, 'review-ci');
        if (notice && !hold?.held) updates.push({ repo, pull, kind: 'review', text: notice });
      }
      if (checkRuns) await runFeature('cancellations', evidence, 'cancelled', { claimChecked: checkCI });
      keepSoFar();
      if (skipQueue || (hold?.held && !askedDirectly)) return;
      const released = hold?.released;
      const priorMerge = state.unchanged?.[key];
      let mergeOnly = priorMerge?.head === pull.head.sha && priorMerge.previous === lastReviewed;
      if (mergeOnly) nextState.unchanged[key] = priorMerge;
      const prior = state.stances?.[key];
      const stance = config.quiet?.respectStance && candidate && reviewStance({
        pull, me, host, reviews, prior, now: now(),
        due: prior?.sha === pull.head.sha && !announcedRecently(key) && lastReviewed !== pull.head.sha,
      });
      if (stance) nextState.stances[key] = stance.state;
      if (hold?.held && !stance?.renewed && nextState.announcedHeads[key] === pull.head.sha) return;
      if (released) delete nextState.announcedHeads[key];
      const reason = stance?.renewed ? 'review requested again' : released ? hold.notice : needsReview(pull, { me, ignore: config.ignoreAuthors, myLastReviewedHead: lastReviewed });
      if (!reason) return;
      let diff;
      if (nextState.reviewInputs) {
        const inputs = [config.reviewRules, me, pull.head.sha, pull.base?.sha, pull.user.login, pull.user.type,
          pull.labels?.map(label => label.name), pull.requested_reviewers?.map(user => user.login),
          pull.requested_teams?.map(team => team.slug), lastReviewed];
        const fingerprint = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
        nextState.reviewInputs[key] = fingerprint;
        if (!released && !stance?.renewed && state.reviewInputs?.[key] === fingerprint) {
          const ignored = state.reviewActions?.[key] === 'ignore';
          if (ignored && !hasCiRules) return;
          if (!ignored && state.announcedHeads?.[key] === pull.head.sha && announcedRecently(key)) return;
        }
        diff = diffCache.get(key);
        if (!diff || diff.head !== pull.head.sha || diff.base !== pull.base?.sha) {
          diff = { head: pull.head.sha, base: pull.base?.sha };
          diffCache.set(key, diff);
        }
      }
      const { decision, changes, error } = reviewFor({ config, host, repo, pull, me, previous: lastReviewed, diff, commits: features.commits });
      if (error) {
        await reportPolicyError(reporter, key, pull.head.sha, error);
        delete nextState.reviewInputs[key];
      }
      const sameAction = !nextState.reviewActions || nextState.reviewActions[key] === decision.action;
      if (nextState.reviewActions) {
        nextState.reviewActions[key] = decision.action;
      }
      if (decision.action === 'ignore') return;
      const reminder = !stance?.renewed && nextState.announcedHeads[key] === pull.head.sha && sameAction;
      const announce = !reminder || !announcedRecently(key);
      const recent = !firstRun || isRecent(pull, now(), config.firstRunLookbackHours ?? 24);
      let claimedBy;
      const claims = () => (claimedBy ??= reviewClaims(host, pull, me, now(), config));
      await features.tabs?.({ notifyReview, repo, pull, recent, decision, now, claims });
      if (announce) {
        let described = reason;
        if (lastReviewed && !released && !reminder && !stance?.request) {
          try {
            const change = changes();
            described = change.reason;
            if (config.quiet?.mergeOnly && change.mergeOnly && unchangedMerge(host, pull, lastReviewed)) {
              mergeOnly = true;
              nextState.unchanged[key] = { head: pull.head.sha, previous: lastReviewed };
            }
          } catch (error) {
            await reporter?.reportOnce(`compare:${key}@${pull.head.sha}`, error, { service: 'github' });
          }
        }
        if (reminder && !isRecent(pull, now(), (config.remindWithinDays ?? 7) * 24)) {
          return;
        }
        nextState.announcedHeads[key] = pull.head.sha;
        nextState.announcedAt[key] = now();
        if (recent) {
          const reviewers = claims();
          toReview.push({
            repo,
            pull,
            ...(config.reviewRules?.length ? { decision } : {}),
            ...(mergeOnly && { mergeOnly }),
            ...(stance?.stance && { stance: true }),
            ...(stance?.request && { request: stance.request }),
            reason: reminder ? `${reason}, still not reviewed` : described,
            ...(reviewers.length > 0 ? { claimedBy: reviewers } : {}),
          });
        }
      }
    };
    for (const pull of pulls) {
      const key = `${repo}#${pull.number}`;
      openNow.add(key);
      let undo = savedPoint(field => state[field]?.[key], key);
      const keepSoFar = () => {
        undo = savedPoint(field => (['stances', 'unchanged', 'reviewInputs'].includes(field) ? state[field] : nextState[field])?.[key], key);
      };
      try {
        await readPull(pull, key, keepSoFar);
        delete nextState.unread[key];
      } catch (error) {
        undo();
        await unreadable({ repo, pull, key, error });
      }
    }
  }
  for (const [key, own] of Object.entries(state.ownOpen ?? {})) {
    if (openNow.has(key) || !config.repos.includes(own.repo)) {
      continue;
    }
    const pull = { number: own.number, title: own.title, head: { ref: own.ref ?? null } };
    let detail;
    try {
      const host = githubAdapter(gh, own.repo);
      detail = host.request(own.number);
      if (detail?.state === 'closed') {
        const { fresh, cursors } = feedbackOn(host, own.number, key);
        if (Object.keys(cursors).length) nextState.feedbackSeen[key] = cursors;
        if (fresh.length) feedback.push({ repo: own.repo, pull: { ...pull, head: { ...pull.head, sha: detail.head?.sha } }, items: fresh });
      }
    } catch (error) {
      await unreadable({ repo: own.repo, pull, key, error });
      if (nextState.unread[key] < failedPollsBeforeNotice) continue;
    }
    delete nextState.unread[key];
    delete nextState.ownOpen[key];
    if (nextState.readiness) delete nextState.readiness[key];
    if (detail?.state === 'closed') {
      closed.push({
        repo: own.repo,
        pull,
        merged: Boolean(detail.merged_at),
      });
    }
  }
  forgetClosed(nextState, { repos: config.repos, open: openNow, now: now() });
  if (config.quiet) {
    const observed = Date.parse(now());
    for (const entry of [...feedback, ...toReview, ...attention, ...updates]) {
      entry.viewer = me;
      entry.observed = observed;
    }
  }
  return { feedback, toReview, attention, closed, updates, state: nextState, ...(readinessDigest.length ? { readinessDigest } : {}), ...(holds.size ? { holds: [...holds.values()] } : {}) };
}

const cursorFields = ['feedbackSeen', 'eventsSeen'];
const keepCursorsHours = 90 * 24;

const cursorAt = cursor =>
  typeof cursor === 'string' ? cursor : cursor?.at ?? Object.values(cursor ?? {}).map(feed => feed?.at ?? '').sort().at(-1) ?? '';

function forgetClosed(state, { repos, open, now }) {
  const oldest = hoursBefore(now, keepCursorsHours);
  for (const [field, entries] of Object.entries(state)) {
    if (field === 'started' || field === 'ownOpen') continue;
    for (const [key, value] of Object.entries(entries)) {
      const closed = repos.includes(key.split('#')[0]) && !open.has(key) && !state.ownOpen[key];
      if (closed && (!cursorFields.includes(field) || cursorAt(value) < oldest)) delete entries[key];
    }
  }
}

const isRecent = (pull, nowIso, hours) =>
  Date.parse(nowIso) - Date.parse(pull.updated_at ?? pull.created_at ?? 0) <= hours * 60 * 60 * 1000;

export function wakeMessage({ feedback = [], toReview = [], attention = [], closed = [], notices = [], updates = [] }, { retryCommands } = {}) {
  const lines = [];
  if (notices.length > 0) {
    lines.push('GitHub: pull requests now followed by another session:');
    for (const { text } of notices) {
      lines.push(`- ${text}`);
    }
  }
  if (closed.length > 0) {
    lines.push('GitHub: your pull requests that closed:');
    for (const { repo, pull, merged } of closed) {
      lines.push(`- #${pull.number} ${pull.title} (https://github.com/${repo}/pull/${pull.number}): ${merged ? 'merged' : 'closed without merging'}`);
    }
  }
  if (attention.length > 0) {
    const cancelled = attention.some(entry => entry.reasons.some(reason => /^(cancelled|requested rerun)/.test(reason)));
    lines.push(cancelled
      ? 'GitHub: pull requests needing attention' + (retryGuidance(retryCommands) || ':')
      : 'GitHub: your pull requests that need attention:');
    for (const { repo, pull, reasons } of attention) {
      lines.push(`- #${pull.number} ${pull.title} (${pullUrl(repo, pull)}): ${reasons.join('; ')}`);
    }
  }
  if (updates.length > 0) {
    lines.push(updates.some(item => item.kind === 'review') ? 'GitHub: pull request updates:' : 'GitHub: changes on your pull requests:');
    for (const { repo, pull, text } of updates) {
      lines.push(`- #${pull.number} ${pull.title} (${pullUrl(repo, pull)}): ${text}`);
    }
  }
  if (feedback.length > 0) {
    lines.push('GitHub: new feedback on your pull requests:');
    for (const { repo, pull, items } of feedback) {
      lines.push(`- #${pull.number} ${pull.title} (${pullUrl(repo, pull)}): ${summarizeFeedback(items)}`);
    }
  }
  const reviews = toReview.filter(entry => entry.decision?.action !== 'notify');
  const notifications = toReview.filter(entry => entry.decision?.action === 'notify');
  for (const [entries, heading] of [
    [reviews, 'GitHub: pull requests to review:'],
    [notifications, 'GitHub: notifications for human review only. Do not review these pull requests:'],
  ]) {
    if (!entries.length) continue;
    lines.push(heading);
    for (const { repo, pull, reason, decision } of entries) {
      const context = decision ? `, head ${pull.head.sha}, rule ${decision.rule ?? 'default'}` : '';
      lines.push(`- #${pull.number} ${pull.title} by ${login(pull)}, ${reason}${context} (${pullUrl(repo, pull)})`);
    }
  }
  if (lines.length === 0) {
    return null;
  }
  if (toReview.some(entry => entry.decision)) {
    if (reviews.length) lines.push('Verify the current head before reviewing. Recheck the policy if the head changed.');
    if (feedback.length || attention.length || closed.length || updates.length) lines.push('Handle updates on your own pull requests as your instructions say.');
  } else {
    lines.push('Fix what needs attention, answer the feedback on your pull requests, review the new ones and update the state of anything that closed, as your instructions say.');
  }
  return lines.join('\n');
}

const currentBranch = (cwd, run = execFileSync) => {
  try {
    const branch = run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return branch && branch !== 'HEAD' ? branch : null;
  } catch {
    return null;
  }
};

const fieldKinds = { feedback: 'feedback', attention: 'attention', toReview: 'review', closed: 'closed', updates: null };

const kindOf = (field, entry) => fieldKinds[field] ?? entry.kind;

const offSummary = (field, entry) => {
  if (field === 'feedback') {
    return summarizeFeedback(entry.items ?? []);
  }
  if (field === 'attention') {
    return (entry.reasons ?? []).join('; ');
  }
  if (field === 'closed') {
    return entry.merged ? 'merged' : 'closed without merging';
  }
  if (field === 'updates') {
    return entry.text;
  }
  return `by ${login(entry.pull)}, ${entry.reason}`;
};

const defaultMode = (kind, scope) => (scope && ['closed', 'thread', 'edited'].includes(kind) ? 'batch' : 'wake');

function classify(share, { scope, profile }) {
  if (!profile && !share.toReview?.some(entry => entry.decision?.action === 'queue')) {
    return { ...splitBatched(share, scope), off: [] };
  }
  const wakeNow = { ...emptyShare(), notices: share.notices ?? [] };
  const batched = emptyShare();
  const off = [];
  for (const field of Object.keys(fieldKinds)) {
    for (const entry of share[field] ?? []) {
      const kind = kindOf(field, entry);
      const outsideReviewers = field === 'toReview' && profile?.reviewAuthors && !profile.reviewAuthors.includes(login(entry.pull));
      const mode = outsideReviewers ? 'off' : (modeFor(profile, kind) ?? defaultMode(kind, scope));
      if (mode === 'off') {
        off.push({ kind, key: pullKey(entry.repo, entry.pull.number), summary: offSummary(field, entry) });
      } else {
        (mode === 'batch' || entry.decision?.action === 'queue' ? batched : wakeNow)[field].push(entry);
      }
    }
  }
  return { now: wakeNow, batched, off };
}

export function muteLine(share) {
  const kinds = [
    ...new Set(Object.keys(fieldKinds).flatMap(field => (share[field] ?? []).map(entry => kindOf(field, entry)))),
  ];
  return kinds.length > 0
    ? `Not worth a wake? Run node ${hintFolder}/github-watcher.mjs mute ${kinds[0]}${kinds.length > 1 ? ` (or ${kinds.slice(1).join(', ')})` : ''}.`
    : null;
}

const routedKeys = share =>
  [
    ...new Set(
      Object.keys(fieldKinds).flatMap(field => (share[field] ?? []).map(({ repo, pull }) => pullKey(repo, pull.number))),
    ),
  ];

function githubRoutes(store, session, sessions, now) {
  const options = { dir: store.dir, sessions: { [session]: { agent, seenAt: now }, ...sessions }, now };
  const reviews = usageRouter('github', options);
  const updates = usageRouter('github', { ...options, kind: 'update' });
  const route = review => review ? reviews : updates;
  const unowned = (repo, review) => route(review).choose(live => live[session] ? session : sessionFor({ repo }, live, now));
  const hold = share => {
    for (const [field, entries] of Object.entries(share)) {
      for (const entry of entries) route(field === 'toReview' || entry.kind === 'review').hold([{ field, entry }]);
    }
  };
  const take = () => {
    const held = emptyShare();
    const matches = ({ entry }) => entry.repo?.toLowerCase() === sessions[session]?.repo?.toLowerCase();
    for (const router of [reviews, updates]) {
      for (const { field, entry, queuedAt } of router.take(session, matches)) held[field].push({ ...entry, queuedAt });
    }
    return held;
  };
  return { unowned, hold, take };
}

const shareEntries = share => Object.entries(share).flatMap(([field, entries]) => entries.map(entry => ({ field, entry })));

const shareOf = entries => entries.reduce((share, { field, entry }) => ({ ...share, [field]: [...share[field], entry] }), emptyShare());

const kindsIn = ({ field, entry }) => (field === 'notices' ? [] : [kindOf(field, entry)]);

export function deliver({ result, store, session, scope, now, waitMs = unreadAfterMs, profile = null }) {
  const claims = store.claims();
  const sessions = store.sessions();
  const bound = activeBound(store.bound(), now);
  const { kept: unbound, held } = holdBound(result, bound);
  const { kept, claimed } = holdClaimed(unbound, now);
  recordOff(store.dir, result.holds ?? [], now);
  recordOff(store.dir, result.readinessDigest ?? [], now);
  recordOff(store.dir, claimed, now);
  recordOff(
    store.dir,
    [...held].map(([key, count]) => ({
      kind: 'bound',
      key,
      summary: `${count} ${count === 1 ? 'event' : 'events'} held while bound until ${bound[anyCase(key)]}`,
    })),
    now,
  );
  const ownerOf = (repo, branch) => watcherOwner(store.dir, 'github', { project: 'github.com/' + repo, branch }, sessions, now);
  const routes = githubRoutes(store, session, sessions, now);
  const shares = routeResult(kept, { claims, sessions, starter: session, now, scope, ownerOf, unowned: routes.unowned });
  const closedKeys = result.closed.map(({ repo, pull }) => pullKey(repo, pull.number));
  withFileLock(store.claimsFile, () => store.saveClaims(expireClaims(store.claims(), { closedKeys, sessions, now })));
  let own = emptyShare();
  const sent = [];
  for (const [target, share] of shares) {
    const { now: wakeNow, batched, off } = classify(share, { scope, profile });
    recordOff(store.dir, off, now);
    if (!target) {
      routes.hold(mergeShares(wakeNow, batched));
      continue;
    }
    store.addBatch(target, batched, now);
    if (target === session) {
      own = wakeNow;
    } else {
      store.addPending(target, wakeNow, now);
      if (scope) {
        sent.push({ key: target, text: `${routedKeys(share).join(', ')} sent to session ${target}` });
      }
    }
  }
  store.addBatch(session, { ...emptyShare(), notices: sent }, now);
  return mergeShares(
    own, routes.take(),
    store.takePending(session) ?? emptyShare(),
    store.takeUnread({ except: session, now, sessions, waitMs }),
    store.takeDueBatch(session, { now, waitMs }),
  );
}

export function verifyClaim(gh, me, repo, number) {
  const pull = githubAdapter(gh, repo).request(number, { fresh: true });
  if (!pull) {
    return `${repo}#${number} was not found`;
  }
  if (login(pull) !== me) {
    return `${repo}#${number} is ${login(pull)}'s pull request; only your own can be claimed`;
  }
  return null;
}

const runsAsScript = isMainModule(import.meta.url);
const repoOfFolder = folders => cwd => sessionRepo(cwd) ?? folderRepo(cwd, folders);

export function alertMessage(share, { store, config, session, now }) {
  if (isEmptyShare(share)) return null;
  return githubMessage(share, { store, config, session, now, summarize: offSummary, legacy: wakeMessage, pullUrl });
}

function toolLogin(input) {
  if (!/\b(?:git\b.*\bpush|gh\s+(?:pr\s+(?:edit|review|comment)|run\s+rerun|api\b.*(?:-X|--method|-f|-F)))\b/.test(commandOf(input))) return;
  try {
    if (proxyEnabled()) return proxyGithub().page('user')?.login;
    return execFileSync('gh', ['api', 'user', '--jq', '.login'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

if (runsAsScript && process.argv[2] === 'post') {
  if (!watches('github')) process.exit(0);
  const input = readHookInput();
  if (shellTools.test(input.tool_name ?? '')) {
    const config = readConfig(configPath('github'), readProfile());
    recordToolUse(input, {
      actor: config?.quiet.selfCaused ? toolLogin(input) : undefined,
      store: routingStore(stateDir()),
      now: () => new Date().toISOString(),
      branchOf: currentBranch,
      repoOf: repoOfFolder(config?.folders ?? {}),
    });
  }
  process.exit(0);
}

if (runsAsScript && process.argv[2] === 'claim') {
  const [, , , target, flag, sessionArg] = process.argv;
  const match = /^([^\s#]+\/[^\s#]+)#(\d+)$/.exec(target ?? '');
  const config = readConfig();
  if (!match || !config) {
    process.stderr.write('usage: github-watcher.mjs claim owner/repo#123 [--session <id>]\n');
    process.exit(1);
  }
  const [, repo, number] = match;
  const gh = makeGh(config);
  const problem = verifyClaim(gh, gh('user')[0]?.login, repo, Number(number));
  if (problem) {
    process.stderr.write(`${problem}\n`);
    process.exit(1);
  }
  if (flag === '--session' && sessionArg) {
    followPull(routingStore(stateDir()), pullKey(repo, Number(number)), { session: sessionArg, at: new Date().toISOString() });
  }
  process.stdout.write(`claimed ${repo}#${number}\n`);
  process.exit(0);
}

if (runsAsScript && process.argv[2] === 'setup') {
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write(`${presetTable()}\n\n`);
  try {
    const profile = await runSetup(question => prompt.question(`${question}\n> `));
    process.stdout.write(`Saved ${profilePath()}: ${JSON.stringify(profile)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  } finally {
    prompt.close();
  }
  process.exit();
}

if (runsAsScript && process.argv[2] === 'mute') runMute();

if (runsAsScript && process.argv[2] === 'digest') {
  const lines = digestLines(stateDir());
  process.stdout.write(`${lines.length > 0 ? lines.join('\n') : 'Nothing was switched off in the last 7 days.'}\n`);
  process.exit(0);
}

if (runsAsScript && ['bind', 'unbind'].includes(process.argv[2])) {
  const [, , mode, target, flag, until] = process.argv;
  const match = /^([^\s#]+\/[^\s#]+)#(\d+)$/.exec(target ?? '');
  const deadline = flag === '--until' ? Date.parse(until ?? '') : NaN;
  if (!match || (mode === 'bind' && Number.isNaN(deadline))) {
    process.stderr.write('usage: github-watcher.mjs bind owner/repo#123 --until <ISO time>, or unbind owner/repo#123\n');
    process.exit(1);
  }
  const store = routingStore(stateDir());
  const key = pullKey(match[1], Number(match[2]));
  process.stdout.write(`${mode === 'bind' ? bindPull(store, key, new Date(deadline).toISOString()) : unbindPull(store, key)}\n`);
  process.exit(0);
}

if (runsAsScript && process.argv[2] === 'handled') {
  const [, , , key, sha] = process.argv;
  if (!key || !sha) {
    process.stderr.write('usage: github-watcher.mjs handled owner/repo#123 <head sha>\n');
    process.exit(1);
  }
  markHandled(key, sha);
  process.exit(0);
}

if (runsAsScript && !['post', 'claim', 'handled', 'setup', 'mute', 'digest', 'bind', 'unbind'].includes(process.argv[2])) {
  if (!watches('github')) process.exit(0);
  const reporter = errorReporter({ hook: 'github-watcher' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const profile = readProfile();
  const found = await watcherConfig(configPath('github'), profile, reporter);
  if (!found) {
    process.exit(0);
  }
  const input = readHookInput();
  const cwd = input.cwd ?? process.cwd();
  const slug = sessionRepo(cwd) ?? folderRepo(cwd, found.folders);
  const repos = reposForSession(found.repos, slug);
  if (repos.length === 0) {
    process.exit(0);
  }
  const config = { ...found, repos };
  const session = input.session_id ?? 'session';
  const store = routingStore(stateDir());
  updateSessions(store, sessions => touchSession(sessions, session, { agent, at: new Date().toISOString(), repo: slug, branch: currentBranch(cwd) }));
  const takeWaiting = () => mergeShares(
    githubRoutes(store, session, store.sessions(), new Date().toISOString()).take(),
    store.takeBatch(session) ?? emptyShare(),
    store.takePending(session) ?? emptyShare(),
  );
  const gate = wakeGate({ session, source: 'github' });
  const messageFor = share => {
    const wake = alertMessage(share, { config, store, session });
    const hint = profile && wake ? muteLine(share) : null;
    return wake && hint ? `${wake}\n${hint}` : wake;
  };
  const alertFor = async (share, { gh, me, notices } = {}) => {
    if (share.toReview.some(entry => entry.decision && entry.queuedAt)) {
      const keep = entry => store[entry.decision.action === 'queue' ? 'addBatch' : 'addPending'](session, { toReview: [entry] });
      await refreshReviews(share, { config: found, profile, gh, me, reporter, keep });
    }
    return eventAlert({ source: 'github', notices, events: shareEntries(share), kindsOf: kindsIn, render: entries => messageFor(shareOf(entries)) });
  };
  if (!config.quiet.digest) gate.wake(await alertFor(takeWaiting()));
  stateName = `github-watcher-${repoKey(slug)}`;
  const lock = path.join(stateDir(), `${stateName}.lock`);
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const giveUpAt = Date.now() + giveUpAfterMs;
  let polling = claimLock(lock);
  if (!polling) {
    gate.wake(await alertFor(takeWaiting()));
    polling = await waitForPending('github', session, { gate, lock, giveUpAt, take: () => store.takePending(session), alert: share => alertFor(share) });
  }
  if (!polling) process.exit(0);
  try {
    const diffCache = new Map();
    const notifyReview = reviewTabNotifier({ config, store, profile, reporter });
    let gh, me;
    let initial = true;
    while (Date.now() < afterSnooze(giveUpAt)) {
      let result, failure;
      let signedOut = false;
      try {
        gh ??= makeGh(config);
        me ??= gh('user')[0]?.login;
        if (!me) throw new Error('GitHub did not say who is signed in');
        result = await check({ config, gh, me, state: readState(), handled: readHandled(), notifyReview, reporter, diffCache });
      } catch (error) {
        failure = error;
        signedOut = !me && signInFailed(error);
        await reporter.reportOnce(`check:${error.message}`, error, { service: 'github' });
      }
      recordPoll('github', failure && pollReason(failure), { target: slug ?? 'all' });
      let waiting = initial && config.quiet.digest ? takeWaiting() : emptyShare();
      initial = false;
      if (result) {
        const own = deliver({ result, store, session, scope: config.scope, now: new Date().toISOString(), profile });
        waiting = mergeShares(waiting, own);
      }
      const failing = path.join(stateDir(), `${stateName}-failing.json`);
      const notice = signedOut ? signInNotice(failing) : pollFailureNotice(failing, failure);
      const ready = gate.admit(await alertFor(waiting, { gh, me, notices: notice ? [notice] : [] }));
      if (result) writeState(result.state);
      if (ready) gate.deliver(ready);
      if (signedOut) break;
      if (schedulePoll(config.pollSeconds * 1000)) break;
      await gate.pause(config.pollSeconds * 1000);
    }
  } finally {
    releaseLock(lock);
  }
  await gate.settle();
}
