import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { check, matchReasons, readConfig, wakeMessage } from '../granola-watcher.mjs';

const note = overrides => ({
  id: 'not_aaaaaaaaaaaaaa',
  title: 'Weekly sync',
  web_url: 'https://notes.granola.ai/d/1',
  attendees: [{ name: 'Madhav', email: 'madhav@example.com' }],
  calendar_event: { event_title: 'Weekly sync', invitees: [{ email: 'madhav@example.com' }], organiser: 'me@example.com' },
  summary_text: 'Discussed the Kearney rollout.',
  ...overrides,
});

const config = { titles: ['kearney'], people: ['brian'], keywords: ['rollout'], pollSeconds: 300 };

test('a config with no filters watches nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'granola-'));
  fs.writeFileSync(path.join(dir, 'empty.json'), JSON.stringify({ titles: [], people: [] }));
  fs.writeFileSync(path.join(dir, 'some.json'), JSON.stringify({ people: ['Brian'] }));

  assert.equal(readConfig(path.join(dir, 'empty.json')), null);
  assert.equal(readConfig(path.join(dir, 'missing.json')), null);
  assert.deepEqual(readConfig(path.join(dir, 'some.json')).people, ['brian']);
});

test('a note matches on its title, its people or its summary, case-insensitively', () => {
  assert.deepEqual(matchReasons(note({ title: 'Kearney kickoff' }), config), ['title has "kearney"', 'mentions "rollout"']);
  assert.deepEqual(matchReasons(note({ attendees: [{ name: 'Brian Lee', email: 'b@example.com' }], summary_text: '' }), config), ['with brian']);
  assert.deepEqual(matchReasons(note({ summary_text: 'Nothing relevant' }), { ...config, keywords: [] }), []);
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
  assert.deepEqual(result.state, { since: '2026-12-05T06:00:00Z', seen: [seenNote.id, fresh.id, quiet.id] });
  assert.match(urls[0], /updated_after=2026-12-05T00%3A00%3A00Z/);
  assert.match(urls[1], /cursor=c2/);
  assert.match(wakeMessage(result.matches), /^Granola: a meeting note matches your filters:\n- Weekly sync \(mentions "rollout"\) https:\/\/notes\.granola\.ai\/d\/1/);
});

test('no matches, no wake', () => {
  assert.equal(wakeMessage([]), null);
});
