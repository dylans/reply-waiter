#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modeFor, muteKind, readProfile, recordOff } from './presets.mjs';
import { keychainSecret } from './reply-waiter.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { insideFolder, sessionFor } from './sentry-watcher.mjs';
import {
  claimLock,
  exitWhenCodeChanges,
  isMainModule,
  mailbox,
  readHookInput,
  readJsonFile,
  releaseLock,
  safeName,
  stateFiles,
  touchSession,
  unreadAfterMs,
  wakeSession,
  writeJsonFile,
} from './wake-engine/index.mjs';

const apiUrl = 'https://public-api.granola.ai/v1';
const defaultPollSeconds = 300;
const giveUpAfterMs = 24 * 60 * 60 * 1000;

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const stateDir = () =>
  process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter');

const configPath = () =>
  process.env.REPLY_WAITER_GRANOLA_CONFIG ?? path.join(os.homedir(), '.config', 'reply-waiter', 'granola.json');

const lowered = list => (Array.isArray(list) ? list.map(item => String(item).toLowerCase()).filter(Boolean) : []);

const expandHome = (folder, home = os.homedir()) => (folder?.startsWith('~/') ? path.join(home, folder.slice(2)) : folder);

const filterOf = (entry, home) => ({
  folder: typeof entry.folder === 'string' && entry.folder ? path.resolve(expandHome(entry.folder, home)) : null,
  titles: lowered(entry.titles),
  people: lowered(entry.people),
  keywords: lowered(entry.keywords),
});

const hasTerms = filter => filter.titles.length + filter.people.length + filter.keywords.length > 0;

export function readConfig(file = configPath(), home = os.homedir()) {
  const config = fs.existsSync(file) ? parsed(fs.readFileSync(file, 'utf8')) : null;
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
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw new Error(`Granola answered ${response.status}`);
  }
  return response.json();
};

export async function newNotes({ key, since, seen, fetchImpl = fetch }) {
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
  const fresh = summaries.filter(note => !note.deleted_at && !seen.includes(note.id));
  const notes = [];
  for (const summary of fresh) {
    notes.push(await granolaGet(`${apiUrl}/notes/${summary.id}`, key, fetchImpl));
  }
  return notes;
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

const readState = () => parsed(fs.existsSync(stateFile()) ? fs.readFileSync(stateFile(), 'utf8') : '') ?? {};

const writeState = state => {
  fs.mkdirSync(stateDir(), { recursive: true });
  fs.writeFileSync(stateFile(), JSON.stringify(state));
};

export async function check({ config, key, state, now = () => new Date().toISOString(), fetchImpl = fetch }) {
  const startedAt = now();
  const since = state.since ?? new Date(Date.parse(startedAt) - 60 * 60 * 1000).toISOString();
  const seen = state.seen ?? [];
  const notes = await newNotes({ key, since, seen, fetchImpl });
  const matches = notes.map(note => noteMatch(note, config)).filter(Boolean);
  return {
    matches,
    state: { since: startedAt, seen: [...seen, ...notes.map(note => note.id)].slice(-500) },
  };
}

export const granolaStore = dir => {
  const sessionsFile = path.join(dir, 'granola-sessions.json');
  return {
    dir,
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
  const own = [];
  const unrouted = [];
  for (const match of matches) {
    const target = targetFor(match, { session, sessions, now });
    if (!target) {
      unrouted.push(match);
    } else if (target !== session) {
      store.pending.add('pending', target, { notes: [noteRef(match)] }, now);
    } else if (mode === 'batch') {
      store.box.add('batch', 'granola', { notes: [noteRef(match)] }, now);
    } else {
      own.push(match);
    }
  }
  recordOff(store.dir, unrouted.map(offEntry), now);
  return [...own, ...store.box.takeDue('batch', 'granola', { now, waitMs }).notes];
}

export const takeHeldMatches = store => store.box.take('batch', 'granola')?.notes ?? [];

export const muteHint = 'Not worth a wake? Run node ~/.claude/hooks/granola-watcher.mjs mute meeting.';

export function wakeWithHint(matches, profile) {
  const message = wakeMessage(matches);
  return message && profile ? `${message}\n${muteHint}` : message;
}

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

if (isMainModule(import.meta.url) && process.argv[2] === 'mute') {
  try {
    process.stdout.write(`${muteKind(process.argv[3] ?? '')}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

if (isMainModule(import.meta.url)) {
  const reporter = errorReporter({ hook: 'granola-watcher' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const config = readConfig();
  const key = process.env.GRANOLA_API_KEY || keychainSecret('reply-waiter-granola');
  if (!config || !key) {
    process.exit(0);
  }
  const input = readHookInput();
  const session = input.session_id ?? 'session';
  const profile = readProfile();
  const store = granolaStore(stateDir());
  fs.mkdirSync(stateDir(), { recursive: true });
  store.saveSessions(touchSession(store.sessions(), session, { at: new Date().toISOString(), cwd: path.resolve(input.cwd ?? process.cwd()) }));
  const held = [...takeHeldMatches(store), ...(store.pending.take('pending', session)?.notes ?? [])];
  if (held.length > 0) {
    wakeSession(wakeWithHint(held, profile));
  }
  const lock = path.join(stateDir(), 'granola-watcher.lock');
  if (!claimLock(lock)) {
    const own = path.join(stateDir(), `granola-session-${safeName(session)}.lock`);
    if (!claimLock(own)) {
      process.exit(0);
    }
    try {
      const giveUpAt = Date.now() + giveUpAfterMs;
      while (Date.now() < giveUpAt) {
        const share = store.pending.take('pending', session);
        if (share) {
          releaseLock(own);
          wakeSession(wakeWithHint(share.notes, profile));
        }
        await pauseFor(15 * 1000);
      }
    } finally {
      releaseLock(own);
    }
    process.exit(0);
  }
  try {
    const giveUpAt = Date.now() + giveUpAfterMs;
    while (Date.now() < giveUpAt) {
      const result = await check({ config, key, state: readState() }).catch(error =>
        reporter.reportOnce(`check:${error.message}`, error, { service: 'granola' }).then(() => null),
      );
      if (result) {
        writeState(result.state);
        const message = wakeWithHint(routeMatches({ matches: result.matches, profile, store, session }), profile);
        if (message) {
          releaseLock(lock);
          wakeSession(message);
        }
      }
      await pauseFor(config.pollSeconds * 1000);
    }
  } finally {
    releaseLock(lock);
  }
}
