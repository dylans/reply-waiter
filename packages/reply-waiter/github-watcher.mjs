#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { githubDefaults as defaults } from './watcher-defaults.mjs';
import { claimLock, exitWhenCodeChanges, isMainModule, readHookInput, releaseLock, stateFiles, turnedGreen, wakeSession } from './wake-engine/index.mjs';
import { digestLines, modeFor, muteKind, presetTable, profilePath, readProfile, recordOff, runSetup } from './presets.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import {
  applyClaim,
  emptyShare,
  expireClaims,
  isEmptyShare,
  mergeShares,
  movedNotice,
  pullKey,
  recordToolUse,
  routeResult,
  routingStore,
  activeBound,
  bindPull,
  holdBound,
  holdClaimed,
  splitBatched,
  touchSession,
  unbindPull,
  unreadAfterMs,
} from './github-routing.mjs';
import { reviewCandidate, cachedClaim, activeClaim, followingClaim, checkRunsFor } from './review-poll.mjs';
import { removalDetails } from './merge-queue.mjs';
import { readiness, humanReviewer, heldReview, reviewFor, reviewRules, describeChanges } from './review-policy.mjs';
import { cancellationNotices, recentRelease, finishedChecks, defaultClaimHours, githubEyes, othersClaims } from './review-claims.mjs';

const giveUpAfterMs = 24 * 60 * 60 * 1000;

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const stateDir = () =>
  process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter');

const configPath = () =>
  process.env.REPLY_WAITER_GITHUB_CONFIG ?? path.join(os.homedir(), '.config', 'reply-waiter', 'github.json');

export function readConfig(file = configPath(), profile = null) {
  const config = (fs.existsSync(file) ? parsed(fs.readFileSync(file, 'utf8')) : null) ?? {};
  const repos = Array.isArray(config.repos) && config.repos.length > 0 ? config.repos : (profile?.repos ?? [...defaults.repos]);
  if (repos.length === 0) {
    return null;
  }
  return {
    repos,
    watchReviewCI: (config.watchReviewCI ?? defaults.watchReviewCI) === true,
    flagCancelledRuns: (config.flagCancelledRuns ?? defaults.flagCancelledRuns) === true,
    ignoreReviewers: config.ignoreReviewers ?? structuredClone(defaults.ignoreReviewers),
    holdReviewRequests: (config.holdReviewRequests ?? defaults.holdReviewRequests) === true,
    showCommitSubjects: (config.showCommitSubjects ?? defaults.showCommitSubjects) === true,
    watchReady: (config.watchReady ?? defaults.watchReady) === true,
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

export function makeGh(config, run = execFileSync) {
  const env = { ...process.env };
  if (config.ghUser) {
    delete env.GH_TOKEN;
    env.GH_TOKEN = run('gh', ['auth', 'token', '--user', config.ghUser], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  }
  const api = apiPath =>
    parsed(run('gh', ['api', '--paginate', '--slurp', apiPath], { encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }))?.flat() ?? [];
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

export const reviewThreadsQuery =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes { id isResolved path } } } } }';

export function reviewThreadChanges(threads, seen) {
  const changes = [];
  const next = {};
  for (const thread of threads) {
    next[thread.id] = thread.isResolved;
    if (thread.id in seen && seen[thread.id] !== thread.isResolved) {
      changes.push(`a review thread on ${thread.path ?? 'the pull request'} was ${thread.isResolved ? 'resolved' : 'unresolved'}`);
    }
  }
  return { changes, next };
}

export function checksTurnedGreen(runs, head, seen) {
  const failing = runs.some(run => failingConclusions.includes(run.conclusion));
  const pending = runs.some(run => run.conclusion == null);
  return turnedGreen(seen, { head, failing, pending, passed: runs.length > 0 && !failing && !pending });
}

export function editsOnSameHead(pull, seen) {
  const now = { head: pull.head?.sha ?? null, title: pull.title ?? '', body: pull.body ?? '' };
  if (!seen || seen.head !== now.head) {
    return { changes: [], next: now };
  }
  const changes = [
    ...(seen.title !== now.title ? ['the title changed without a new commit'] : []),
    ...(seen.body !== now.body ? ['the description changed without a new commit'] : []),
  ];
  return { changes, next: now };
}

const login = item => item.user?.login ?? '';
const timeOf = item => item.submitted_at ?? item.created_at ?? '';

