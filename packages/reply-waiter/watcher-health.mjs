import { stateDir } from './watcher-runtime.mjs';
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

export const pollRecords = (dir = stateDir()) =>
  files(dir).filesOf('health').map(file => readJsonFile(file)).filter(record => record?.source);
