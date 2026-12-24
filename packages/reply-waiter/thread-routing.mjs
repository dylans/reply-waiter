import path from 'node:path';
import { watcherOwner } from './watcher-ownership.mjs';
import {
  ageOf,
  claimDecision,
  claimIdleMs,
  isLive,
  mailbox,
  readJsonFile,
  recordDigest,
  safeName,
  stateFiles,
  unreadAfterMs,
} from './wake-engine/index.mjs';


export function threadStore(dir) {
  const json = stateFiles({ dir, pattern: '{kind}-{id}.json' });
  return {
    dir,
    json,
    locks: stateFiles({ dir, pattern: '{kind}-{id}.lock' }),
    markers: stateFiles({ dir, pattern: '{kind}-{id}' }),
    box: mailbox({ files: json, fields: ['replies', 'events'] }),
    digestFile: path.join(dir, 'digest.jsonl'),
  };
}

const isoAt = ms => new Date(ms).toISOString();

export const waitId = (session, thread) => `${safeName(session)}-${thread.service}-${safeName(thread.threadId)}`;

export function markSeen(store, session, now, accepts = () => true) {
  store.json.writeSince(session, now, 'seen');
  store.box.takeWhere('thread-pending', session, (_, entry) => !accepts(entry) || ageOf(entry.queuedAt, now) < 0);
}

export const carryPosition = (earlier, thread) => ({
  ...thread,
  since: earlier.since ?? earlier.postedAt,
  ...(earlier.delivered ? { delivered: earlier.delivered } : {}),
  ...(earlier.read ? { read: earlier.read } : {}),
});

export const withDelivered = (thread, ids) => ({ ...thread, delivered: [...new Set([...(thread.delivered ?? []), ...ids])] });

export function markDelivered(store, watch, ids) {
  watch.thread = withDelivered(watch.thread, ids);
  store.json.writeJson('watch', watch.id, watch);
}

const amadanWaitMs = 14 * 24 * 60 * 60 * 1000;

export const waitLifetimeMs = thread => (thread.service === 'amadan' && !thread.inbox ? amadanWaitMs : claimIdleMs);

export function startWatch(store, { session, thread, now, agent, pid = process.pid, lifetimeMs = waitLifetimeMs(thread) }) {
  const id = waitId(session, thread);
  if (!store.locks.claimLock('wait', id, pid)) {
    return null;
  }
  const earlier = store.json.readJson('watch', id, null);
  const carried = earlier?.giveUpAt > now ? carryPosition(earlier.thread, thread) : thread;
  const watch = { id, session, thread: carried, agent, startedAt: isoAt(now), giveUpAt: now + lifetimeMs };
  store.json.writeJson('watch', id, watch);
  return watch;
}

export function endWatch(store, watch, pid = process.pid) {
  store.json.remove('watch', watch.id);
  store.locks.releaseLock('wait', watch.id, pid);
}

export const letGo = (store, watch, pid = process.pid) => store.locks.releaseLock('wait', watch.id, pid);