export function feedbackSince(items, { me, since, ignore }) {
  return items
    .filter(item => login(item) !== me && !ignore.includes(login(item)) && timeOf(item) > since)
    .sort((a, b) => timeOf(a).localeCompare(timeOf(b)));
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

const eventReason = event => {
  if (event.event === 'review_dismissed') {
    const message = headlineOf(event.dismissed_review?.dismissal_message);
    const what = event.dismissed_review?.state === 'APPROVED' ? 'an approval' : 'a review';
    return `${what} was dismissed${message ? ` (${message})` : ''}`;
  }
  if (event.event === 'removed_from_merge_queue') {
    return 'removed from the merge queue';
  }
  return null;
};

export function timelineReasons(events, since) {
  return events
    .filter(event => (event.created_at ?? '') > since)
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map(event => ({ at: event.created_at, reason: eventReason(event), ...(event.event === 'removed_from_merge_queue' ? { removal: event } : {}) }))
    .filter(entry => entry.reason);
}

export function newCommitsReason(rangeCommits, ownCommits, base) {
  return describeChanges(rangeCommits, ownCommits, base).reason;
}

const failingConclusions = ['failure', 'timed_out', 'action_required'];

export function attentionFor(detail, checkRuns) {
  const reasons = [];
  if (detail?.mergeable_state === 'dirty') {
    reasons.push('merge conflict with the base branch');
  }
  const failing = [...new Set(checkRuns.filter(run => failingConclusions.includes(run.conclusion)).map(run => run.name))];
  if (failing.length > 0) {
    reasons.push(`failing checks: ${failing.join(', ')}`);
  }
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

export function readHandled(file = handledFile()) {
  return (fs.existsSync(file) ? parsed(fs.readFileSync(file, 'utf8')) : null) ?? {};
}

export function markHandled(key, sha, file = handledFile()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...readHandled(file), [key]: sha }, null, 2));
}

const stateFile = () => path.join(stateDir(), `${stateName}.json`);

export function readState(file = stateFile()) {
  return (fs.existsSync(file) ? parsed(fs.readFileSync(file, 'utf8')) : null) ?? { feedbackSeen: {}, announcedHeads: {} };
}

const writeState = (state, file = stateFile()) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
};

export function explainReview(target, { profile = readProfile(), config = readConfig(configPath(), profile), gh, handled = readHandled(), now = new Date().toISOString() } = {}) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:\/(?:changes|files)?)?$/.exec(target);
  if (!match) throw new Error('Expected a GitHub pull request URL');
  const repo = config?.repos.find(item => item.toLowerCase() === match[1].toLowerCase());
  if (!repo || !config.watchReviewQueue) return 'ignore — repository or review queue disabled';
  reviewRules(config.reviewRules);
  gh ??= makeGh(config);
  const me = gh('user')[0]?.login;
  const pull = gh(`repos/${repo}/pulls/${match[2]}`)[0];
  const { action, why } = currentReview({ repo, pull, gh, me, handled, profile, config, now });
  if (action === 'ignore') return `${repo}#${pull.number}@${pull.head.sha} ignore — ${why}`;
  const timing = modeFor(profile, 'review') === 'batch' || action === 'queue' ? 'batched' : 'immediate';
  return `${repo}#${pull.number}@${pull.head.sha} ${action} (${timing}) — ${why}`;
}

function currentReview({ repo, pull, gh, me, handled, profile, config, now }) {
  if (!me || !pull?.head?.sha) throw new Error('Cannot read GitHub account or pull request head');
  const key = pullKey(repo, pull.number);
  const skip = why => ({ action: 'ignore', why });
  if (pull.state !== 'open') return skip('closed');
  if (pull.draft) return skip('draft');
  if (login(pull) === me) return skip('own pull request');
  if (config.ignoreAuthors.includes(login(pull))) return skip('ignored author');
  if (handled[key] === pull.head.sha) return skip('already handled');
  if (activeBound(routingStore(stateDir()).bound(), now)[key]) return skip('bound to another watcher');
  const previous = lastReview(gh, repo, pull, me);
  if (previous === pull.head.sha) return skip('already reviewed');
  const { decision, error } = reviewFor({ config, gh, repo, pull, me, previous });
  const rule = config.reviewRules?.find(item => item.name === decision.rule);
  const why = error
    ? `policy unavailable (${error.message}), using default`
    : rule ? `rule ${rule.name} matched ${JSON.stringify(rule.when)}` : 'no matching rule';
  if (decision.action === 'ignore') return skip(why);
  if (reviewClaims(gh, repo, pull, me, now, config).length) return skip('another reviewer claimed this PR');
  if (modeFor(profile, 'review') === 'off' || (profile?.reviewAuthors && !profile.reviewAuthors.includes(login(pull)))) return skip('profile muted this review');
  return { ...decision, why, error };
}

const reportPolicyError = (reporter, key, sha, error) =>
  reporter.reportOnce(`review-policy:${key}@${sha}`, error, { service: 'github' });

export async function refreshReviews(share, { config, profile, gh, me, handled = readHandled(), now = new Date().toISOString(), reporter }) {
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
      const current = gh(`repos/${repo}/pulls/${pull.number}`)[0];
      if (pull.head.sha !== current?.head?.sha) return false;
      const latest = currentReview({ repo, pull: current, config, profile, gh, me, handled, now });
      if (latest.error) {
        reports.push(reportPolicyError(reporter, key, pull.head.sha, latest.error));
        entry.decision = { action: latest.action, rule: latest.rule, direct: latest.direct };
      } else if (latest.action !== decision.action || latest.rule !== decision.rule) return false;
      seen.add(key);
      return true;
    } catch (error) {
      reports.push(reportPolicyError(reporter, key, pull.head.sha, error));
      return false;
    }
  });
  await Promise.all(reports);
  return share;
}

