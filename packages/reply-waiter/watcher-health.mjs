import { signInRefused, tellOnceADay } from './poll-failures.mjs';
import { failureNotice, stateDir } from './watcher-runtime.mjs';
import { readJsonFile, scrub, stateFiles } from './wake-engine/index.mjs';

const files = dir => stateFiles({ dir, pattern: '{kind}-{id}.json' });

export function recordPoll(source, error, { target = 'all', dir = stateDir(), now = new Date().toISOString() } = {}) {
  try {
    const store = files(dir);
    const id = `${source}-${target}`;
    const { successAt, failures = 0 } = store.readJson('health', id, null) ?? {};
    store.writeJson('health', id, error
      ? { source, target, successAt, failures: failures + 1, errorAt: now, error: scrub(error.message ?? error).split('\n')[0].slice(0, 200) }
      : { source, target, successAt: now, failures: 0 });
  } catch {
    return;
  }
}

export function recordThreadPoll(service, error) {
  if (!/ 40[34]$/.test(error?.message ?? '')) recordPoll(service, error, { target: 'threads' });
}

export function dailyNotice({ service, name, missing, renew, session, error, key = service, dir = stateDir(), now = new Date().toISOString() }) {
  const json = files(dir);
  const describe = (since, reason) => [
    `${name}: every check since ${since} has failed (${reason}).`,
    ...(signInRefused(error) ? [`The saved sign-in was refused, so it needs renewing: ${renew}.`] : []),
    `${missing} won't reach this session until a check works. It keeps trying.`,
    'Tell the person this once, then carry on.',
  ].join('\n');
  return failureNotice(json.fileFor('failing', key), error, now, describe, () => tellOnceADay(json, session, service, Date.parse(now)));
}

export const pollRecords = (dir = stateDir()) =>
  files(dir).filesOf('health').map(file => readJsonFile(file)).filter(record => record?.source);
