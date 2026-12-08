import fs from 'node:fs';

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

export function claimLock(file, pid = process.pid) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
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
    const stale = `${file}.stale-${pid}`;
    try {
      fs.renameSync(file, stale);
    } catch {
      continue;
    }
    if (readHolder(stale) !== holder) {
      fs.renameSync(stale, file);
      return false;
    }
    fs.rmSync(stale);
  }
  return false;
}

export function releaseLock(file, pid = process.pid) {
  if (readHolder(file) === pid) {
    fs.rmSync(file, { force: true });
  }
}