const lastReview = (gh, repo, pull, me, reviews = gh(`repos/${repo}/pulls/${pull.number}/reviews?per_page=100`)) =>
  reviews
    .filter(review => login(review) === me && review.state !== 'PENDING').at(-1)?.commit_id;

const reviewClaims = (gh, repo, pull, me, now, config) =>
  othersClaims(githubEyes(gh(`repos/${repo}/issues/${pull.number}/reactions?content=eyes&per_page=100`)), {
    me, author: login(pull), now, hours: config.reviewClaimHours ?? defaultClaimHours,
  });

function cancelledChecks(runs, repo, sha) {
  return cancellationNotices(runs.filter(run => !run.head_sha || run.head_sha === sha).map(run => ({
    name: run.name, result: run.conclusion ?? run.status,
    id: /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(run.details_url ?? run.html_url)?.[1],
  })), 'github', repo);
}

function reviewedChecks(gh, repo, pull, runs) {
  const sha = pull.head.sha;
  const base = `repos/${repo}/commits/${sha}`;
  const statuses = gh(`${base}/status?per_page=100`).flatMap(page => page.statuses ?? [page]).filter(status => status.context);
  if (!runs.length && !statuses.length) return null;
  if (runs.some(run => run.status !== 'completed' || !run.conclusion) || statuses.some(status => status.state === 'pending')) return null;
  const failures = runs.filter(run => ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(run.conclusion)).map(run => run.name);
  failures.push(...statuses.filter(status => status.state !== 'success').map(status => status.context));
  if (gh(`repos/${repo}/pulls/${pull.number}`)[0]?.head?.sha === sha) return finishedChecks(`#${pull.number}`, sha, failures);
}

export const readinessQuery = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner,name:$name) {
    pullRequest(number:$number) {
      state isDraft headRefOid reviewDecision
      latestOpinionatedReviews(first:100,writersOnly:true) { nodes { state author { __typename login } } }
      reviewRequests(first:100) { nodes { requestedReviewer { ... on Team { slug } } } }
      commits(last:1) { nodes { commit {
        oid statusCheckRollup { contexts(first:100, after:$after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            ... on CheckRun { isRequired(pullRequestNumber:$number) status conclusion }
            ... on StatusContext { isRequired(pullRequestNumber:$number) state }
          }
        } }
      } } }
    }
  }
}`;

function withinLimits(text, limits) {
  const body = String(text ?? '').replace(/[*_`]/g, '');
  if (!/^[ \t|]*(?:🔴[ \t]*)?\d+[ \t]+blocking\b/im.test(body)) return false;
  const counts = {};
  for (const [, count, key] of body.toLowerCase().matchAll(/\b(\d+)\s+(blocking|suggestion|question)s?\b/g)) {
    const field = key === 'blocking' ? key : key + 's';
    counts[field] = Math.max(counts[field] ?? 0, Number(count));
  }
  return Object.entries(limits).every(([field, limit]) => Number.isSafeInteger(limit) && limit >= 0 && counts[field] <= limit);
}

function cleanReview(reviews, comments, runs, config, sha, limits) {
  const { readyReviewer: reviewer, readyReviewerCheck: checkName, readyReviewerGraceSeconds: grace = defaults.readyReviewerGraceSeconds } = config;
  const requireCounts = Object.keys(config.readyReviewerMax ?? {}).length > 0;
  const results = reviews.filter(item => item.commit_id === sha && login(item) === reviewer);
  if (!results.length) {
    if (!checkName) return false;
    const run = runs.filter(item => item.head_sha === sha && item.name === checkName).sort((a,b) => b.id - a.id)[0];
    if (run?.status !== 'completed' || run.conclusion !== 'success') return false;
    const output = [run.output?.title, run.output?.summary, run.output?.text].filter(Boolean).join('\n');
    if (/\d+\s+blocking/i.test(output)) return withinLimits(output, limits);
    const start = Date.parse(run.started_at);
    const end = Date.parse(run.completed_at) + (Number.isSafeInteger(grace) && grace >= 0 ? grace * 1000 : 0);
    const stale = new Set(reviews.filter(item => login(item) === reviewer && item.commit_id !== sha)
      .map(item => /#issuecomment-(\d+)\b/.exec(item.body ?? '')?.[1]));
    const summary = comments.filter(comment => {
      const posted = Date.parse(comment.created_at);
      return login(comment) === reviewer && !stale.has(String(comment.id)) && start <= posted && posted <= end && /\d+\s+blocking/i.test(comment.body);
    }).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at) || b.id - a.id)[0];
    return summary ? withinLimits(summary.body, limits) : !requireCounts;
  }
  const time = item => Date.parse(item.submitted_at ?? item.created_at) || 0;
  const latest = Math.max(...results.map(time));
  return results.filter(item => time(item) === latest).every(item => {
    if (!['COMMENTED', 'APPROVED'].includes(item.state)) return false;
    const link = /#issuecomment-(\d+)\b/.exec(item.body ?? '');
    if (!link) return withinLimits(item.body, limits);
    const summary = comments.find(comment => String(comment.id) === link[1] && login(comment) === reviewer);
    return Boolean(summary && withinLimits(summary.body, limits));
  });
}

