import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { granolaStore, muteHint, routeMatches, takeHeldMatches, wakeWithHint } from '../granola-watcher.mjs';
import { digestLines, readProfile } from '../presets.mjs';

const watcherPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../granola-watcher.mjs');

const freshStore = () => granolaStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-granola-')));

const match = (id, title) => ({
  note: { id, title, web_url: `https://notes.example.com/d/${id}`, summary_text: 'long summary text' },
  reasons: ['title has "acme"'],
});

const at = minutes => new Date(Date.parse('2026-12-08T10:00:00Z') + minutes * 60 * 1000).toISOString();

test('with the product preset a matching meeting note wakes the session, with a mute line', () => {
  const store = freshStore();
  const profile = { preset: 'product', overrides: {} };
  const woken = routeMatches({ matches: [match('n1', 'Acme sync')], profile, store, now: at(0) });
  assert.deepEqual(woken.map(({ note }) => note.id), ['n1']);
  const message = wakeWithHint(woken, profile);
  assert.match(message, /^Granola: a meeting note matches your filters:\n- Acme sync/);
  assert.ok(message.endsWith(muteHint));
});

for (const preset of ['engineer', 'designer', 'infra']) {
  test(`with the ${preset} preset a meeting note is switched off and goes into the digest instead`, () => {
    const store = freshStore();
    const woken = routeMatches({ matches: [match('n2', 'Acme planning')], profile: { preset, overrides: {} }, store, now: at(0) });
    assert.deepEqual(woken, []);
    assert.deepEqual(digestLines(store.dir, { now: at(1) }), ['2026-12-08 off: meeting https://notes.example.com/d/n2 (Acme planning: title has "acme")']);
  });
}

test('without a profile every matching note wakes as before, with no mute line', () => {
  const store = freshStore();
  const woken = routeMatches({ matches: [match('n3', 'Acme')], profile: null, store, now: at(0) });
  assert.equal(woken.length, 1);
  assert.doesNotMatch(wakeWithHint(woken, null), /mute/);
  assert.deepEqual(digestLines(store.dir, { now: at(1) }), []);
});

test('a note batched by an override waits for the end of a turn, or 30 minutes', () => {
  const store = freshStore();
  const profile = { preset: 'product', overrides: { meeting: 'batch' } };
  assert.deepEqual(routeMatches({ matches: [match('n4', 'Acme review')], profile, store, now: at(0) }), []);
  assert.deepEqual(routeMatches({ matches: [], profile, store, now: at(20) }), []);
  const due = routeMatches({ matches: [], profile, store, now: at(31) });
  assert.deepEqual(due.map(({ note }) => note), [{ id: 'n4', title: 'Acme review', web_url: 'https://notes.example.com/d/n4' }]);
  routeMatches({ matches: [match('n5', 'Acme retro')], profile, store, now: at(32) });
  assert.deepEqual(takeHeldMatches(store).map(({ note }) => note.id), ['n5']);
  assert.deepEqual(takeHeldMatches(store), []);
});

test('mute meeting switches meeting notes off in the profile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-granola-'));
  const profileFile = path.join(dir, 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({ preset: 'product', overrides: {} }));
  const stdout = await new Promise((resolve, reject) =>
    execFile(process.execPath, [watcherPath, 'mute', 'meeting'], { env: { PATH: path.dirname(process.execPath), HOME: dir, REPLY_WAITER_PROFILE: profileFile } }, (error, out) =>
      error ? reject(error) : resolve(out),
    ),
  );
  assert.equal(stdout, 'muted meeting\n');
  assert.equal(readProfile(profileFile).overrides.meeting, 'off');
});
