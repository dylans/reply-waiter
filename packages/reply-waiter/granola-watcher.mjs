#!/usr/bin/env node
import { hintFolder } from './agents.mjs';
import { proxyCredential, providerFetch } from './proxy-client.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { usageRouter } from './usage-routing.mjs';
import { agent, updateSessions, watches, schedulePoll, stateDir, configPath, expandHome, giveUpAfterMs } from './watcher-runtime.mjs';
import { eventAlert, waitForPending, wakeGate } from './wake-gate.mjs';
import { afterSnooze } from './snooze.mjs';
import { modeFor, runMute, readProfile, recordOff } from './presets.mjs';
import { keychainSecret } from './reply-waiter.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { signInRefused } from './poll-failures.mjs';
import { dailyNotice, recordPoll } from './watcher-health.mjs';
import {
  claimLock, exitWhenCodeChanges, isMainModule, mailbox, readHookInput, readJsonFile, releaseLock,
  insideFolder, sessionFor, stateFiles, touchSession, unreadAfterMs, writeJsonFile,
} from './wake-engine/index.mjs';

const apiUrl = 'https://public-api.granola.ai/v1';
const defaultPollSeconds = 300;
const retryNoteMs = 24 * 60 * 60 * 1000;

const lowered = list => (Array.isArray(list) ? list.map(item => String(item).toLowerCase()).filter(Boolean) : []);

const filterOf = (entry, home) => ({
  folder: typeof entry.folder === 'string' && entry.folder ? path.resolve(expandHome(entry.folder, home)) : null,
  titles: lowered(entry.titles),
  people: lowered(entry.people),
  keywords: lowered(entry.keywords),
});

const hasTerms = filter => filter.titles.length + filter.people.length + filter.keywords.length > 0;

export const granolaKey = (env = process.env, read = keychainSecret) =>
  proxyCredential('granola', env) || env.GRANOLA_API_KEY || read('reply-waiter-granola');

export function readConfig(file = configPath('granola'), home = os.homedir()) {
  const config = readJsonFile(file);
  if (!config) {
    return null;
  }
  const filters = [filterOf(config, home), ...(Array.isArray(config.filters) ? config.filters.map(entry => filterOf(entry ?? {}, home)) : [])].filter(hasTerms);
  if (filters.length === 0) {
    return null;
  }
  return { filters, pollSeconds: config.pollSeconds ?? defaultPollSeconds };
}

const peopleOf = note => [
  ...(note.attendees ?? []).flatMap(person => [person.name, person.email]),
  ...(note.calendar_event?.invitees ?? []).map(person => person.email),
  note.calendar_event?.organiser,
];

export function matchReasons(note, filter) {
  const title = `${note.title ?? ''} ${note.calendar_event?.event_title ?? ''}`.toLowerCase();
  const people = peopleOf(note).filter(Boolean).map(person => String(person).toLowerCase());
  const text = `${title} ${note.summary_text ?? ''}`.toLowerCase();
  return [
    ...filter.titles.filter(title_ => title.includes(title_)).map(match => `title has "${match}"`),
    ...filter.people.filter(person => people.some(attendee => attendee.includes(person))).map(match => `with ${match}`),
    ...filter.keywords.filter(keyword => text.includes(keyword)).map(match => `mentions "${match}"`),
  ];
}

export function noteMatch(note, config) {
  const hits = config.filters.map(filter => ({ filter, reasons: matchReasons(note, filter) })).filter(({ reasons }) => reasons.length > 0);
  if (hits.length === 0) {
    return null;
  }
  const anywhere = hits.some(({ filter }) => !filter.folder);
  return {
    note,
    reasons: [...new Set(hits.flatMap(({ reasons }) => reasons))],
    folders: anywhere ? null : [...new Set(hits.map(({ filter }) => filter.folder))],
  };
}

const granolaGet = async (url, key, fetchImpl) => {
  const response = await providerFetch(key, fetchImpl)(url, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw new Error(`Granola answered ${response.status}`);
  }
  return response.json();
};