function queueNeeds(gh, repo, pull, detail, reviews, config, comments, runs) {
  const [owner, name] = repo.split('/');
  const sha = pull.head.sha;
  const needs = [];
  const required = [];
  const variables = { owner, name, number: pull.number };
  let pr;
  let head;
  for (;;) {
    const response = gh.graphql(readinessQuery, variables);
    pr = response?.data?.repository?.pullRequest;
    if (response?.errors?.length || !pr) throw new Error('Readiness unavailable');
    head = pr.commits.nodes[0]?.commit;
    if (pr.isDraft || pr.state !== 'OPEN' || pr.headRefOid !== sha || head?.oid !== sha || detail?.head?.sha !== sha) return ['current open head'];
    const contexts = head.statusCheckRollup?.contexts;
    if (!contexts) break;
    required.push(...contexts.nodes.filter(check => check.isRequired));
    if (!contexts.pageInfo.hasNextPage) break;
    const cursor = contexts.pageInfo.endCursor;
    if (!cursor || cursor === variables.after) throw new Error('Missing readiness cursor');
    variables.after = cursor;
  }
  if (detail.mergeable_state === 'dirty' || detail.mergeable === false) needs.push('no conflicts');
  else if (detail.mergeable !== true) needs.push('mergeability pending');
  if (!required.length || !required.every(check => check.state === 'SUCCESS' ||
      (check.status === 'COMPLETED' && ['SUCCESS','SKIPPED','NEUTRAL'].includes(check.conclusion)))) needs.push('green checks');
  const reviewer = config.readyReviewer;
  const human = pr.latestOpinionatedReviews.nodes.some(review => review.state === 'APPROVED' && review.author?.__typename === 'User' &&
    review.author.login !== login(pull) && review.author.login !== reviewer);
  if (pr.reviewDecision !== 'APPROVED' || !human) {
    const teams = pr.reviewRequests.nodes.map(request => request.requestedReviewer?.slug).filter(Boolean);
    needs.push(...(teams.length ? teams.map(team => team + ' approval') : ['human approval']));
  }
  else if (detail.mergeable_state === 'blocked') needs.push('merge requirements');
  const limits = { ...defaults.readyReviewerMax, ...config.readyReviewerMax };
  if (reviewer && !cleanReview(reviews, comments, runs, config, sha, limits)) {
    const summary = Object.entries(limits).map(([key, value]) => value + ' ' + key).join(', ');
    needs.push(`${reviewer} review with ${summary}`);
  }
  return needs;
}

