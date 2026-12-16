import { finishedChecks, recentRelease } from './review-claims.mjs';
import { claimGate, followingClaim } from './review-poll.mjs';

export const reviewCI = { setting: 'watchReviewCI', requires: ['reviewEvidence', 'checks', 'request', 'reactions'], poll };

async function poll({ evidence, me, now, claimHours, previous = {} }) {
  const { sha, ref, target, reviewing, approvedSince, checks, currentHead } = evidence;
  const gitlab = target.service === 'gitlab';
  const reviewCI = previous.reviewCI ?? [];
  const wasPending = (previous.pendingHead?.sha ?? previous.pendingHead) === sha;
  const state = gitlab ? { reviewCI } : {};
  try {
    if (reviewCI.includes(sha)) return { state };
    const release = recentRelease(target, me, sha, now);
    const released = release && !approvedSince(release.started ?? Date.parse(release.at));
    if (previous.ciClaim) state.ciClaim = previous.ciClaim;
    if (!reviewing && !released) {
      state.ciClaim = await claimGate(evidence, previous.ciClaim, { me, now, claimHours, releasedAt: release?.at, cacheMiss: false });
      if (!followingClaim(state.ciClaim, sha, now, approvedSince)) return { state };
    }
    if (gitlab) {
      state.waitingCI = true;
      if (wasPending) state.pendingHead = sha;
    }
    const result = await checks();
    if (result.approval) {
      const pendingHead = { sha, approval: result.approval };
      const changed = !wasPending || previous.pendingHead.approval !== result.approval;
      if (changed && await currentHead() !== sha) return { state };
      return { state: { ...state, pendingHead }, notice: changed ? `${ref} at ${sha.slice(0, 8)}: ${result.approval}` : undefined };
    }
    if (result.pending) return { state: { ...state, pendingHead: sha } };
    if (result.moved || await currentHead() !== sha) return { state };
    if (gitlab) state.waitingCI = false;
    delete state.pendingHead;
    state.reviewCI = [...reviewCI, sha];
    return { state, notice: wasPending ? finishedChecks(ref, sha, result.failures) : undefined };
  } catch (error) {
    if (wasPending && !gitlab) state.pendingHead = previous.pendingHead;
    return { state, error };
  }
}
