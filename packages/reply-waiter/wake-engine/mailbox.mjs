import fs from 'node:fs';
import { withFileLock } from './lock.mjs';
import { readJsonFile, writeJsonFile } from './state.mjs';
import { unreadAfterMs } from './takeover.mjs';
import { ageOf } from './time.mjs';

export function shareShape(fields) {
  const empty = () => Object.fromEntries(fields.map(field => [field, []]));
  const isEmpty = share => fields.every(field => (share?.[field] ?? []).length === 0);
  const merge = (...shares) =>
    shares.reduce(
      (all, share) => Object.fromEntries(fields.map(field => [field, [...all[field], ...(share?.[field] ?? [])]])),
      empty(),
    );
  const stamp = (share, at) =>
    Object.fromEntries(fields.map(field => [field, (share?.[field] ?? []).map(entry => ({ ...entry, queuedAt: entry.queuedAt ?? at }))]));
  const partition = (share, keep) => {
    const kept = empty();
    const taken = empty();
    for (const field of fields) {
      for (const entry of share?.[field] ?? []) {
        (keep(entry) ? kept : taken)[field].push(entry);
      }
    }
    return { kept, taken };
  };
  return { fields, empty, isEmpty, merge, stamp, partition };
}

export function mailbox({ files, fields = ['items'] }) {
  const shape = shareShape(fields);
  const take = (kind, session) => {
    const file = files.fileFor(kind, session);
    if (!fs.existsSync(file)) return null;
    return withFileLock(file, () => {
      const share = readJsonFile(file, null);
      fs.rmSync(file, { force: true });
      return share && !shape.isEmpty(share) ? shape.merge(share) : null;
    });
  };
  const add = (kind, session, share, at = new Date().toISOString()) => {
    if (shape.isEmpty(share)) {
      return;
    }
    const file = files.fileFor(kind, session);
    withFileLock(file, () => {
      writeJsonFile(file, { ...shape.merge(readJsonFile(file, shape.empty()), shape.stamp(share, at)), session });
    });
  };
  const takeFrom = (file, keep, decide = () => true) =>
    fs.existsSync(file) ? withFileLock(file, () => partition(file, keep, decide)) : shape.empty();
  const partition = (file, keep, decide) => {
    const stored = readJsonFile(file, null);
    if (!stored) {
      return shape.empty();
    }
    const { kept, taken } = shape.partition(stored, entry => keep(stored.session, entry));
    if (shape.isEmpty(kept)) {
      fs.rmSync(file, { force: true });
    } else if (!shape.isEmpty(taken)) {
      writeJsonFile(file, { ...kept, session: stored.session });
    }
    return shape.partition(taken, entry => decide(entry, stored.session)).kept;
  };
  const peek = (kind, session) => shape.merge(readJsonFile(files.fileFor(kind, session), null));
  return {
    ...shape,
    take,
    add,
    peek,
    takeWhere: (kind, session, keep) => takeFrom(files.fileFor(kind, session), keep),
    takeDue: (kind, session, { now, waitMs = unreadAfterMs }) =>
      takeFrom(files.fileFor(kind, session), (_, entry) => ageOf(entry.queuedAt, now) <= waitMs),
    takeUnread: ({ kinds = ['pending'], except, now, waitMs = unreadAfterMs, isLive = () => true, accepts = () => true, decide }) =>
      shape.merge(
        ...kinds.flatMap(kind =>
          files
            .filesOf(kind)
            .map(file =>
              takeFrom(file, (session, entry) => session === except || !accepts(entry, session) || (isLive(session) && ageOf(entry.queuedAt, now) <= waitMs), decide),
            ),
        ),
      ),
  };
}
