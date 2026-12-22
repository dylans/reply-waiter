import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimLock, releaseLock } from './lock.mjs';

export const safeName = value => String(value).replace(/[^\w-]/g, '_');

const parsedJson = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export function readJsonFile(file, fallback = null) {
  try {
    return parsedJson(fs.readFileSync(file, 'utf8')) ?? fallback;
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw error;
  }
}

const writeWhole = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.tmp`;
  fs.rmSync(draft, { force: true });
  fs.writeFileSync(draft, text, { mode: 0o600 });
  fs.renameSync(draft, file);
};

export function writeJsonFile(file, value) {
  writeWhole(file, JSON.stringify(value, null, 2));
}

const literal = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function stateFiles({ dir = os.tmpdir(), pattern = '{kind}-{id}.json', idName = safeName } = {}) {
  const nameFor = (kind, id = '') =>
    typeof pattern === 'function'
      ? pattern(kind, id)
      : pattern.replaceAll('{kind}', kind).replaceAll('{id}', idName(id));
  const fileFor = (kind, id) => path.join(dir, nameFor(kind, id));
  const filesOf = kind => {
    if (typeof pattern === 'function') {
      throw new Error('filesOf needs a string pattern with {id} in it');
    }
    const shape = new RegExp(`^${pattern.replaceAll('{kind}', kind).split('{id}').map(literal).join('.+')}$`);
    return fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter(name => shape.test(name))
          .map(name => path.join(dir, name))
      : [];
  };
  const readList = (kind, id) => {
    const items = readJsonFile(fileFor(kind, id), []);
    return Array.isArray(items) ? items : [];
  };
  const writeList = (kind, id, items) => {
    writeJsonFile(fileFor(kind, id), items);
    return items;
  };
  return {
    dir,
    nameFor,
    fileFor,
    filesOf,
    readJson: (kind, id, fallback = null) => readJsonFile(fileFor(kind, id), fallback),
    writeJson: (kind, id, value) => writeJsonFile(fileFor(kind, id), value),
    remove: (kind, id) => fs.rmSync(fileFor(kind, id), { force: true }),
    readSince: (id, fallback, kind = 'since') => {
      const file = fileFor(kind, id);
      const saved = Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
      return Number.isFinite(saved) && saved > 0 ? saved : fallback;
    },
    writeSince: (id, value, kind = 'since') => writeWhole(fileFor(kind, id), String(value)),
    readList,
    addToList: (kind, id, items, keyOf = item => item.id) => {
      const list = readList(kind, id);
      const known = new Set(list.map(keyOf));
      for (const item of items) {
        if (!known.has(keyOf(item))) {
          known.add(keyOf(item));
          list.push(item);
        }
      }
      return writeList(kind, id, list);
    },
    updateList: (kind, id, keys, change, keyOf = item => item.id) => {
      const chosen = new Set(keys);
      return writeList(kind, id, readList(kind, id).map(item => (chosen.has(keyOf(item)) ? { ...item, ...change } : item)));
    },
    removeFromList: (kind, id, keys, keyOf = item => item.id) => {
      const chosen = new Set(keys);
      return writeList(kind, id, readList(kind, id).filter(item => !chosen.has(keyOf(item))));
    },
    claimOnce: (kind, id, content = String(process.pid)) => {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(fileFor(kind, id), content, { flag: 'wx', mode: 0o600 });
        return true;
      } catch {
        return false;
      }
    },
    claimLock: (kind, id, pid = process.pid) => {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      return claimLock(fileFor(kind, id), pid);
    },
    releaseLock: (kind, id, pid = process.pid) => releaseLock(fileFor(kind, id), pid),
  };
}
