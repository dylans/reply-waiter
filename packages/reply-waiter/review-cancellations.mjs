import { activeClaim, cachedClaim } from './review-poll.mjs';

export const id = 'cancellations';
export const setting = 'flagCancelledRuns';
export const requires = ['reviewEvidence', 'checks', 'reactions', 'cancellationJobs'];

function cancellationNotices(jobs, host, repo) {
  const active = new Set(jobs.filter(job => ['success', 'running', 'in_progress', 'queued', 'pending', 'waiting', 'requested'].includes(job.result)).map(job => job.name));
  return jobs.filter(job => ['cancelled', 'canceled'].includes(job.result)).map(({ name, id }) => {
    const duplicate = active.has(name);
    const message = duplicate ? `cancelled duplicate: ${name}` : `cancelled: ${name}`;
    if (!duplicate || !/^\d+$/.test(id)) return message;
    return host === 'github' ? `${message}, run ${id}, rerun with: gh run rerun ${id} -R ${repo}` : `${message}, job ${id}, retry with: glab ci retry ${id} -R ${repo}`;
  });
}

export async function poll({ evidence, me, now, claimHours, previous = {}, claimChecked }) {
  const { sha, target, own, reviewer, reactions, cancellationJobs } = evidence;
  const state = {};
  if (!own && !reviewer) {
    state.ciClaim = claimChecked ? previous.ciClaim : await cachedClaim(previous.ciClaim, sha, now, async () =>
      activeClaim(await reactions(), me, now, claimHours));
    if (!state.ciClaim?.active) return { state };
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