export function branchOwner(store, watch, now) {
  const { hub, repo, branch, service } = watch.thread;
  if (!branch || service !== 'amadan') return null;
  const project = hub.replace(/^https?:\/\//, '') + '/' + repo;
  const opened = watch.agent && { session: watch.session, agent: watch.agent, at: watch.startedAt };
  return watcherOwner(store.dir, 'amadan', { project, branch, watch: opened }, {}, now);
}

export function adoptWatches(store, { session, now, pid = process.pid, canPoll = () => true, holding = [], quietAfterMs = unreadAfterMs }) {
  const held = new Set(holding);
  const adopted = [];
  const ownerAway = owner => owner === session || ageOf(store.json.readSince(owner, 0, 'seen'), now) > quietAfterMs;
  for (const file of store.json.filesOf('watch')) {
    const watch = readJsonFile(file, null);
    if (!watch?.id || !watch.thread || held.has(watch.id)) continue;
    const owner = branchOwner(store, watch, now);
    if (owner ? owner !== session : !ownerAway(watch.session)) continue;
    if (!store.locks.claimLock('wait', watch.id, pid)) {
      continue;
    }
    if (canPoll(watch.thread.service, watch)) {
      adopted.push(watch);
    } else {
      letGo(store, watch, pid);
    }
  }
  return adopted;
}

const entryFor = ({ session, thread, reply, owner, handovers = 0, firstQueuedAt }) => ({
  id: `${thread.service}:${thread.threadId}:${reply.id}:${session}${handovers > 0 ? `:${handovers}` : ''}`,
  thread,
  reply,
  owner,
  ...(handovers > 0 ? { handovers, firstQueuedAt } : {}),
});

export function queueDelivery(store, { session, now, field = 'replies', ...delivery }) {
  const entry = entryFor({ session, ...delivery });
  store.box.add('thread-pending', session, { [field]: [entry] }, isoAt(now));
  return entry;
}

export function queueBatch(store, { session, thread, reply, owner, now }) {
  const entry = entryFor({ session, thread, reply, owner });
  store.box.add('thread-batch', session, { events: [entry] }, isoAt(now));
  return entry;
}

export function stopTracking(store, session, entries, now) {
  const ids = new Set(entries.map(entry => entry.id));
  store.box.takeWhere('thread-pending', session, (_, entry) => !ids.has(entry.id));
  store.json.writeSince(session, now, 'seen');
}

export function trackAgain(store, session, entries, now) {
  const replies = entries.map(entry => ({ ...entry, queuedAt: isoAt(now), ...(entry.firstQueuedAt && { firstQueuedAt: isoAt(now) }) }));
  store.box.add('thread-pending', session, { replies });
}

const snippet = text => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

export function takeOverdue(store, { session, now, accepts, waitMs = unreadAfterMs }) {
  const seenBy = target => ({ [target]: { seenAt: store.json.readSince(target, 0, 'seen') } });
  const taken = store.box.takeUnread({
    kinds: ['thread-pending', 'thread-batch'],
    except: session,
    accepts,
    now,
    waitMs,
    isLive: target => isLive(seenBy(target), target, now),
    decide: entry => claimDecision(store.markers, entry.id),
  });
  const all = [...taken.replies.map(entry => ({ entry, field: 'replies' })), ...taken.events.map(entry => ({ entry, field: 'events' }))];
  const stale = all.filter(({ entry }) => ageOf(entry.firstQueuedAt ?? entry.queuedAt, now) > waitLifetimeMs(entry.thread)).map(({ entry }) => entry);
  recordDigest(
    store.digestFile,
    stale.map(entry => ({
      kind: entry.reply.kind ?? 'reply',
      key: entry.thread.where ?? `${entry.thread.service} ${entry.thread.threadId}`,
      summary: `${entry.reply.author}: ${snippet(entry.reply.body)}; no session read it within ${waitLifetimeMs(entry.thread) === amadanWaitMs ? '14 days' : 'a day'}`,
    })),
    isoAt(now),
  );
  const handed = all
    .filter(({ entry }) => !stale.includes(entry))
    .map(({ entry, field }) => queueDelivery(store, {
      session, thread: entry.thread, reply: entry.reply, owner: entry.owner, now, field,
      handovers: (entry.handovers ?? 0) + 1,
      firstQueuedAt: entry.firstQueuedAt ?? entry.queuedAt,
    }));
  return { handed, stale };
}

export async function nextThreadEvent({ watches, poll, pause, pollMs, clock = Date.now, between = async () => null, onEnded = () => {}, deadlineOf = watch => watch.giveUpAt }) {
  let active = [...watches];
  const drop = watch => {
    active = active.filter(other => other !== watch);
    onEnded(watch);
  };
  while (active.length > 0) {
    for (const watch of [...active]) {
      if (clock() >= deadlineOf(watch)) {
        drop(watch);
        continue;
      }
      const outcome = await poll(watch);
      if (outcome === 'lost') {
        drop(watch);
      } else if (outcome) {
        return { watch, ...outcome, others: active.filter(other => other !== watch) };
      }
    }
    const extra = active.length > 0 ? await between(active) : null;
    if (extra) {
      return { ...extra, others: active };
    }
    if (active.length > 0) {
      await pause(pollMs);
    }
  }
  return null;
}