async function readNotes({ ids, retry, key, now, fetchImpl, onError }) {
  const notes = [];
  const again = [];
  let rateLimited = false;
  for (const id of ids) {
    const since = retry.find(entry => entry.id === id)?.since ?? now;
    if (rateLimited) {
      again.push({ id, since });
      continue;
    }
    try {
      notes.push(await granolaGet(`${apiUrl}/notes/${id}`, key, fetchImpl));
    } catch (error) {
      if (signInRefused(error)) throw error;
      if (/ 404$/.test(error.message)) continue;
      rateLimited = / 429$/.test(error.message);
      onError(error);
      if (Date.parse(now) - Date.parse(since) < retryNoteMs) again.push({ id, since });
    }
  }
  return { notes, retry: again };
}

async function updatedNotes({ key, since, fetchImpl }) {
  const summaries = [];
  let cursor = null;
  do {
    const query = new URLSearchParams({ updated_after: since, page_size: '30' });
    if (cursor) {
      query.set('cursor', cursor);
    }
    const page = await granolaGet(`${apiUrl}/notes?${query}`, key, fetchImpl);
    summaries.push(...(page.notes ?? []));
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  return summaries;
}

export function wakeMessage(matches) {
  if (matches.length === 0) {
    return null;
  }
  return [
    `Granola: ${matches.length === 1 ? 'a meeting note matches' : `${matches.length} meeting notes match`} your filters:`,
    ...matches.map(({ note, reasons }) => `- ${note.title ?? 'Untitled'} (${reasons.join(', ')}) ${note.web_url ?? note.id}`),
    'Read the notes and carry on with anything they change.',
  ].join('\n');
}

const stateFile = () => path.join(stateDir(), 'granola-watcher.json');

const readState = () => readJsonFile(stateFile(), {});

const writeState = state => writeJsonFile(stateFile(), state);

export async function check({ config, key, state, now = () => new Date().toISOString(), fetchImpl = fetch, onError = () => {} }) {
  const startedAt = now();
  const since = state.since ?? new Date(Date.parse(startedAt) - 60 * 60 * 1000).toISOString();
  const seen = state.seen ?? [];
  const updated = await updatedNotes({ key, since, fetchImpl });
  const deleted = new Set(updated.filter(note => note.deleted_at).map(note => note.id));
  const waiting = [...(state.retry ?? []), ...updated].map(note => note.id);
  const ids = [...new Set(waiting)].filter(id => !deleted.has(id) && !seen.includes(id));
  const { notes, retry } = await readNotes({ ids, retry: state.retry ?? [], key, now: startedAt, fetchImpl, onError });
  const matches = notes.map(note => noteMatch(note, config)).filter(Boolean);
  return {
    matches,
    state: { since: startedAt, seen: [...seen, ...matches.map(({ note }) => note.id)].slice(-500), retry },
  };
}

export const granolaStore = dir => {
  const sessionsFile = path.join(dir, 'granola-sessions.json');
  return {
    dir, sessionsFile,
    box: mailbox({ files: stateFiles({ dir, pattern: 'granola-{kind}.json' }), fields: ['notes'] }),
    pending: mailbox({ files: stateFiles({ dir, pattern: 'granola-{kind}-{id}.json' }), fields: ['notes'] }),
    sessions: () => readJsonFile(sessionsFile, {}),
    saveSessions: sessions => writeJsonFile(sessionsFile, sessions),
  };
};

const noteRef = ({ note, reasons }) => ({ note: { id: note.id, title: note.title ?? null, web_url: note.web_url ?? null }, reasons });

const offEntry = ({ note, reasons }) => ({ kind: 'meeting', key: note.web_url ?? note.id, summary: `${note.title ?? 'Untitled'}: ${reasons.join(', ')}` });

export function targetFor(match, { session, sessions, now }) {
  if (!match.folders) {
    return session;
  }
  const cwd = sessions[session]?.cwd;
  if (cwd && match.folders.some(folder => insideFolder(cwd, folder))) {
    return session;
  }
  for (const folder of match.folders) {
    const found = sessionFor({ folder, repo: null }, sessions, now);
    if (found) {
      return found;
    }
  }
  return null;
}

export function routeMatches({ matches, profile, store, session = 'session', now = new Date().toISOString(), waitMs = unreadAfterMs }) {
  const mode = modeFor(profile, 'meeting') ?? 'wake';
  if (mode === 'off') {
    recordOff(store.dir, matches.map(offEntry), now);
    return [...store.box.takeDue('batch', 'granola', { now, waitMs }).notes];
  }
  const sessions = store.sessions?.() ?? {};
  const router = usageRouter('granola', { dir: store.dir, now, sessions: sessions[session] ? sessions : { ...sessions, [session]: { seenAt: now, agent } } });
  const own = heldNotes(store, session, now);
  const unrouted = [];
  for (const match of matches) {
    const target = router.choose(live => match.folders ? targetFor(match, { session, sessions: live, now }) :
      (live[session] ? session : Object.keys(live)[0]));
    if (!target) {
      if (router.automatic) router.hold([{ ...noteRef(match), folders: match.folders }]);
      if (!targetFor(match, { session, sessions, now })) unrouted.push(match);
    } else if (mode === 'batch') {
      store.pending.add('batch', target, { notes: [noteRef(match)] }, now);
    } else if (target !== session) {
      store.pending.add('pending', target, { notes: [noteRef(match)] }, now);
    } else {
      own.push(match);
    }
  }
  recordOff(store.dir, unrouted.map(offEntry), now);
  return [...own, ...store.pending.takeDue('batch', session, { now, waitMs }).notes];
}

function heldNotes(store, session, now) {
  const sessions = store.sessions?.() ?? {};
  return usageRouter('granola', { dir: store.dir, now, sessions }).take(session, match =>
    !match.folders || match.folders.some(folder => sessions[session]?.cwd && insideFolder(sessions[session].cwd, folder)));
}

export function takeHeldMatches(store, session = 'session') {
  return [...heldNotes(store, session, Date.now()), ...(store.pending.take('batch', session)?.notes ?? []),
    ...(store.box.take('batch', 'granola')?.notes ?? [])];
}

export const muteHint = `Not worth a wake? Run node ${hintFolder}/granola-watcher.mjs mute meeting.`;

export function wakeWithHint(matches, profile) {
  const message = wakeMessage(matches);
  return message && profile ? `${message}\n${muteHint}` : message;
}

if (isMainModule(import.meta.url) && process.argv[2] === 'mute') runMute();

if (isMainModule(import.meta.url)) {
  if (!watches('granola')) process.exit(0);
  const reporter = errorReporter({ hook: 'granola-watcher' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const config = readConfig();
  let key = granolaKey();
  if (!config || !key) {
    process.exit(0);
  }
  const input = readHookInput();
  const session = input.session_id ?? 'session';
  const profile = readProfile();
  const store = granolaStore(stateDir());
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  updateSessions(store, sessions => touchSession(sessions, session, { agent, at: new Date().toISOString(), cwd: path.resolve(input.cwd ?? process.cwd()) }));
  const gate = wakeGate({ session, source: 'granola' });
  const alert = (events, notice) => eventAlert({
    source: 'granola', notices: notice ? [notice] : [], events, kindsOf: () => ['meeting'], render: notes => wakeWithHint(notes, profile),
  });
  gate.wake(alert([...takeHeldMatches(store, session), ...(store.pending.take('pending', session)?.notes ?? [])]));
  const lock = path.join(stateDir(), 'granola-watcher.lock');
  const giveUpAt = Date.now() + giveUpAfterMs;
  const polling = claimLock(lock) || await waitForPending('granola', session, {
    gate, lock, giveUpAt, take: () => store.pending.take('pending', session), alert: share => alert(share.notes),
  });
  if (!polling) process.exit(0);
  try {
    while (Date.now() < afterSnooze(giveUpAt)) {
      let failure = null;
      const onError = error => reporter.reportOnce(`note:${error.message}`, error, { service: 'granola' });
      const result = await check({ config, key, state: readState(), onError }).catch(error => {
        failure = error;
        recordPoll('granola', error);
        return reporter.reportOnce(`check:${error.message}`, error, { service: 'granola' }).then(() => null);
      });
      const notice = dailyNotice({
        service: 'granola', name: 'Granola', missing: 'Matching meeting notes', session, error: failure,
        renew: 'set GRANOLA_API_KEY or save a new key in Keychain as reply-waiter-granola',
      });
      if (result) {
        recordPoll('granola');
        writeState(result.state);
      }
      gate.wake(alert(result ? routeMatches({ matches: result.matches, profile, store, session }) : [], notice));
      if (signInRefused(failure)) key = granolaKey() ?? key;
      if (schedulePoll(config.pollSeconds * 1000)) break;
      await gate.pause(config.pollSeconds * 1000);
    }
  } finally {
    releaseLock(lock);
  }
}
