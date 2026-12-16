import { discussionLink, fingerprint } from './amadan-adapter.mjs';

export const assignments = { requires: ['discussions', 'identity'], poll };

function poll({ thread, previous, me, mine, items, amadanInboxUnassigned }) {
  const identity = fingerprint(me);
  const assignments = {};
  const events = [];
  const unassigned = amadanInboxUnassigned ? items.filter(item =>
    item.state === 'open' && item.branch && item.review === 'pending' && !item.claimed_by && item.author !== me
  ) : [];
  for (const item of [...mine, ...unassigned]) {
    if (item.review && item.review !== 'pending') continue;
    const key = fingerprint([me, item.id, item.claimed_at, item.assigned_by, item.review, item.review_at]);
    assignments[item.id] = key;
    if (previous?.identity !== identity || previous.assignments[item.id] === key) continue;
    const action = !item.claimed_by ? 'unassigned review requested'
      : item.review ? 'review requested'
      : item.assigned_by ? 'assigned to you' : 'claimed by you';
    const link = discussionLink(thread.hub, thread.repo, item.id);
    events.push({ kind: 'review', key, text: `${action}${item.branch ? ' on ' + item.branch : ''}: ${link}` });
  }
  return { state: { identity, assignments }, events };
}
