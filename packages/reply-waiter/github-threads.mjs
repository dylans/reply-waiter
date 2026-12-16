export const threads = { setting: 'watchReviewThreads', requires: ['threads'], poll };

function poll({ host, pull, evidence: { seen } }) {
  const changes = [];
  const next = {};
  for (const thread of host.threads(pull.number)) {
    next[thread.id] = thread.isResolved;
    if (thread.id in seen && seen[thread.id] !== thread.isResolved) {
      changes.push(`a review thread on ${thread.path ?? 'the pull request'} was ${thread.isResolved ? 'resolved' : 'unresolved'}`);
    }
  }
  return { state: { threadsSeen: next }, updates: changes.map(text => ({ kind: 'thread', text })) };
}
