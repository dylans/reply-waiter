import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { deliver, muteLine, readConfig } from '../github-watcher.mjs';
import { routingStore } from '../github-routing.mjs';
import { digestLines, modeFor, muteKind, readProfile, runSetup } from '../presets.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'presets-'));

const table = {
  feedback: { engineer: 'wake', product: 'off', designer: 'off', infra: 'wake' },
  attention: { engineer: 'wake', product: 'off', designer: 'off', infra: 'wake' },
  review: { engineer: 'wake', product: 'off', designer: 'batch', infra: 'wake' },
  reply: { engineer: 'wake', product: 'wake', designer: 'wake', infra: 'wake' },
  comment: { engineer: 'batch', product: 'wake', designer: 'batch', infra: 'batch' },
  closed: { engineer: 'off', product: 'wake', designer: 'batch', infra: 'off' },
  green: { engineer: 'wake', product: 'off', designer: 'off', infra: 'wake' },
  thread: { engineer: 'batch', product: 'off', designer: 'batch', infra: 'batch' },
  edited: { engineer: 'batch', product: 'off', designer: 'off', infra: 'batch' },
  figma: { engineer: 'off', product: 'batch', designer: 'wake', infra: 'off' },
  meeting: { engineer: 'off', product: 'wake', designer: 'off', infra: 'off' },
  deploy: { engineer: 'batch', product: 'off', designer: 'off', infra: 'wake' },
  issue: { engineer: 'wake', product: 'off', designer: 'off', infra: 'wake' },
  opened: { engineer: 'wake', product: 'off', designer: 'batch', infra: 'wake' },
};

const pull = (number, author) => ({ number, title: `PR ${number}`, user: { login: author }, head: { sha: `h${number}`, ref: `b${number}` } });

const noEvents = () => ({ feedback: [], toReview: [], attention: [], closed: [] });

const scripted = answers => {
  const asked = [];
  return {
    asked,
    ask: async question => {
      asked.push(question);
      return answers.shift() ?? '';
    },
  };
};

test('each preset maps every event kind as the role table says', () => {
  for (const [kind, byPreset] of Object.entries(table)) {
    for (const [preset, mode] of Object.entries(byPreset)) {
      assert.equal(modeFor({ preset, overrides: {} }, kind), mode, `${preset} ${kind}`);
    }
  }
});

test('an override wins over the preset, and no profile leaves every kind to today', () => {
  assert.equal(modeFor({ preset: 'engineer', overrides: { closed: 'batch' } }, 'closed'), 'batch');
  assert.equal(modeFor({ preset: null, overrides: { review: 'off' } }, 'review'), 'off');
  assert.equal(modeFor({ preset: null, overrides: {} }, 'feedback'), undefined);
  assert.equal(modeFor(null, 'feedback'), undefined);
});

test('setup asks the preset and the four questions, then writes a profile from the answers', async () => {
  const file = path.join(scratch(), 'profile.json');
  const { ask, asked } = scripted(['engineer', 'acme/app, acme/site', 'sam, ana', 'closed', 'batch']);

  const profile = await runSetup(ask, file);

  assert.equal(asked.length, 5);
  assert.deepEqual(readProfile(file), profile);
  assert.deepEqual(profile, {
    preset: 'engineer',
    overrides: { closed: 'wake', review: 'batch', opened: 'batch' },
    repos: ['acme/app', 'acme/site'],
    reviewAuthors: ['sam', 'ana'],
  });
});

test('setup turns reviews off for nobody, and moves batched kinds to wake for now', async () => {
  const file = path.join(scratch(), 'profile.json');
  const { ask } = scripted(['product', '', 'nobody', 'none', 'now']);
  assert.deepEqual(await runSetup(ask, file), { preset: 'product', overrides: { review: 'off', figma: 'wake' } });
  await assert.rejects(runSetup(scripted(['manager']).ask, file), /Unknown preset/);
});