export async function check({ config, gh, me, state, now = () => new Date().toISOString(), handled = {}, notifyReview, reporter, diffCache = new Map() }) {
  const feedback = [];
  const toReview = [];
  const attention = [];
  const updates = [];
  const readinessDigest = [];
  const firstRun = !state.started;
  const nextState = {
    lastMessage: state.lastMessage ?? null,
    started: state.started ?? now(),
    feedbackSeen: { ...state.feedbackSeen },
    announcedHeads: { ...state.announcedHeads },
    announcedAt: { ...state.announcedAt },
    ...(config.reviewRules?.length ? { reviewActions: { ...state.reviewActions }, reviewInputs: {} } : {}),
    attentionSeen: { ...state.attentionSeen },
    eventsSeen: { ...state.eventsSeen },
    ownOpen: { ...state.ownOpen },
    checksSeen: { ...state.checksSeen },
    ...(config.flagCancelledRuns ? { cancellations: { ...state.cancellations }, ciClaims: { ...state.ciClaims } } : {}),
    ...(config.watchReviewCI ? { reviewCI: { ...state.reviewCI }, waitingCI: {}, ciClaims: { ...state.ciClaims } } : {}),
    ...(config.holdReviewRequests ? { reviewHolds: {} } : {}),
    ...(config.watchReady ? { readiness: { ...state.readiness } } : {}),
    threadsSeen: { ...state.threadsSeen },
    editsSeen: { ...state.editsSeen },
  };
  const closed = [];
  const openNow = new Set();
  const remindAfterMs = (config.remindMinutes ?? 30) * 60 * 1000;
  const announcedRecently = key =>
    Date.parse(now()) - Date.parse(nextState.announcedAt[key] ?? 0) < remindAfterMs;
  const hasCiRules = config.reviewRules?.some(rule => rule.when.ci);
  const lookbackStart = hoursBefore(nextState.started, config.firstRunLookbackHours ?? 24);
  for (const repo of config.repos) {
    const pulls = gh(`repos/${repo}/pulls?state=open&per_page=100`);
    for (const pull of pulls) {
      const key = `${repo}#${pull.number}`;
      const headRuns = checkRunsFor(gh, repo, pull.head?.sha);
      const checkCancellations = async () => {
        try {
          const notices = cancelledChecks(headRuns(), repo, pull.head.sha);
          const signature = JSON.stringify([pull.head.sha, ...notices]);
          if (notices.length && signature !== nextState.cancellations[key]) attention.push({ repo, pull, reasons: notices });
          nextState.cancellations[key] = signature;
        } catch (error) {
          await reporter?.reportOnce(`cancelled:${key}@${pull.head.sha}`, error, { service: 'github' });
        }
      };
      if (config.watchOwnPullRequests && login(pull) === me) {
        if (config.flagCancelledRuns && !pull.draft) await checkCancellations();
        openNow.add(key);
        nextState.ownOpen[key] = { repo, number: pull.number, title: pull.title, ref: pull.head?.ref ?? null };
        const since = nextState.feedbackSeen[key] ?? lookbackStart;
        const reviews = gh(`repos/${repo}/pulls/${pull.number}/reviews?per_page=100`);
        const comments = gh(`repos/${repo}/issues/${pull.number}/comments?per_page=100`);
        const items = [
          ...reviews,
          ...gh(`repos/${repo}/pulls/${pull.number}/comments?per_page=100`),
          ...comments,
        ];
        const fresh = feedbackSince(items, { me, since, ignore: config.ignoreCommenters });
        if (fresh.length > 0) {
          nextState.feedbackSeen[key] = timeOf(fresh.at(-1));
          feedback.push({ repo, pull, items: fresh });
        }
        const events = timelineReasons(
          gh(`repos/${repo}/issues/${pull.number}/timeline?per_page=100`),
          nextState.eventsSeen[key] ?? lookbackStart,
        );
        if (events.length > 0) {
          for (const entry of events) {
            if (!entry.removal) continue;
            try {
              const details = removalDetails(gh, repo, pull, entry.removal);
              if (details) entry.reason += `: ${details}`;
            } catch (error) {
              await reporter?.reportOnce(`merge-queue:${key}:${entry.at}`, error, { service: 'github' });
            }
          }
          nextState.eventsSeen[key] = events.at(-1).at;
          attention.push({ repo, pull, reasons: events.map(entry => entry.reason) });
        }
        if (!pull.draft) {
          const detail = gh(`repos/${repo}/pulls/${pull.number}`)[0];
          const runs = headRuns();
          if (config.watchReady && !state.readiness?.[key]?.announced.includes(pull.head.sha)) {
            let needs;
            try {
              needs = queueNeeds(gh, repo, pull, detail, reviews, config, comments, runs);
            } catch (error) {
              await reporter?.reportOnce(`ready:${key}@${pull.head.sha}`, error, { service: 'github' });
              needs = ['readiness data'];
            }
            const result = readiness(state.readiness?.[key], pull.head.sha, needs, key);
            nextState.readiness[key] = result.state;
            if (result.digest) readinessDigest.push(result.digest);
            if (result.ready) updates.push({repo,pull,kind:'green',text:`ready to queue: #${pull.number} ${pull.title}. Notification only. Do not queue or merge.`});
          }
          const reasons = attentionFor(detail, runs);
          const signature = `${pull.head.sha} ${reasons.join('; ')}`;
          if (reasons.length > 0 && nextState.attentionSeen[key] !== signature) {
            attention.push({ repo, pull, reasons });
          }
          nextState.attentionSeen[key] = reasons.length > 0 ? signature : undefined;
          const green = checksTurnedGreen(runs, pull.head.sha, nextState.checksSeen[key]);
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
        if (config.watchReviewThreads && gh.graphql) {
          const [owner, name] = repo.split('/');
          const data = gh.graphql(reviewThreadsQuery, { owner, name, number: pull.number });
          const threads = data?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? [];
          const moved = reviewThreadChanges(threads, nextState.threadsSeen[key] ?? {});
          nextState.threadsSeen[key] = moved.next;
          for (const text of moved.changes) {
            updates.push({ repo, pull, kind: 'thread', text });
          }
        }
        continue;
      }
      const skipQueue = !config.watchReviewQueue || handled[key] === pull.head?.sha;
      const checkCI = config.watchReviewCI && reviewCandidate(login(pull), me, pull.draft, config.ignoreAuthors.includes(login(pull))) && !nextState.reviewCI[key]?.includes(pull.head.sha);
      const checkRuns = config.flagCancelledRuns && reviewCandidate(login(pull), me, pull.draft, config.ignoreAuthors.includes(login(pull)));
      if (!checkCI && !checkRuns && skipQueue) continue;
      const reviews = gh(`repos/${repo}/pulls/${pull.number}/reviews?per_page=100`);
      const lastReviewed = lastReview(gh, repo, pull, me, reviews);
      let blocker;
      let canHold = false;
      if (config.holdReviewRequests && reviewCandidate(login(pull), me, pull.draft, config.ignoreAuthors.includes(login(pull)))) {
        const current = reviews.filter(review => review.commit_id === pull.head.sha);
        const latest = new Map(current.filter(review => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)).map(review => [login(review), review]));
        const mine = latest.get(me);
        canHold = !mine || mine.state === 'DISMISSED';
        if (canHold) blocker = [...latest.values()].find(review => review.state === 'CHANGES_REQUESTED' && humanReviewer(review.user, me, config.ignoreReviewers));
      }
      let eyes;
      const reactions = () => eyes ??= githubEyes(gh(`repos/${repo}/issues/${pull.number}/reactions?content=eyes&per_page=100`));
      if (checkCI) {
        try {
          const reviewing = reviews.some(review => login(review) === me && review.commit_id === pull.head.sha && ['PENDING', 'COMMENTED'].includes(review.state));
          const release = recentRelease({service:'github',repo,number:pull.number},me,pull.head.sha,now());
          const approvedSince = time => reviews.some(review => login(review) === me && review.state === 'APPROVED' && Date.parse(review.submitted_at) >= time);
          const at = release?.at;
          const released = at && !approvedSince(release.started ?? Date.parse(at));
          if (!reviewing && !released) {
            nextState.ciClaims[key] = await cachedClaim(nextState.ciClaims[key], pull.head.sha, now(), () =>
              activeClaim(reactions(), me, now(), config.reviewClaimHours), at, { cacheMiss: false });
          }
          if (reviewing || released || followingClaim(nextState.ciClaims[key], pull.head.sha, now(), approvedSince)) {
            const text = reviewedChecks(gh, repo, pull, headRuns());
            if (text) {
              if (!blocker && state.waitingCI?.[key] === pull.head.sha) updates.push({ repo, pull, kind: 'review', text });
              nextState.reviewCI[key] = [...(nextState.reviewCI[key] ?? []), pull.head.sha];
            } else if (text === null) {
              nextState.waitingCI[key] = pull.head.sha;
            }
          }
        } catch (error) {
          if (state.waitingCI?.[key] === pull.head.sha) nextState.waitingCI[key] = pull.head.sha;
          await reporter?.reportOnce(`review-ci:${key}@${pull.head.sha}`, error, { service: 'github' });
        }
      }
      if (checkRuns) {
        const reviewed = reviews.some(review => review.commit_id === pull.head.sha && login(review) === me);
        if (!reviewed && !checkCI) {
          nextState.ciClaims[key] = await cachedClaim(nextState.ciClaims[key], pull.head.sha, now(), () =>
            activeClaim(reactions(), me, now(), config.reviewClaimHours));
        }
        if (reviewed || nextState.ciClaims[key]?.active) await checkCancellations();
      }
      if (skipQueue) continue;
      if (blocker) {
        nextState.reviewHolds[key] = { sha: pull.head.sha, reviewer: login(blocker) };
        continue;
      }
      const released = canHold && state.reviewHolds?.[key]?.sha === pull.head.sha;
      if (released) delete nextState.announcedHeads[key];
      const reason = released ? 'change request cleared' : needsReview(pull, { me, ignore: config.ignoreAuthors, myLastReviewedHead: lastReviewed });
      if (!reason) {
        continue;
      }
      let diff;
      if (nextState.reviewInputs) {
        const inputs = [config.reviewRules, me, pull.head.sha, pull.base?.sha, pull.user.login, pull.user.type,
          pull.labels?.map(label => label.name), pull.requested_reviewers?.map(user => user.login),
          pull.requested_teams?.map(team => team.slug), lastReviewed];
        const fingerprint = createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
        nextState.reviewInputs[key] = fingerprint;
        if (!released && state.reviewInputs?.[key] === fingerprint) {
          const ignored = state.reviewActions?.[key] === 'ignore';
          if (ignored && !hasCiRules) continue;
          if (!ignored && state.announcedHeads?.[key] === pull.head.sha && announcedRecently(key)) continue;
        }
        diff = diffCache.get(key);
        if (!diff || diff.head !== pull.head.sha || diff.base !== pull.base?.sha) {
          diff = { head: pull.head.sha, base: pull.base?.sha };
          diffCache.set(key, diff);
        }
      }
      const { decision, changes, error } = reviewFor({ config, gh, repo, pull, me, previous: lastReviewed, diff });
      if (error) {
        await reportPolicyError(reporter, key, pull.head.sha, error);
        delete nextState.reviewInputs[key];
      }
      const sameAction = !nextState.reviewActions || nextState.reviewActions[key] === decision.action;
      if (nextState.reviewActions) {
        nextState.reviewActions[key] = decision.action;
      }
      if (decision.action === 'ignore') continue;
      const reminder = nextState.announcedHeads[key] === pull.head.sha && sameAction;
      const announce = !reminder || !announcedRecently(key);
      const recent = !firstRun || isRecent(pull, now(), config.firstRunLookbackHours ?? 24);
      const requested = notifyReview && decision.direct && decision.action !== 'queue';
      let claimedBy;
      const claims = () => {
        claimedBy ??= othersClaims(reactions(), { me, author: login(pull), now: now(), hours: config.reviewClaimHours });
        return claimedBy;
      };
      if (requested && recent) {
        await notifyReview({ repo, pull, now: now(), claims });
      }
      if (announce) {
        let described = reason;
        if (lastReviewed && !released && !reminder) {
          try {
            described = changes().reason;
          } catch (error) {
            await reporter?.reportOnce(`compare:${key}@${pull.head.sha}`, error, { service: 'github' });
          }
        }
        if (reminder && !isRecent(pull, now(), (config.remindWithinDays ?? 7) * 24)) {
          continue;
        }
        nextState.announcedHeads[key] = pull.head.sha;
        nextState.announcedAt[key] = now();
        if (recent) {
          const reviewers = claims();
          toReview.push({
            repo,
            pull,
            ...(config.reviewRules?.length ? { decision } : {}),
            reason: reminder ? `${reason}, still not reviewed` : described,
            ...(reviewers.length > 0 ? { claimedBy: reviewers } : {}),
          });
        }
      }
    }
  }
  for (const [key, own] of Object.entries(state.ownOpen ?? {})) {
    if (openNow.has(key) || !config.repos.includes(own.repo)) {
      continue;
    }
    delete nextState.ownOpen[key];
    if (nextState.readiness) delete nextState.readiness[key];
    const detail = gh(`repos/${own.repo}/pulls/${own.number}`)[0];
    if (detail?.state === 'closed') {
      closed.push({
        repo: own.repo,
        pull: { number: own.number, title: own.title, head: { ref: own.ref ?? null } },
        merged: Boolean(detail.merged_at),
      });
    }
  }
  const holds = Object.entries(nextState.reviewHolds ?? {}).filter(([key, hold]) =>
    hold.sha !== state.reviewHolds?.[key]?.sha || hold.reviewer !== state.reviewHolds?.[key]?.reviewer
  ).map(([key, hold]) => heldReview(key, hold.reviewer));
  return { feedback, toReview, attention, closed, updates, state: nextState, ...(readinessDigest.length ? { readinessDigest } : {}), ...(holds.length ? { holds } : {}) };
}

