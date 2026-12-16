import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  claimItem,
  expireClaims,
  handOff,
  isLive,
  insideFolder,
  isOverdue,
  mailbox,
  overdueItems,
  stateFiles,
  touchSession,
} from '../index.mjs';

const run = promisify(execFile);
const freshBox = () =>
  mailbox({ files: stateFiles({ dir: fs.mkdtempSync(path.join(os.tmpdir(), 'wake-engine-')), pattern: 'box-{kind}-{id}.json' }), fields: ['items', 'notes'] });

const at = minutes => new Date(Date.parse('2026-12-08T10:00:00Z') + minutes * 60 * 1000).toISOString();

test('a mailbox stamps what it queues, and taking it empties the box', () => {
  const box = freshBox();
  box.add('pending', 'b', { items: [{ id: 1 }] }, at(0));
  box.add('pending', 'b', { notes: [{ id: 2, queuedAt: at(-5) }] }, at(1));
  assert.deepEqual(box.take('pending', 'b'), { items: [{ id: 1, queuedAt: at(0) }], notes: [{ id: 2, queuedAt: at(-5) }] });
  assert.equal(box.take('pending', 'b'), null);
  box.add('pending', 'b', box.empty(), at(2));
  assert.equal(box.take('pending', 'b'), null);
});

test('another session takes over only what was left unread past the timer, or left by a session that is not live', () => {
  const box = freshBox();
  box.add('pending', 'b', { items: [{ id: 'old' }] }, at(0));
  box.add('pending', 'b', { items: [{ id: 'new' }] }, at(25));
  box.add('pending', 'gone', { items: [{ id: 'fresh' }] }, at(25));
  box.add('pending', 'a', { items: [{ id: 'mine' }] }, at(0));
  const live = session => session !== 'gone';
  const taken = box.takeUnread({ except: 'a', now: at(31), isLive: live });
  assert.deepEqual(taken.items.map(item => item.id).sort(), ['fresh', 'old']);
  assert.deepEqual(box.peek('pending', 'b').items.map(item => item.id), ['new']);
  assert.deepEqual(box.peek('pending', 'a').items.map(item => item.id), ['mine']);
});

test('with a decider, an entry another session already decided is dropped, not delivered twice', () => {
  const box = freshBox();
  box.add('pending', 'b', { items: [{ id: 'x' }, { id: 'y' }] }, at(0));
  const decided = new Set(['x']);
  const taken = box.takeUnread({ except: 'a', now: at(40), decide: entry => !decided.has(entry.id) });
  assert.deepEqual(taken.items.map(item => item.id), ['y']);
  assert.equal(box.take('pending', 'b'), null);
});

test('takeDue releases what waited longer than the timer and keeps the rest', () => {
  const box = freshBox();
  box.add('batch', 'a', { items: [{ id: 'early' }] }, at(0));
  box.add('batch', 'a', { items: [{ id: 'late' }] }, at(20));
  assert.deepEqual(box.takeDue('batch', 'a', { now: at(31) }).items.map(item => item.id), ['early']);
  assert.deepEqual(box.peek('batch', 'a').items.map(item => item.id), ['late']);
});

test('a claim carries its details forward and names the session it displaced', () => {
  const first = claimItem({}, 'doc-1', { session: 'a', at: at(0), branch: 'feat' });
  assert.deepEqual(first, { claims: { 'doc-1': { session: 'a', branch: 'feat', at: at(0) } }, displaced: null });
  const second = claimItem(first.claims, 'doc-1', { session: 'b', at: at(1), branch: undefined });
  assert.deepEqual(second.claims['doc-1'], { session: 'b', branch: 'feat', at: at(1) });
  assert.equal(second.displaced, 'a');
  assert.equal(claimItem(second.claims, 'doc-1', { session: 'b', at: at(2) }).displaced, null);
});

