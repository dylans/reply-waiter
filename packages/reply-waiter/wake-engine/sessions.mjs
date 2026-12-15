import path from 'node:path';
import { ageOf } from './time.mjs';

export const claimIdleMs = 24 * 60 * 60 * 1000;

export function touchSession(sessions, session, { at, ...fields } = {}) {
  const before = sessions[session] ?? {};
  const kept = Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, value ?? before[name] ?? null]));
  return { ...sessions, [session]: { ...before, seenAt: at, ...kept } };
}

export const isLive = (sessions, session, now, since, idleMs = claimIdleMs) =>
  ageOf(sessions[session]?.seenAt ?? since ?? 0, now) <= idleMs;

export const insideFolder = (cwd, folder) => {
  const relative = path.relative(folder, cwd);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

export function sessionFor(project, sessions, now) {
  const live = Object.entries(sessions)
    .filter(([session]) => isLive(sessions, session, now))
    .sort(([, a], [, b]) => Date.parse(b.seenAt) - Date.parse(a.seenAt));
  const match = live.find(
    ([, entry]) =>
      (project.repo && entry.repo && entry.repo.toLowerCase() === project.repo.toLowerCase()) ||
      (project.folder && entry.cwd && insideFolder(entry.cwd, project.folder)),
  );
  return match ? match[0] : null;
}
