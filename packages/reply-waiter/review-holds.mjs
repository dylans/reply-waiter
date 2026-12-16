export const id = 'holds';
export const setting = 'holdReviewRequests';
export const requires = ['reviewEvidence', 'reviews'];

function humanReviewer(user, me, ignored = []) {
  const name = user?.login ?? user?.username;
  return name && name !== me && !user.bot && !user.app_id && !['Bot', 'App'].includes(user.type) && !ignored.includes(name) && !/(?:\[bot\]$|^(?:project|group)_\d+_bot)/i.test(name);
}

export async function poll({ evidence, me, ignoreReviewers, previous = {}, current, key, skipQueue, anchor }) {
  const { sha, holdEvidence } = evidence;
  const { reviewHold, commentHead, comment } = previous;
  if (anchor) {
    const state = { comment, commentHead };
    try {
      return { state: await evidence.commentVersion(comment) ?? state };
    } catch (error) {
      return { state, error };
    }
  }
  const moved = commentHead && commentHead !== sha;
  try {
    const { reviewer, decided } = await holdEvidence(user => humanReviewer(user, me, ignoreReviewers), current);
    if (reviewer) {
      if (skipQueue) return { held: true };
      const changed = reviewHold !== reviewer || moved;
      const digest = changed && { kind: 'review', key, summary: `held: waiting on ${reviewer} change request` };
      const value = evidence.target.service === 'github' ? { sha, reviewer } : reviewer;
      return { state: { reviewHold: value }, held: true, digest };
    }
    if (!reviewHold || decided) return {};
    const released = commentHead === sha;
    return { released, notice: released ? 'change request cleared' : 'new head since your review' };
  } catch (error) {
    if (evidence.target.service === 'github') return { error, held: Boolean(reviewHold) };
    return { error, state: { reviewHold }, held: Boolean(reviewHold) };
  }
}
