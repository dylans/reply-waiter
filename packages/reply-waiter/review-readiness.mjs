import { approvalNotice, login, needsApproval } from './github-adapter.mjs';
import { requestNeeds } from './gitlab-review.mjs';
import { githubDefaults as defaults } from './watcher-defaults.mjs';

export const readiness = { setting: 'watchReady', requires: ['request', 'checks', 'reviews', 'comments'], poll };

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

function cleanReview({ reviews, comments, runs, sha }, config, limits) {
  const { readyReviewer: reviewer, readyReviewerCheck: checkName, readyReviewerGraceSeconds: grace = defaults.readyReviewerGraceSeconds } = config;
  const requireCounts = Object.keys(config.readyReviewerMax ?? {}).length > 0;
  const results = reviews.filter(item => item.commit_id === sha && login(item) === reviewer);
  if (!results.length) {
    if (!checkName) return false;
    const run = runs.filter(item => item.head_sha === sha && item.name === checkName).sort((a, b) => b.id - a.id)[0];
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

function queueNeeds(evidence, config) {
  const { host, pull, detail } = evidence;
  const approval = host.approvals(pull, detail);
  if (!approval) return ['current open head'];
  const { pr, required } = approval;
  if (pr.isInMergeQueue) return null;
  const needs = [];
  if (detail.mergeable_state === 'dirty' || detail.mergeable === false) needs.push('no conflicts');
  else if (detail.mergeable !== true) needs.push('mergeability pending');
  const waiting = approvalNotice(required);
  if (waiting) needs.push(waiting);
  if (!required.length || !required.every(check => needsApproval(check) || check.state === 'SUCCESS' ||
      (check.status === 'COMPLETED' && ['SUCCESS', 'SKIPPED', 'NEUTRAL'].includes(check.conclusion)))) needs.push('green checks');
  const reviewer = config.readyReviewer;
  const human = pr.latestOpinionatedReviews.nodes.some(review => review.state === 'APPROVED' && review.author?.__typename === 'User' &&
    review.author.login !== login(pull) && review.author.login !== reviewer);
  if (pr.reviewDecision !== 'APPROVED' || !human) {
    const teams = pr.reviewRequests.nodes.map(request => request.requestedReviewer?.slug).filter(Boolean);
    needs.push(...(teams.length ? teams.map(team => team + ' approval') : ['human approval']));
  } else if (detail.mergeable_state === 'blocked') needs.push('merge requirements');
  const limits = { ...defaults.readyReviewerMax, ...config.readyReviewerMax };
  if (reviewer && !cleanReview(evidence, config, limits)) {
    const summary = Object.entries(limits).map(([key, value]) => value + ' ' + key).join(', ');
    needs.push(`${reviewer} review with ${summary}`);
  }
  return needs;
}

async function poll({ evidence, key, now, previous, config }) {
  const { sha, mergeRequest, detail, events } = evidence;
  const prior = previous.readiness;
  const announced = prior?.announced ?? [];
  const queued = prior?.queuedUntil && Date.parse(now) < prior.queuedUntil &&
    prior.sha === sha && prior.sha === detail?.head?.sha &&
    prior.mergeableState === detail.mergeable_state && !events.some(entry => entry.removal);
  if (queued || announced.includes(sha)) return { state: { readiness: prior } };
  let needs;
  let error;
  try {
    needs = mergeRequest ? await requestNeeds(mergeRequest, sha) : queueNeeds(evidence, config);
  } catch (failure) {
    error = failure;
    needs = ['readiness data'];
  }
  const summary = needs?.length ? `needs: ${needs.join(', ')}` : null;
  const ready = needs?.length === 0;
  const readiness = { sha, summary, announced: ready ? [...announced, sha] : announced };
  if (needs === null) Object.assign(readiness, { queuedUntil: Date.parse(now) + 600_000, mergeableState: detail.mergeable_state });
  const digest = summary && (prior?.sha !== sha || prior.summary !== summary) && { kind: 'readiness', key, summary };
  return { state: { readiness }, ready, digest, error };
}
