import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { check, granolaStore, matchReasons, noteMatch, readConfig, routeMatches, targetFor, wakeMessage } from '../granola-watcher.mjs';
import { digestLines } from '../presets.mjs';

const note = overrides => ({
  id: 'not_aaaaaaaaaaaaaa',
  title: 'Weekly sync',
  web_url: 'https://notes.granola.ai/d/1',
  attendees: [{ name: 'Alex', email: 'alex@example.com' }],
  calendar_event: { event_title: 'Weekly sync', invitees: [{ email: 'alex@example.com' }], organiser: 'me@example.com' },
  summary_text: 'Discussed the Acme rollout.',
  ...overrides,
});

const filter = { folder: null, titles: ['acme'], people: ['sam'], keywords: ['rollout'] };
const config = { filters: [filter], pollSeconds: 300 };

test('a config with no filters watches nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'granola-'));
  fs.writeFileSync(path.join(dir, 'empty.json'), JSON.stringify({ titles: [], people: [] }));
  fs.writeFileSync(path.join(dir, 'some.json'), JSON.stringify({ people: ['Sam'] }));

  assert.equal(readConfig(path.join(dir, 'empty.json')), null);
  assert.equal(readConfig(path.join(dir, 'missing.json')), null);
  assert.deepEqual(readConfig(path.join(dir, 'some.json')).filters, [{ folder: null, titles: [], people: ['sam'], keywords: [] }]);
});

test('a note matches on its title, its people or its summary, case-insensitively', () => {
  assert.deepEqual(matchReasons(note({ title: 'Acme kickoff' }), filter), ['title has "acme"', 'mentions "rollout"']);
  assert.deepEqual(matchReasons(note({ attendees: [{ name: 'Sam Lee', email: 'b@example.com' }], summary_text: '' }), filter), ['with sam']);
  assert.deepEqual(matchReasons(note({ summary_text: 'Nothing relevant' }), { ...filter, keywords: [] }), []);
});

test('check reads only new notes, keeps the matching ones and remembers what it saw', async () => {
  const seenNote = note({ id: 'not_seen0000000000' });
  const fresh = note({ id: 'not_fresh000000000' });
  const quiet = note({ id: 'not_quiet000000000', summary_text: 'Lunch plans', title: 'Lunch' });
  const pages = [
    { notes: [{ id: seenNote.id }, { id: fresh.id }], hasMore: true, cursor: 'c2' },
    { notes: [{ id: quiet.id }, { id: 'not_gone0000000000', deleted_at: '2026-12-05T00:00:00Z' }], hasMore: false, cursor: null },
  ];
  const urls = [];
  const fetchImpl = async url => {
    urls.push(url);
    const id = /notes\/(not_\w+)/.exec(url)?.[1];
    const body = id ? [fresh, quiet].find(item => item.id === id) : pages.shift();
    return { ok: true, json: async () => body };
  };

  const result = await check({
    config,
    key: 'grn_test',
    state: { since: '2026-12-05T00:00:00Z', seen: [seenNote.id] },
    now: () => '2026-12-05T06:00:00Z',
    fetchImpl,
  });

  assert.deepEqual(result.matches.map(match => match.note.id), [fresh.id]);
  assert.deepEqual(result.state, { since: '2026-12-05T06:00:00Z', seen: [seenNote.id, fresh.id], retry: [] });
  assert.match(urls[0], /updated_after=2026-12-05T00%3A00%3A00Z/);
  assert.match(urls[1], /cursor=c2/);
  assert.match(wakeMessage(result.matches), /^Granola: a meeting note matches your filters:\n- Weekly sync \(mentions "rollout"\) https:\/\/notes\.granola\.ai\/d\/1/);
});

test('no matches, no wake', () => {
  assert.equal(wakeMessage([]), null);
});

test('filters can each name a folder, and the old top-level filter still means any session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'granola-'));
  const file = path.join(dir, 'granola.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      people: ['Alex'],
      filters: [
        { folder: '~/code/web', people: ['example.com'] },
        { folder: '/srv/api/', titles: ['Planning'] },
        { folder: '/srv/empty', titles: [] },
      ],
    }),
  );
  assert.deepEqual(readConfig(file, '/home/me').filters, [
    { folder: null, titles: [], people: ['alex'], keywords: [] },
    { folder: '/home/me/code/web', titles: [], people: ['example.com'], keywords: [] },
    { folder: '/srv/api', titles: ['planning'], people: [], keywords: [] },
  ]);
});

const scoped = {
  filters: [
    { folder: '/work/web', titles: [], people: ['example.com'], keywords: [] },
    { folder: '/work/api', titles: ['planning'], people: [], keywords: [] },
  ],
};

test('a note matching only folder filters names those folders; any match without a folder reaches any session', () => {
  assert.deepEqual(noteMatch(note({ title: 'Lunch' }), scoped).folders, ['/work/web']);
  assert.deepEqual(noteMatch(note({ title: 'Planning' }), scoped).folders, ['/work/web', '/work/api']);
  assert.equal(noteMatch(note({ attendees: [], calendar_event: {}, title: 'Lunch' }), scoped), null);
  assert.equal(noteMatch(note({}), { filters: [...scoped.filters, { folder: null, titles: [], people: ['alex'], keywords: [] }] }).folders, null);
});

const live = '2026-12-14T12:00:00Z';
const sessions = {
  here: { seenAt: live, cwd: '/work/web' },
  nested: { seenAt: live, cwd: '/work/api/server' },
  elsewhere: { seenAt: live, cwd: '/home/me/other' },
  look: { seenAt: live, cwd: '/work/web-old' },
};

test('a folder match goes to a session in that folder or below it, never to one outside it', () => {
  const at = { sessions, now: live };
  assert.equal(targetFor({ folders: ['/work/web'] }, { ...at, session: 'here' }), 'here');
  assert.equal(targetFor({ folders: ['/work/api'] }, { ...at, session: 'nested' }), 'nested');
  assert.equal(targetFor({ folders: ['/work/api'] }, { ...at, session: 'elsewhere' }), 'nested');
  assert.equal(targetFor({ folders: ['/work/web'] }, { sessions: { look: sessions.look, elsewhere: sessions.elsewhere }, now: live, session: 'elsewhere' }), null);
  assert.equal(targetFor({ folders: null }, { ...at, session: 'elsewhere' }), 'elsewhere');
});

test('routing hands a folder match to its session, wakes this one for its own, and digests one with no session', () => {
  const store = granolaStore(fs.mkdtempSync(path.join(os.tmpdir(), 'granola-route-')));
  store.saveSessions({ here: sessions.here, elsewhere: sessions.elsewhere });
  const mine = { note: { id: 'n1', title: 'Web sync' }, reasons: ['with example.com'], folders: ['/work/web'] };
  const anyone = { note: { id: 'n2', title: 'All hands' }, reasons: ['with alex'], folders: null };
  const nobody = { note: { id: 'n3', title: 'API planning', web_url: 'https://notes.example.com/d/n3' }, reasons: ['title has "planning"'], folders: ['/work/api'] };
  const woken = routeMatches({ matches: [mine, anyone, nobody], profile: null, store, session: 'elsewhere', now: live });
  assert.deepEqual(woken.map(({ note }) => note.id), ['n2']);
  assert.deepEqual(store.pending.take('pending', 'here').notes.map(({ note }) => note.id), ['n1']);
  assert.equal(store.pending.take('pending', 'elsewhere'), null);
  assert.deepEqual(digestLines(store.dir, { now: live }), ['2026-12-14 off: meeting https://notes.example.com/d/n3 (API planning: title has "planning")']);
});