test('a hand-off moves only the matching claims of other sessions and lists where they came from', () => {
  const claims = { 'r#1': { session: 'a', branch: 'x' }, 'r#2': { session: 'b', branch: 'x' }, 'r#3': { session: 'a', branch: 'y' } };
  const { claims: next, moved } = handOff(claims, { session: 'b', at: at(5), matches: (_, claim) => claim.branch === 'x' });
  assert.deepEqual(moved, [{ key: 'r#1', from: 'a' }]);
  assert.deepEqual(next['r#1'], { session: 'b', branch: 'x', at: at(5) });
  assert.deepEqual(next['r#3'], claims['r#3']);
});

test('claims expire when their item closes or their session stops being live', () => {
  const sessions = touchSession({}, 'a', { at: at(0) });
  const claims = { one: { session: 'a', at: at(0) }, two: { session: 'a', at: at(0) }, three: { session: 'z', at: at(-2000) } };
  const kept = expireClaims(claims, { closedKeys: ['two'], isLive: claim => isLive(sessions, claim.session, at(10), claim.at) });
  assert.deepEqual(Object.keys(kept), ['one']);
});

test('touching a session keeps fields it was not given and records when it was seen', () => {
  const once = touchSession({}, 's', { at: at(0), repo: 'acme/app', branch: 'main' });
  const twice = touchSession(once, 's', { at: at(3), branch: undefined });
  assert.deepEqual(twice.s, { seenAt: at(3), repo: 'acme/app', branch: 'main' });
  assert.equal(isLive(twice, 's', at(60 * 24)), true);
  assert.equal(isLive(twice, 's', at(60 * 24 + 4)), false);
  assert.equal(isLive({}, 'nobody', at(0), at(-10)), true);
});

test('the takeover timer is due at the threshold and skips items already decided', () => {
  const now = Date.parse(at(30));
  assert.equal(isOverdue(at(0), now), true);
  assert.equal(isOverdue(at(1), now), false);
  assert.equal(isOverdue(undefined, now), false);
  const items = [
    { id: 1, assignedAt: at(0) },
    { id: 2, assignedAt: at(0), decided: true },
    { id: 3, assignedAt: at(10) },
  ];
  assert.deepEqual(
    overdueItems(items, now, { at: item => item.assignedAt, done: item => item.decided }).map(item => item.id),
    [1],
  );
});

test('folder matching includes descendants of the filesystem root and excludes sibling prefixes', () => {
  const root = path.parse(process.cwd()).root;
  const project = path.join(root, 'app');
  assert.equal(insideFolder(project, root), true);
  assert.equal(insideFolder(project, project), true);
  assert.equal(insideFolder(path.join(root, 'application'), project), false);
  assert.equal(insideFolder(path.join(project, '..', 'elsewhere'), project), false);
});

test('concurrent additions and competing mailbox readers deliver each item once', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailbox-workers-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const worker = command => run(process.execPath, ['--input-type=module', '-e', [
    "import { mailbox, stateFiles } from './index.mjs';",
    "const files = stateFiles({ dir: process.argv[1], pattern: 'box-{kind}-{id}.json' });",
    'const box = mailbox({ files });',
    command,
  ].join('\n'), dir], { cwd: path.resolve(import.meta.dirname, '..') });
  await Promise.all(['a', 'b'].map(source => worker(
    "for (let n = 0; n < 30; n++) box.add('pending', 'owner', { items: [{ id: '" + source + "' + n }] });",
  )));
  const reads = await Promise.all(['a', 'b'].map(() => worker("console.log(JSON.stringify(box.take('pending', 'owner')?.items ?? []));")));
  const ids = reads.flatMap(({ stdout }) => JSON.parse(stdout)).map(item => item.id);
  assert.equal(ids.length, 60);
  assert.equal(new Set(ids).size, 60);
});

test('a session leaves unread entries outside its selection for the next eligible session', () => {
  const box = freshBox();
  box.add('pending', 'gone', { items: [{ id: 'branch' }, { id: 'reply' }] }, at(0));
  const taken = box.takeUnread({ except: 'a', now: at(40), accepts: item => item.id === 'branch' });
  assert.deepEqual(taken.items.map(item => item.id), ['branch']);
  assert.deepEqual(box.takeUnread({ except: 'b', now: at(41) }).items.map(item => item.id), ['reply']);
});