export const isRecent = (pull, nowIso, hours) =>
  Date.parse(nowIso) - Date.parse(pull.updated_at ?? pull.created_at ?? 0) <= hours * 60 * 60 * 1000;

const pullUrl = (repo, pull) => `https://github.com/${repo}/pull/${pull.number}/changes`;

function reviewTabSchedule(hours) {
  if (hours == null) {
    return () => false;
  }
  const { start, end, timeZone } = hours;
  const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
  if (!clock.test(start) || !clock.test(end)) {
    return () => true;
  }
  try {
    const formatter = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
    return now => {
      const time = formatter.format(new Date(now));
      return start < end ? time >= start && time < end : time >= start || time < end;
    };
  } catch {
    return () => true;
  }
}

export function reviewTabNotifier({ config, store, profile, env = process.env, platform = process.platform, run = execFileSync, reporter }) {
  const ci = env.CI || env.GITHUB_ACTIONS || env.BUILDKITE || env.JENKINS_URL || env.TF_BUILD;
  if (config.openReviewTabs !== true || ci || (modeFor(profile, 'review') ?? 'wake') !== 'wake') {
    return;
  }
  const tabs = stateFiles({ dir: store.dir });
  const quietAt = reviewTabSchedule(config.openReviewTabsQuietHours);
  return async ({ repo, pull, now, claims }) => {
    const key = pullKey(repo, pull.number);
    if (profile?.reviewAuthors && !profile.reviewAuthors.includes(login(pull))) {
      return;
    }
    const id = createHash('sha256').update(`${key.toLowerCase()}:${pull.head.sha}`).digest('hex');
    if (!tabs.claimOnce('github-review-tab', id, now) || quietAt(now)) {
      return;
    }
    if (activeBound(store.bound(), now)[key] || store.claims()[key] || claims().length) {
      return;
    }
    const url = pullUrl(repo, pull);
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
    const args = platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url];
    try {
      run(command, args, { stdio: 'ignore', timeout: 5000 });
    } catch (error) {
      await reporter.reportOnce(`review-tab:${id}`, error, { service: 'github' });
    }
  };
}