test('mute switches one kind off, says so, and creates a profile when there is none', () => {
  const file = path.join(scratch(), 'profile.json');
  assert.equal(muteKind('closed', file), 'muted closed');
  assert.deepEqual(readProfile(file), { preset: null, overrides: { closed: 'off' } });
  fs.writeFileSync(file, JSON.stringify({ preset: 'infra', overrides: { review: 'batch' } }));
  muteKind('feedback', file);
  assert.deepEqual(readProfile(file).overrides, { review: 'batch', feedback: 'off' });
  assert.throws(() => muteKind('everything', file), /Unknown event kind/);
});

test('an event set to off never wakes, and the digest still lists it', () => {
  const store = routingStore(scratch());
  const result = {
    ...noEvents(),
    feedback: [{ repo: 'acme/app', pull: pull(6, 'me'), items: [{ user: { login: 'sam' }, state: 'APPROVED' }] }],
    closed: [{ repo: 'acme/app', pull: pull(5, 'me'), merged: true }],
    readinessDigest: [{ kind: 'readiness', key: 'acme/app#6', summary: 'needs: green checks' }],
  };

  const own = deliver({ result, store, session: 'a', scope: true, now: '2026-12-08T10:00:00Z', profile: { preset: 'engineer', overrides: {} } });

  assert.deepEqual(own.feedback.map(({ pull: { number } }) => number), [6]);
  assert.deepEqual(own.closed, []);
  assert.equal(store.takeBatch('a'), null);
  assert.deepEqual(digestLines(store.dir, { now: '2026-12-08T12:00:00Z' }), [
    '2026-12-08 readiness: acme/app#6 (needs: green checks)',
    '2026-12-08 off: closed acme/app#5 (merged)',
  ]);
});

test('a review from someone outside the reviewed authors is off and goes to the digest', () => {
  const store = routingStore(scratch());
  const result = {
    ...noEvents(),
    toReview: [
      { repo: 'acme/app', pull: pull(7, 'sam'), reason: 'new' },
      { repo: 'acme/app', pull: pull(8, 'zed'), reason: 'new' },
    ],
  };
  const profile = { preset: 'engineer', overrides: {}, reviewAuthors: ['sam'] };

  const own = deliver({ result, store, session: 'a', scope: false, now: '2026-12-08T10:00:00Z', profile });

  assert.deepEqual(own.toReview.map(({ pull: { number } }) => number), [7]);
  assert.deepEqual(digestLines(store.dir, { now: '2026-12-08T11:00:00Z' }), ['2026-12-08 off: review acme/app#8 (by zed, new)']);
});

test('with no profile, delivery and config stay exactly as before', () => {
  const store = routingStore(scratch());
  const result = {
    ...noEvents(),
    feedback: [{ repo: 'acme/app', pull: pull(6, 'me'), items: [{ user: { login: 'sam' }, state: 'APPROVED' }] }],
    closed: [{ repo: 'acme/app', pull: pull(5, 'me'), merged: true }],
    toReview: [{ repo: 'acme/app', pull: pull(8, 'zed'), reason: 'new' }],
  };

  const own = deliver({ result, store, session: 'a', scope: true, now: '2026-12-08T10:00:00Z' });

  assert.deepEqual(own.feedback.map(({ pull: { number } }) => number), [6]);
  assert.deepEqual(own.toReview.map(({ pull: { number } }) => number), [8]);
  assert.deepEqual(store.takeBatch('a').closed.map(({ pull: { number } }) => number), [5]);
  assert.deepEqual(digestLines(store.dir), []);
  const config = path.join(scratch(), 'github.json');
  assert.equal(readConfig(config), null);
  assert.deepEqual(readConfig(config, { preset: 'engineer', repos: ['acme/app'] }).repos, ['acme/app']);
});

test('the mute line names the kinds that woke the session', () => {
  assert.equal(
    muteLine({ ...noEvents(), feedback: [{}], toReview: [{}], notices: [] }),
    'Not worth a wake? Run node ~/.claude/hooks/github-watcher.mjs mute feedback (or review).',
  );
  assert.equal(muteLine({ ...noEvents(), notices: [{}] }), null);
});
