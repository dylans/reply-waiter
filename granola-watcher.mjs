#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { keychainSecret } from './reply-waiter.mjs';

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

export function readConfig(file = configPath()) {
  const config = fs.existsSync(file) ? parsed(fs.readFileSync(file, 'utf8')) : null;
  if (!config) {
    return null;
  }
  const filters = {
    titles: lowered(config.titles),
    people: lowered(config.people),
    keywords: lowered(config.keywords),
  };
  if (Object.values(filters).every(list => list.length === 0)) {
    return null;
  }
  return { ...filters, pollSeconds: config.pollSeconds ?? defaultPollSeconds };
}

const peopleOf = note => [
  ...(note.attendees ?? []).flatMap(person => [person.name, person.email]),
  ...(note.calendar_event?.invitees ?? []).map(person => person.email),
  note.calendar_event?.organiser,
];

export function matchReasons(note, config) {
  const title = `${note.title ?? ''} ${note.calendar_event?.event_title ?? ''}`.toLowerCase();
  const people = peopleOf(note).filter(Boolean).map(person => String(person).toLowerCase());
  const text = `${title} ${note.summary_text ?? ''}`.toLowerCase();
  return [
    ...config.titles.filter(title_ => title.includes(title_)).map(match => `title has "${match}"`),
    ...config.people.filter(person => people.some(attendee => attendee.includes(person))).map(match => `with ${match}`),
    ...config.keywords.filter(keyword => text.includes(keyword)).map(match => `mentions "${match}"`),
  ];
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
  const matches = notes
    .map(note => ({ note, reasons: matchReasons(note, config) }))
    .filter(({ reasons }) => reasons.length > 0);
  return {
    matches,
    state: { since: startedAt, seen: [...seen, ...notes.map(note => note.id)].slice(-500) },
  };
}

const isRunning = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const claim = lock => {
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    const holder = Number(fs.readFileSync(lock, 'utf8'));
    if (holder && holder !== process.pid && isRunning(holder)) {
      return false;
    }
    fs.writeFileSync(lock, String(process.pid));
    return true;
  }
};

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = readConfig();
  const key = process.env.GRANOLA_API_KEY || keychainSecret('reply-waiter-granola');
  if (!config || !key) {
    process.exit(0);
  }
  const lock = path.join(stateDir(), 'granola-watcher.lock');
  if (!claim(lock)) {
    process.exit(0);
  }
  try {
    const giveUpAt = Date.now() + giveUpAfterMs;
    while (Date.now() < giveUpAt) {
      const result = await check({ config, key, state: readState() }).catch(() => null);
      if (result) {
        writeState(result.state);
        const message = wakeMessage(result.matches);
        if (message) {
          fs.rmSync(lock, { force: true });
          process.stderr.write(`${message}\n`);
          process.exit(2);
        }
      }
      await pauseFor(config.pollSeconds * 1000);
    }
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
