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
    return !holder || !isRunning(holder);
  } catch {
    return false;
  }
};

const createExclusive = (file, pid) => {
  const draft = `${file}.new-${pid}`;
  fs.writeFileSync(draft, String(pid));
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
  if (holder && isRunning(holder)) {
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
  if (holder && isRunning(holder)) {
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
  fs.mkdirSync(path.dirname(target), { recursive: true });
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
