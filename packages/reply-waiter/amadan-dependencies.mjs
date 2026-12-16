export const dependencies = { requires: ['discussions'], poll };

function poll({ thread, items, mine, previous }) {
  const byId = new Map(items.map(item => [String(item.id), item]));
  const next = {};
  const events = [];
  for (const item of thread.inbox
    ? mine
    : items.filter(item => (thread.branch ? item.branch === thread.branch : String(item.id) === thread.discussion))) {
    if (item.state !== 'open') continue;
    for (const id of item.blocked_on ?? []) {
      const blocker = byId.get(String(id));
      const key = item.id + ':' + id;
      const prior = previous?.dependencies?.[key];
      const closed = prior?.state === 'open' && blocker?.state === 'closed';
      const revision = (prior?.revision ?? 0) + Number(closed);
      next[key] = { state: blocker?.state ?? prior?.state, revision };
      if (closed) {
        events.push({ kind: 'feedback', key: [key, revision], text: `dependency #${id} closed for discussion #${item.id}` });
      }
    }
  }
  return { state: { dependencies: next }, events };
}