export function wakeMessage({ feedback = [], toReview = [], attention = [], closed = [], notices = [], updates = [] }) {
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
    lines.push(attention.some(entry => entry.reasons.some(reason => reason.startsWith('cancelled'))) ? 'GitHub: pull requests needing attention. Retry commands are for the user only. Never rerun automatically.' : 'GitHub: your pull requests that need attention:');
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

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

export const currentBranch = (cwd, run = execFileSync) => {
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

export function classify(share, { scope, profile }) {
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
    ? `Not worth a wake? Run node ~/.claude/hooks/github-watcher.mjs mute ${kinds[0]}${kinds.length > 1 ? ` (or ${kinds.slice(1).join(', ')})` : ''}.`
    : null;
}

const routedKeys = share =>
  [
    ...new Set(
      ['feedback', 'attention', 'closed', 'updates'].flatMap(field => (share[field] ?? []).map(({ repo, pull }) => pullKey(repo, pull.number))),
    ),
  ];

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
      summary: `${count} ${count === 1 ? 'event' : 'events'} held while bound until ${bound[key]}`,
    })),
    now,
  );
  const shares = routeResult(kept, { claims, sessions, starter: session, now, scope });
  store.saveClaims(
    expireClaims(claims, { closedKeys: result.closed.map(({ repo, pull }) => pullKey(repo, pull.number)), sessions, now }),
  );
  let own = emptyShare();
  const sent = [];
  for (const [target, share] of shares) {
    const { now: wakeNow, batched, off } = classify(share, { scope, profile });
    recordOff(store.dir, off, now);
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
    own,
    store.takePending(session) ?? emptyShare(),
    store.takeUnread({ except: session, now, sessions, waitMs }),
    store.takeDueBatch(session, { now, waitMs }),
  );
}

