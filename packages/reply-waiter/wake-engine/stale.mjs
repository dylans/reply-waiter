import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readHolder } from './lock.mjs';

const localImport = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;

export function moduleFiles(entry, read = file => fs.readFileSync(file, 'utf8')) {
  const found = [];
  const queue = [path.resolve(entry)];
  while (queue.length > 0) {
    const file = queue.shift();
    if (found.includes(file)) {
      continue;
    }
    found.push(file);
    let text = '';
    try {
      text = read(file);
    } catch {
      continue;
    }
    for (const [, spec] of text.matchAll(localImport)) {
      queue.push(path.resolve(path.dirname(file), spec));
    }
  }
  return found;
}

const fingerprint = file => {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return 'missing';
  }
};

export function codeWatch(entry, { files = moduleFiles(entry), print = fingerprint } = {}) {
  const started = new Map(files.map(file => [file, print(file)]));
  return { files, changed: () => files.find(file => print(file) !== started.get(file)) ?? null };
}

export function releaseOwnLocks(dir, pid = process.pid) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const released = [];
  for (const name of names.filter(entry => /\.(lock|pid)(\.takeover)?$/.test(entry))) {
    const file = path.join(dir, name);
    if (readHolder(file) === pid) {
      fs.rmSync(file, { force: true });
      released.push(file);
    }
  }
  return released;
}

export function exitWhenCodeChanges(entryUrl, { lockDir, everyMs = 30 * 1000, pid = process.pid, exit = () => process.exit(0), watch = codeWatch(fileURLToPath(entryUrl)) } = {}) {
  const look = () => {
    const changed = watch.changed();
    if (!changed) {
      return null;
    }
    clearInterval(timer);
    if (lockDir) {
      releaseOwnLocks(lockDir, pid);
    }
    exit(changed);
    return changed;
  };
  const timer = setInterval(look, everyMs);
  timer.unref?.();
  return { look, stop: () => clearInterval(timer), files: watch.files };
}
