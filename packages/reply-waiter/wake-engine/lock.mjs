import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const isRunning = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const settledMs = 10 * 1000;
const clockSlackMs = 5 * 1000;
const startTimes = new Map();

const startedAt = pid => {
  const known = startTimes.get(pid);
  if (known && Date.now() - known.checkedAt < settledMs) {
    return known.at;
  }
  let at = NaN;
  try {
    at = Date.parse(execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }));
  } catch {
    at = NaN;
  }
  startTimes.set(pid, { at, checkedAt: Date.now() });
  return at;
};

const lockedAt = file => fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();

export const stillHolds = (file, pid) => {
  if (!isRunning(pid)) {
    return false;
  }
  const at = lockedAt(file);
  return Date.now() - at < settledMs || !(startedAt(pid) > at + clockSlackMs);
};

export const readHolder = file => {
  try {
    return Number(fs.readFileSync(file, 'utf8'));
  } catch {
    return NaN;
  }
};

const leftBehind = file => {
  try {
    const holder = Number(fs.readFileSync(file, 'utf8'));
    return !holder || !stillHolds(file, holder);
  } catch {
    return false;
  }
};

const createExclusive = (file, pid) => {
  const draft = `${file}.new-${pid}`;
  fs.writeFileSync(draft, String(pid), { mode: 0o600 });
  try {
    fs.linkSync(draft, file);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
    return false;
  } finally {
    fs.rmSync(draft, { force: true });
  }
};

const claimTakeover = (guard, pid) => {
  if (createExclusive(guard, pid)) {
    return true;
  }
  const holder = readHolder(guard);
  if (holder && stillHolds(guard, holder)) {
    return false;
  }
  fs.rmSync(guard, { force: true });
  return createExclusive(guard, pid);
};

export function claimLock(file, pid = process.pid) {
  if (createExclusive(file, pid)) {
    return true;
  }
  const holder = readHolder(file);
  if (holder === pid) {
    return true;
  }
  if (holder && stillHolds(file, holder)) {
    return false;
  }
  const guard = `${file}.takeover`;
  if (!claimTakeover(guard, pid)) {
    return false;
  }
  try {
    if (leftBehind(file)) {
      fs.rmSync(file, { force: true });
    }
    return createExclusive(file, pid);
  } finally {
    releaseLock(guard, pid);
  }
}

export function releaseLock(file, pid = process.pid) {
  if (readHolder(file) === pid) {
    fs.rmSync(file, { force: true });
  }
}

const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const withFileLock = (target, change) => {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const lock = `${target}.lock`;
  const giveUpAt = Date.now() + 5000;
  while (!claimLock(lock)) {
    if (Date.now() > giveUpAt) {
      throw new Error(`Another process holds ${lock}.`);
    }
    sleepSync(10);
  }
  try {
    return change();
  } finally {
    releaseLock(lock);
  }
};
