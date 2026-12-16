export const landing = { requires: ['checks', 'discussions'], poll };

function poll({ thread, previous, branch }) {
  if (previous?.branch?.tip === branch.tip && previous?.branch?.outcome === branch.outcome) return {};
  const target = branch.outcome.startsWith('merged') ? ' into ' + branch.target : '';
  const key = [thread.branch, branch.tip, branch.outcome];
  return { events: [{ kind: 'closed', key, text: `${thread.branch} ${branch.outcome}${target}` }] };
}
