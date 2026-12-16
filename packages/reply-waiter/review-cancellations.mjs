import { claimGate } from './review-poll.mjs';

export const cancellations = { setting: 'flagCancelledRuns', requires: ['reviewEvidence', 'checks', 'reactions', 'cancellationJobs'], poll };

export function retryGuidance(retryCommands) {
  return retryCommands === 'user' ? '. Retry commands are for the user only. Never rerun automatically.' : '';
}

function cancellationNotices(jobs, host, repo) {
  const active = new Set(jobs.filter(job => ['success', 'running', 'in_progress', 'queued', 'pending', 'waiting', 'requested'].includes(job.result)).map(job => job.name));
  return jobs.filter(job => ['cancelled', 'canceled'].includes(job.result)).map(({ name, id }) => {
    const duplicate = active.has(name);
    const message = duplicate ? `cancelled duplicate: ${name}` : `cancelled: ${name}`;
    if (!duplicate || !/^\d+$/.test(id)) return message;
    return host === 'github' ? `${message}, run ${id}, rerun with: gh run rerun ${id} -R ${repo}` : `${message}, job ${id}, retry with: glab ci retry ${id} -R ${repo}`;
  });
}

async function poll({ evidence, me, now, claimHours, previous = {}, claimChecked }) {
  const { sha, target, own, reviewer, cancellationJobs } = evidence;
  const state = {};
  if (!own && !reviewer) {
    if (!claimChecked) state.ciClaim = await claimGate(evidence, previous.ciClaim, { me, now, claimHours });
    if (!(state.ciClaim ?? previous.ciClaim)?.active) return { state };
  }
  try {
    const { jobs, pending } = await cancellationJobs();
    if (pending !== undefined) state.trackRuns = pending;
    const notices = cancellationNotices(jobs, target.service, target.repo ?? target.project);
    state.cancellations = JSON.stringify([sha, ...notices]);
    if (notices.length && state.cancellations !== previous.cancellations) return { state, notices };
    return { state };
  } catch (error) {
    return { state, error };
  }
}
