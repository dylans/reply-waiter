import { finishedChecks, recentRelease } from './review-claims.mjs';
import { activeClaim, cachedClaim, followingClaim } from './review-poll.mjs';

export const id = 'reviewCI';
export const setting = 'watchReviewCI';
export const requires = ['reviewEvidence', 'checks', 'request', 'reactions'];

export async function poll({ host, request, entries, me, now, claimHours, previous = {} }) {
  const state = { reviewCI: previous.reviewCI ?? [] };
  try {
    const { sha, ref, target, reviewing, approvedSince, reactions, checks } = host.reviewEvidence(request, entries, me);
    if (state.reviewCI.includes(sha)) return { state };
    const release = recentRelease(target, me, sha, now);
    const released = release && !approvedSince(release.started ?? Date.parse(release.at));
    state.ciClaim = previous.ciClaim;
    if (!reviewing && !released) {
      state.ciClaim = await cachedClaim(previous.ciClaim, sha, now, async () =>
        activeClaim(await reactions(), me, now, claimHours), release?.at, { cacheMiss: false });
      if (!followingClaim(state.ciClaim, sha, now, approvedSince)) return { state };
    }
    const wasPending = previous.pendingHead === sha;
    state.waitingCI = true;
    if (wasPending) state.pendingHead = sha;
    const result = await checks();
    if (result.moved) return { state, moved: true };
    if (result.pending) return { state: { ...state, pendingHead: sha } };
    state.waitingCI = false;
    delete state.pendingHead;
    state.reviewCI = [...state.reviewCI, sha];
    return { state, notice: wasPending ? finishedChecks(ref, sha, result.failures) : undefined };
  } catch (error) {
    return { state, error };
  }
}
