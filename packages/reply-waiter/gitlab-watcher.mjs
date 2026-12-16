#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitlabDefaults as defaults, gitlabProjectDefaults } from './watcher-defaults.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { modeFor, muteKind, readProfile, recordOff } from './presets.mjs';
import { cancellationNotices, recentRelease, finishedChecks, gitlabEyes } from './review-claims.mjs';
import { gitlabReview, mergeNeeds } from './gitlab-review.mjs';
import { readiness, humanReviewer, heldReview, headline, commitSummary, reviewRules } from './review-policy.mjs';
import { trackedRequests, cachedClaim, activeClaim, followingClaim, allPages } from './review-poll.mjs';
import { gitlabFetch } from './gitlab-fetch.mjs';
import { glabToken, keychainSecret } from './reply-waiter.mjs';
import { sessionFor } from './sentry-watcher.mjs';
import {
  claimLock,
  exitWhenCodeChanges,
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

export const eventKinds = Object.keys(defaults.events);
const giveUpAfterMs = 24 * 60 * 60 * 1000;
const overlapMs = 2 * 60 * 1000;
const keptNotes = 300;
const keptIssues = 500;
const reviewNote = /^(approved this merge request|unapproved this merge request|requested changes)/i;
const readyNote = /^marked this merge request as \*\*ready\*\*/i;
const reviewRequest = /^requested review from (.+)$/i;

const stateDir = () => process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter');

const configPath = () =>
  process.env.REPLY_WAITER_GITLAB_CONFIG ?? path.join(os.homedir(), '.config', 'reply-waiter', 'gitlab.json');

const expandHome = (folder, home = os.homedir()) => (folder?.startsWith('~/') ? path.join(home, folder.slice(2)) : folder);

const hostOf = value => String(value ?? gitlabProjectDefaults.host).replace(/^https?:\/\//, '').replace(/\/+$/, '');

export function readConfig(file = configPath(), home = os.homedir()) {
  const config = readJsonFile(file, null);
  const projects = (config?.projects ?? defaults.projects)
    .filter(project => project?.project && project?.folder)
    .map(project => ({
      host: hostOf(project.host),
      project: String(project.project),
      folder: path.resolve(expandHome(project.folder, home)),
      repo: null,
      mineOnly: (project.mineOnly ?? gitlabProjectDefaults.mineOnly) === true,
    }));
  if (projects.length === 0) {
    return null;
  }
  const chosen = config.events ?? defaults.events;
  return {
    watchReviewCI: (config.watchReviewCI ?? defaults.watchReviewCI) === true,
    flagCancelledRuns: (config.flagCancelledRuns ?? defaults.flagCancelledRuns) === true,
    ignoreReviewers: config.ignoreReviewers ?? structuredClone(defaults.ignoreReviewers),
    holdReviewRequests: (config.holdReviewRequests ?? defaults.holdReviewRequests) === true,
    showCommitSubjects: (config.showCommitSubjects ?? defaults.showCommitSubjects) === true,
    watchReady: (config.watchReady ?? defaults.watchReady) === true,
    projects,
    reviewRules: config.reviewRules,
    ignoreAuthors: (config.ignoreAuthors ?? defaults.ignoreAuthors).map(name => String(name).toLowerCase()),
    events: Object.fromEntries(eventKinds.map(kind => [kind, (chosen[kind] ?? defaults.events[kind]) !== false])),
    pollSeconds: config.pollSeconds ?? defaults.pollSeconds,
  };
}

export const projectKey = project => `${project.host}/${project.project}`;

export const hostToken = (host, env = process.env, readKeychain = keychainSecret, readGlab = glabToken) =>
  env.REPLY_WAITER_GITLAB_TOKEN || env.GITLAB_TOKEN || readKeychain('reply-waiter-gitlab') || readGlab(host) || undefined;

const apiBase = project => `https://${project.host}/api/v4/projects/${encodeURIComponent(project.project)}`;

export const gitlabReader = (token, fetchImpl = fetch) => async url => {
  const response = await gitlabFetch(url, token, fetchImpl);
  if (!response.ok) {
    throw Object.assign(new Error(`GitLab answered ${response.status}`), { status: response.status });
  }
  return response.json();
};

const usernamesOf = people => (people ?? []).map(person => person?.username).filter(Boolean);

export const isMine = (request, me) =>
  request.author?.username === me || usernamesOf(request.assignees).includes(me) || usernamesOf(request.reviewers).includes(me);

const isDraft = request => request.draft === true || request.work_in_progress === true;

const requestRef = (project, request) => ({
  project: projectKey(project),
  ref: `!${request.iid}`,
  title: request.title ?? 'Untitled merge request',
  url: request.web_url ?? null,
});

const issueRef = (project, issue) => ({
  project: projectKey(project),
  ref: `#${issue.iid}`,
  title: issue.title ?? 'Untitled issue',
  url: issue.web_url ?? null,
});

const after = (stamp, since) => Date.parse(stamp ?? 0) > Date.parse(since);

async function latestComment(get, url, first, me, before) {
  let notes = first;
  for (let page = 2; ; page++) {
    const comment = notes.find(note => !note.system && note.author?.username === me);
    if (comment) return { id: comment.id, created_at: comment.created_at };
    if (notes.length < 100 || (before?.searchedNotes && notes.some(note => before.notes.includes(note.id)))) return before?.comment;
    const next = await get(url + '&page=' + page);
    if (next[0]?.id === notes[0].id) throw new Error('GitLab notes page did not advance');
    notes = next;
  }
}

async function gitlabSummary(get, base, request, comment) {
  const url = `${base}/merge_requests/${request.iid}/versions`;
  const versions = await get(`${url}?per_page=100`);
  const latest = versions.find(item => item.head_commit_sha === request.sha);
  const previous = versions.filter(item => Date.parse(item.created_at) <= Date.parse(comment.created_at))
    .sort((a,b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0]?.head_commit_sha;
  if (!latest || !previous || previous === request.sha) return null;
  const version = await get(`${url}/${latest.id}`);
  if (version.head_commit_sha !== request.sha) return null;
  const comparison = await get(`${base}/repository/compare?from=${previous}&to=${request.sha}&straight=true`);
  return commitSummary({
    previous, head: request.sha, base: request.target_branch, own: new Set(version.commits.map(item => item.id)),
    commits: [...version.commits].sort((a,b) => Date.parse(a.committed_date) - Date.parse(b.committed_date)).map(item => ({ id: item.id, parents: item.parent_ids, subject: item.title })),
    incomplete: comparison.compare_timeout || version.state === 'overflow',
    fileCount: comparison.compare_timeout ? 'unknown' : comparison.diffs.length,
  }).reason;
}

async function cancelledJobs(get, base, request, project) {
  const pipelines = (await allPages(get, `${base}/merge_requests/${request.iid}/pipelines`)).filter(item => item.sha === request.sha);
  const latest = Math.max(...pipelines.map(item => item.id));
  const jobs = [];
  for (const pipeline of pipelines) {
    if (pipeline.status === 'canceled' && pipeline.id < latest) continue;
    const rows = await allPages(get, `${base}/pipelines/${pipeline.id}/jobs`);
    jobs.push(...rows.map(job => ({ name: job.name, id: job.id, result: job.status })));
  }
  return { notices: cancellationNotices(jobs, 'gitlab', project.project),
    pending: pipelines.some(item => !['success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled'].includes(item.status)) };
}

async function reviewedPipelines(get, base, request) {
  const url = `${base}/merge_requests/${request.iid}`;
  const { sha } = request;
  const recent = new Map();
  for (const item of await allPages(get, `${url}/pipelines`)) {
    const key = JSON.stringify([item.ref, item.source]);
    if (item.sha === sha && (!recent.has(key) || item.id > recent.get(key).id)) recent.set(key,item);
  }
  const pipelines = [...recent.values()];
  const detail = await get(url);
  if (detail.sha !== sha) return;
  if (detail.head_pipeline && !pipelines.some(item => item.id === detail.head_pipeline.id)) pipelines.push(detail.head_pipeline);
  if (!pipelines.length || pipelines.some(item => !['success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled'].includes(item.status))) return null;
  const names = [];
  for (const pipeline of pipelines.filter(item => ['failed', 'canceled'].includes(item.status))) {
    const jobs = await allPages(get, `${base}/pipelines/${pipeline.id}/jobs`);
    const failed = jobs.filter(job => ['failed', 'canceled'].includes(job.status)).map(job => job.name);
    names.push(...(failed.length ? failed : [`pipeline ${pipeline.id}`]));
  }
  if ((await get(url)).sha === sha) return finishedChecks(`!${request.iid}`, sha, names);
}

async function blockingReviewer(get, url, me, comment, ignored) {
  const reviewers = await get(`${url}/reviewers`);
  if (reviewers.some(item => item.user.username === me && item.state === 'approved')) return false;
  const others = reviewers.filter(item => humanReviewer(item.user, me, ignored));
  const request = others.find(item => item.state === 'requested_changes');
  if (request) return request.user.username;
  if (!others.length) return null;
  const discussions = await get(`${url}/discussions?per_page=100`);
  for (const thread of discussions) {
    const first = thread.notes?.[0];
    if (first?.resolvable && !first.resolved && after(first.created_at, comment.created_at) && humanReviewer(first.author, me, ignored)
      && others.some(item => item.user.username === first.author.username)) return first.author.username;
  }
  return null;
}

export async function projectEvents({ project, get, me, state, events, now, ignoreAuthors = [], watchReady = false, watchReviewCI = false, flagCancelledRuns = false, holdReviewRequests = false, ignoreReviewers = [], showCommitSubjects = false, rules = [], onError = () => {} }) {
  const ignored = person => ignoreAuthors.includes(String(person?.username ?? '').toLowerCase());
  const base = apiBase(project);
  const since = state?.since ?? null;
  const updatedAfter = new Date(Date.parse(since ?? now) - overlapMs).toISOString();
  const requestQuery = new URLSearchParams({ state: 'opened', per_page: '100', order_by: 'updated_at', sort: 'desc' });
  if (since) {
    requestQuery.set('updated_after', updatedAfter);
  }
  const requests = (await get(`${base}/merge_requests?${requestQuery}`)) ?? [];
  const issueQuery = new URLSearchParams({ state: 'opened', per_page: '100', order_by: 'created_at', sort: 'desc' });
  if (since) {
    issueQuery.set('created_after', updatedAfter);
  }
  const issues = (await get(`${base}/issues?${issueQuery}`)) ?? [];

  const known = { ...state?.requests };
  if (watchReady || watchReviewCI || flagCancelledRuns || holdReviewRequests) await trackedRequests(requests, known, saved => (watchReady && saved.readiness?.summary) || (holdReviewRequests && saved.reviewHold) || (watchReviewCI && saved.waitingCI) || (flagCancelledRuns && saved.trackRuns), get, base, onError, project);
  const nextRequests = { ...known };
  const seenIssues = new Set(state?.issues ?? []);
  const found = [];
  const holds = [];
  const readinessDigest = [];
  const raise = (kind, ref, detail) => {
    if (events[kind]) {
      found.push({ kind, ...ref, detail });
    }
  };

  for (const request of requests) {
    const id = String(request.iid);
    const before = known[id];
    const mine = isMine(request, me);
    if (project.mineOnly && !mine) {
      continue;
    }
    const ref = requestRef(project, request);
    const authoredByMe = request.author?.username === me;
    const trackComment = showCommitSubjects && events.review && !authoredByMe && !isDraft(request) && !ignored(request.author) && request.sha;
    const notesUrl = `${base}/merge_requests/${id}/notes?sort=${(holdReviewRequests || trackComment) ? 'desc' : 'asc'}&order_by=created_at&per_page=100`;
    const page = (await get(notesUrl)) ?? [];
    const notes = (holdReviewRequests || trackComment) ? [...page].reverse() : page;
    const seenNotes = new Set(before?.notes ?? []);
    const pipelines = authoredByMe ? ((await get(`${base}/merge_requests/${request.iid}/pipelines?per_page=5`)) ?? []) : [];
    const latest = pipelines[0] ?? null;
    const record = {
      notes: [...seenNotes, ...notes.map(note => note.id)].slice(-keptNotes),
      failedPipeline: before?.failedPipeline ?? null,
    };
    let finishedReview;
    if (watchReviewCI && !authoredByMe && !isDraft(request) && !ignored(request.author) && events.review && request.sha) {
      record.reviewCI = before?.reviewCI ?? [];
      if (!record.reviewCI.includes(request.sha)) {
        try {
          const commented = usernamesOf(request.reviewers).includes(me) && notes.some(note => !note.system && note.author?.username === me);
          const release = recentRelease({service:'gitlab',host:'https://'+project.host,project:project.project,iid:request.iid},me,request.sha,now);
          const approvedSince = time => notes.some(note => note.author?.username === me && note.system && Date.parse(note.created_at) >= time && /^approved this merge request/i.test(note.body));
          const at = release?.at;
          const released = at && !approvedSince(release.started ?? Date.parse(at));
          record.ciClaim = before?.ciClaim;
          if (!commented && !released) {
            record.ciClaim = await cachedClaim(record.ciClaim, request.sha, now, async () =>
              activeClaim(gitlabEyes(await allPages(get, `${base}/merge_requests/${id}/award_emoji`)), me, now), at, { cacheMiss: false });
          }
          if (commented || released || followingClaim(record.ciClaim, request.sha, now, approvedSince)) {
            record.waitingCI = true;
            if (before?.pendingHead === request.sha) record.pendingHead = request.sha;
            const text = await reviewedPipelines(get, base, request);
            if (text === null) record.pendingHead = request.sha;
            if (text) {
              record.waitingCI = false;
              delete record.pendingHead;
              if (before?.pendingHead === request.sha) finishedReview = text;
              record.reviewCI = [...record.reviewCI, request.sha];
            }
          }
        } catch (error) {
          await onError(error, project, `review-ci:${id}@${request.sha}`);
        }
      }
    }
    if (flagCancelledRuns && request.sha && events.pipeline && !isDraft(request) && !ignored(request.author)) {
      record.cancellations = before?.cancellations;
      try {
        const reviewer = usernamesOf(request.reviewers).includes(me);
        if (!authoredByMe && !reviewer && !record.ciClaim) {
          record.ciClaim = await cachedClaim(before?.ciClaim, request.sha, now, async () =>
            activeClaim(gitlabEyes(await allPages(get, `${base}/merge_requests/${id}/award_emoji`)), me, now));
        }
        if (authoredByMe || reviewer || record.ciClaim?.active) {
          const {notices,pending} = await cancelledJobs(get, base, request, project);
          record.trackRuns = pending;
          record.cancellations = JSON.stringify([request.sha, ...notices]);
          if (state && notices.length && record.cancellations !== before?.cancellations) {
            raise('pipeline', ref, notices.join('; ') + '. Retry commands are for the user only. Never rerun automatically.');
          }
        }
      } catch (error) {
        await onError(error, project, `cancelled:${id}@${request.sha}`);
      }
    }
    if (holdReviewRequests && !authoredByMe && !ignored(request.author) && !isDraft(request) && request.sha) {
      record.comment = before?.comment;
      record.commentHead = before?.commentHead;
      const comment = notes.filter(note => !note.system && note.author?.username === me).at(-1);
      if (comment && comment.id !== record.comment?.id && (!record.comment || after(comment.created_at, record.comment.created_at))) {
        try {
          const versions = await get(`${base}/merge_requests/${id}/versions?per_page=100`);
          const version = versions.filter(item => Date.parse(item.created_at) <= Date.parse(comment.created_at))
            .sort((a,b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
          if (version) {
            record.comment = { id: comment.id, created_at: comment.created_at };
            record.commentHead = version.head_commit_sha;
          }
        } catch (error) {
          await onError(error, project, `comment-version:${id}`);
        }
      }
    }
    if (trackComment) {
      record.head = request.sha;
      record.comment ??= before?.comment;
      try {
        record.comment = await latestComment(get, notesUrl, page, me, before);
        record.searchedNotes = true;
      } catch (error) {
        record.head = before?.head;
        await onError(error, project, `review-comment:${id}`);
      }
    }
    if (watchReady && authoredByMe && !isDraft(request) && request.sha) {
      record.readiness = before?.readiness;
      if (!record.readiness?.announced.includes(request.sha)) {
        let needs;
        try {
          needs = await mergeNeeds(get, `${base}/merge_requests/${id}`, request.sha);
        } catch (error) {
          await onError(error, project, `ready:${id}@${request.sha}`);
          needs = ['readiness data'];
        }
        const result = readiness(record.readiness, request.sha, needs, ref.project + ref.ref);
        record.readiness = result.state;
        if (result.digest) readinessDigest.push(result.digest);
        if (result.ready) found.push({kind:'mergeReady', ...ref, detail:`ready to merge: !${id} ${request.title}. Notification only. Do not merge.`});
      }
    }
    if (state) {
      let held = false;
      let approved = false;
      const previous = before?.reviewHold;
      if (holdReviewRequests && !authoredByMe && !ignored(request.author) && !isDraft(request) && request.sha) {
        const moved = before?.commentHead && before.commentHead !== request.sha;
        if (record.commentHead === request.sha) {
          try {
            const reviewer = await blockingReviewer(get, `${base}/merge_requests/${id}`, me, record.comment, ignoreReviewers);
            approved = reviewer === false;
            if (reviewer) {
              record.reviewHold = reviewer;
              held = true;
              if (previous !== reviewer || moved) holds.push(heldReview(ref.project + ref.ref, reviewer));
            }
          } catch (error) {
            await onError(error, project, `review-hold:${id}`);
            record.reviewHold = previous;
            held = Boolean(previous);
          }
        }
      }
      if (!held && finishedReview) raise('review', ref, finishedReview);
      const candidates = [];
      const incoming = (kind, detail) => {
        if ((held && kind !== 'review') || !events[kind]) return;
        if (!rules.length || authoredByMe) raise(kind, ref, detail);
        else if (!ignored(request.author)) candidates.push({ kind, ...ref, detail });
      };
      if (previous && holdReviewRequests && !held && !approved && !ignored(request.author) && !isDraft(request) && !authoredByMe) {
        incoming('review', before.commentHead === request.sha ? 'change request cleared' : 'new head since your review');
      }
      if (!before && after(request.created_at, since) && !authoredByMe && !isDraft(request) && !ignored(request.author)) {
        incoming('opened', `opened by ${request.author?.username ?? 'someone'}`);
      }
      for (const note of notes) {
        if (seenNotes.has(note.id) || note.author?.username === me || ignored(note.author) || (!before && !after(note.created_at, since))) {
          continue;
        }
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
      if (showCommitSubjects && !held && record.comment && record.head && record.head !== before?.head) {
        try {
          const summary = await gitlabSummary(get, base, request, record.comment);
          if (summary) incoming('review', summary);
        } catch (error) {
          record.head = before?.head;
          await onError(error, project, `compare:${id}@${request.sha}`);
        }
      }
      if (candidates.length) {
        const asked = candidates.find(event => event.kind === 'review' && event.detail.endsWith('asked you to review'));
        let decision;
        try {
          decision = await gitlabReview({
            rules, project: project.project, request, get, draft: isDraft(request),
            direct: Boolean(asked) || usernamesOf(request.reviewers).includes(me),
            url: `${base}/merge_requests/${request.iid}`,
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

  for (const issue of issues) {
    const id = String(issue.iid);
    if (seenIssues.has(id)) {
      continue;
    }
    seenIssues.add(id);
    if (!state || !after(issue.created_at, since) || issue.author?.username === me || ignored(issue.author)) {
      continue;
    }
    if (project.mineOnly && !usernamesOf(issue.assignees).includes(me)) {
      continue;
    }
    raise('issue', issueRef(project, issue), `opened by ${issue.author?.username ?? 'someone'}`);
  }

  return {
    events: found, holds, readinessDigest,
    state: { since: now, requests: nextRequests, issues: [...seenIssues].slice(-keptIssues) },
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

export async function check({ config, state = {}, now = new Date().toISOString(), tokenFor = hostToken, fetchImpl = fetch, onError = () => {}, rules }) {
  const all = [];
  const holds = [];
  const readinessDigest = [];
  const nextState = { ...state };
  const logins = new Map();
  rules ??= await configuredRules(config, onError);
  for (const project of config.projects) {
    const token = tokenFor(project.host);
    if (!token) {
      continue;
    }
    const get = gitlabReader(token, fetchImpl);
    try {
      if (!logins.has(project.host)) {
        logins.set(project.host, (await get(`https://${project.host}/api/v4/user`))?.username ?? null);
      }
      const key = projectKey(project);
      const result = await projectEvents({ project, get, me: logins.get(project.host), state: state[key], events: config.events, now, watchReady: config.watchReady, watchReviewCI: config.watchReviewCI, flagCancelledRuns: config.flagCancelledRuns, holdReviewRequests: config.holdReviewRequests, ignoreReviewers: config.ignoreReviewers, showCommitSubjects: config.showCommitSubjects, rules, onError, ignoreAuthors: config.ignoreAuthors ?? [] });
      all.push(...result.events);
      holds.push(...result.holds);
      readinessDigest.push(...result.readinessDigest);
      nextState[key] = result.state;
    } catch (error) {
      onError(error, project);
    }
  }
  return { events: all, state: nextState, holds, readinessDigest };
}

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

const label = { mergeReady: 'merge readiness', opened: 'new merge request', ready: 'ready for review', issue: 'new issue', comment: 'comment', review: 'review', pipeline: 'pipeline failed' };

const describe = event => {
  const title = event.kind === 'pipeline' && event.detail.startsWith('cancelled') ? 'cancelled jobs' : label[event.kind];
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

export const muteHint = 'Not worth a wake? Run node ~/.claude/hooks/gitlab-watcher.mjs mute opened (or feedback, attention).';

export function wakeWithHint(events, profile) {
  const message = wakeMessage(events);
  return message && profile ? `${message}\n${muteHint}` : message;
}

export function gitlabStore(dir) {
  const sessionsFile = path.join(dir, 'gitlab-sessions.json');
  return {
    dir,
    box: mailbox({ files: stateFiles({ dir, pattern: 'gitlab-{kind}-{id}.json' }), fields: ['events'] }),
    sessions: () => readJsonFile(sessionsFile, {}),
    saveSessions: sessions => writeJsonFile(sessionsFile, sessions),
    state: () => readJsonFile(path.join(dir, 'gitlab-watcher.json'), {}),
    saveState: state => writeJsonFile(path.join(dir, 'gitlab-watcher.json'), state),
  };
}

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
  const { routed, unrouted } = routeEvents({ events: kept, projects: config.projects, sessions: store.sessions(), now });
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
  return [...own, ...(store.box.take('pending', session)?.events ?? []), ...store.box.takeDue('batch', session, { now, waitMs }).events];
}

export async function dryRun({ config, hours = 24, now = new Date().toISOString(), tokenFor = hostToken, fetchImpl = fetch, sessions = {} }) {
  const since = new Date(Date.parse(now) - hours * 60 * 60 * 1000).toISOString();
  const state = Object.fromEntries(config.projects.map(project => [projectKey(project), { since, requests: {}, issues: [] }]));
  const errors = [];
  const result = await check({ config, state, now, tokenFor, fetchImpl, onError: (error, project) => errors.push(`${projectKey(project)}: ${error.message}`) });
  const { routed, unrouted } = routeEvents({ events: result.events, projects: config.projects, sessions, now });
  return { events: result.events, routed: Object.fromEntries(routed), unrouted, errors };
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
  fs.mkdirSync(stateDir(), { recursive: true });
  store.saveSessions(touchSession(store.sessions(), session, { at: new Date().toISOString(), cwd: path.resolve(input.cwd ?? process.cwd()) }));
  const waiting = [...(store.box.take('pending', session)?.events ?? []), ...(store.box.take('batch', session)?.events ?? [])];
  if (waiting.length > 0) {
    wakeSession(wakeWithHint(waiting, profile));
  }
  const lock = path.join(stateDir(), 'gitlab-watcher.lock');
  if (!claimLock(lock)) {
    const own = path.join(stateDir(), `gitlab-session-${safeName(session)}.lock`);
    if (!claimLock(own)) {
      process.exit(0);
    }
    try {
      const giveUpAt = Date.now() + giveUpAfterMs;
      while (Date.now() < giveUpAt) {
        const share = store.box.take('pending', session);
        if (share) {
          releaseLock(own);
          wakeSession(wakeWithHint(share.events, profile));
        }
        await pauseFor(15 * 1000);
      }
    } finally {
      releaseLock(own);
    }
    process.exit(0);
  }
  try {
    const onError = (error, project, key) => reporter.reportOnce(`${projectKey(project)}:${key ?? error.message}`, error, { service: 'gitlab' });
    const rules = await configuredRules(config, onError);
    const giveUpAt = Date.now() + giveUpAfterMs;
    while (Date.now() < giveUpAt) {
      const now = new Date().toISOString();
      const result = await check({
        config,
        state: store.state(),
        now,
        rules,
        onError,
      }).catch(error => reporter.report(error, { service: 'gitlab-watcher' }).then(() => null));
      if (result) {
        recordOff(store.dir, result.holds, now);
        recordOff(store.dir, result.readinessDigest, now);
        store.saveState(result.state);
        const message = wakeWithHint(deliver({ events: result.events, config, store, session, profile, now }), profile);
        if (message) {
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
