import { fingerprint, firstLine } from './amadan-adapter.mjs';

const fields = ['state', 'next', 'blocked', 'decided'];
export const handoff = { setting: 'handoffs', requires: ['handoff'], poll };

async function poll({ host, thread, previous, onError }) {
  const current = await host.handoff(onError);
  if (!current) return { state: { handoff: previous?.handoff, handoffRevision: previous?.handoffRevision } };
  const handoff = Object.fromEntries(fields.map(key => [key, fingerprint(current[key] ?? '')]));
  const changed = fields.filter(key => previous?.handoff && previous.handoff[key] !== handoff[key]);
  const handoffRevision = (previous?.handoffRevision ?? 0) + Number(changed.length > 0);
  const state = { handoff, handoffRevision };
  if (!changed.length) return { state };
  const key = [thread.branch, handoffRevision, handoff, previous.handoff];
  const text = 'handoff changed: ' + changed.map(key => `${key} = ${firstLine(current[key]).slice(0, 150) || '(cleared)'}`).join('; ');
  return { state, events: [{ kind: 'feedback', key, text }] };
}