export async function waitForOwn({ store, session, giveUpAt, pause = pauseFor, everyMs = 15000, clock = Date.now }) {
  while (clock() < giveUpAt) {
    const share = store.takePending(session);
    if (share) {
      return share;
    }
    await pause(everyMs);
  }
  return null;
}

export function verifyClaim(gh, me, repo, number) {
  const pull = gh(`repos/${repo}/pulls/${number}`)[0];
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

if (runsAsScript && process.argv[2] === 'post') {
  const input = readHookInput();
  if (/^(Bash|shell|local_shell|exec_command)$/i.test(input.tool_name ?? '')) {
    recordToolUse(input, {
      store: routingStore(stateDir()),
      now: () => new Date().toISOString(),
      branchOf: currentBranch,
      repoOf: repoOfFolder(readConfig()?.folders ?? {}),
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
    const store = routingStore(stateDir());
    const key = pullKey(repo, Number(number));
    const result = applyClaim(store.claims(), { key, session: sessionArg, branch: null, at: new Date().toISOString() });
    store.saveClaims(result.claims);
    if (result.displaced) {
      store.addPending(result.displaced, { ...emptyShare(), notices: [movedNotice(key, sessionArg)] });
    }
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

if (runsAsScript && process.argv[2] === 'mute') {
  try {
    process.stdout.write(`${muteKind(process.argv[3] ?? '')}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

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
  const reporter = errorReporter({ hook: 'github-watcher' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const profile = readProfile();
  const found = await watcherConfig(configPath(), profile, reporter);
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
  store.saveSessions(touchSession(store.sessions(), session, { at: new Date().toISOString(), repo: slug, branch: currentBranch(cwd) }));
  const waiting = mergeShares(store.takeBatch(session) ?? emptyShare(), store.takePending(session) ?? emptyShare());
  if (waiting.toReview.some(entry => entry.decision)) {
    await refreshReviews(waiting, { config: found, profile, reporter });
  }
  if (!isEmptyShare(waiting)) {
    wakeSession(wakeMessage(waiting));
  }
  stateName = `github-watcher-${repoKey(slug)}`;
  const lock = path.join(stateDir(), `${stateName}.lock`);
  fs.mkdirSync(stateDir(), { recursive: true });
  if (!claimLock(lock)) {
    const own = path.join(stateDir(), `github-session-${repoKey(session)}.lock`);
    if (!claimLock(own)) {
      process.exit(0);
    }
    try {
      const share = await waitForOwn({ store, session, giveUpAt: Date.now() + giveUpAfterMs });
      if (share) {
        releaseLock(own);
        wakeSession(wakeMessage(share));
      }
    } finally {
      releaseLock(own);
    }
    process.exit(0);
  }
  try {
    const gh = makeGh(config);
    const me = gh('user')[0]?.login;
    const diffCache = new Map();
    const notifyReview = reviewTabNotifier({ config, store, profile, reporter });
    const giveUpAt = Date.now() + giveUpAfterMs;
    while (me && Date.now() < giveUpAt) {
      const result = await check({ config, gh, me, state: readState(), handled: readHandled(), notifyReview, reporter, diffCache }).catch(error =>
        reporter.reportOnce(`check:${error.message}`, error, { service: 'github' }).then(() => null),
      );
      if (result) {
        const own = deliver({ result, store, session, scope: config.scope, now: new Date().toISOString(), profile });
        if (own.toReview.some(entry => entry.decision && entry.queuedAt)) {
          await refreshReviews(own, { config: found, profile, gh, me, reporter });
        }
        const wake = wakeMessage(own);
        const hint = profile && wake ? muteLine(own) : null;
        const message = wake && hint ? `${wake}\n${hint}` : wake;
        const repeated = message !== null && message === result.state.lastMessage;
        writeState({ ...result.state, lastMessage: message ?? result.state.lastMessage });
        if (message && !repeated) {
          releaseLock(lock);
          wakeSession(message);
        }
      }
      await pauseFor(config.pollSeconds * 1000);
    }
  } finally {
    releaseLock(lock);
  }
}
