import { ageOf } from './time.mjs';

export const claimIdleMs = 24 * 60 * 60 * 1000;

export function touchSession(sessions, session, { at, ...fields } = {}) {
  const before = sessions[session] ?? {};
  const kept = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, value ?? before[name] ?? null]));
  return { ...sessions, [session]: { ...before, seenAt: at, ...kept } };
}

export const isLive = (sessions, session, now, since, idleMs = claimIdleMs) =>
  ageOf(sessions[session]?.seenAt ?? since ?? 0, now) <= idleMs;
