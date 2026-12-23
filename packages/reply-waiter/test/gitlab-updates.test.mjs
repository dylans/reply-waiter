import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digestLines, readProfile } from '../presets.mjs';
import { gitlabActivity, gitlabDiscussions, gitlabEvents, postedComment, runThreadHook } from '../reply-waiter.mjs';
import { markSeen, threadStore } from '../thread-routing.mjs';

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');

const mergeNote = 'https://gitlab.com/acme/widgets/-/merge_requests/12#note_501';
const issueNote = 'https://gitlab.com/acme/widgets/-/issues/7#note_88';

const glabNote = url => ({
  session_id: 'a',
  tool_name: 'Bash',
  tool_input: { command: 'glab mr note 12 -m "Ready?"' },
  tool_response: { stdout: `${url}\n` },
});

const json = body => ({ ok: true, status: 200, json: async () => body, headers: { get: () => '' } });

const discussions = [
  {
    id: 'd-ours',
    notes: [
      { id: 501, body: 'Ready?', created_at: '2026-12-08T10:00:00Z', author: { name: 'Agent' }, resolvable: true, resolved: true, resolved_by: { name: 'Sam' } },
    ],
  },
  {
    id: 'd-other',
    notes: [
      { id: 610, body: 'Rename this', created_at: '2026-12-08T09:00:00Z', author: { name: 'Sam' }, resolvable: true, resolved: true },
      { id: 611, body: 'Done', created_at: '2026-12-08T09:30:00Z', author: { name: 'Agent' }, resolvable: true, resolved: false },
    ],
  },
  { id: 'd-plain', notes: [{ id: 700, body: 'Nice', created_at: '2026-12-08T09:40:00Z', author: { name: 'Jo' } }] },
];

test('discussions carry whether each resolvable thread is resolved, and by whom, from the same call as the replies', async () => {
  const thread = postedComment(glabNote(mergeNote));
  const calls = [];
  const { replies, discussions: found } = await gitlabDiscussions(thread, 'token', async url => {
    calls.push(url);
    return json(discussions);
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(replies.map(reply => reply.id), ['501', '610', '611', '700']);
  assert.deepEqual(found, [
    { id: 'd-ours', ours: true, resolved: true, resolvedBy: 'Sam' },
    { id: 'd-other', ours: false, resolved: false, resolvedBy: null },
  ]);
});

test('for a merge request the activity also reads its head pipeline and whether it is yours; an issue needs no extra call', async () => {
  const thread = postedComment(glabNote(mergeNote));
  const calls = [];
  const fetchImpl = async url => {
    calls.push(new URL(url).pathname);
    if (url.includes('/discussions')) {
      return json(discussions);
    }
    if (url.endsWith('/api/v4/user')) {
      return json({ username: 'agent' });
    }
    return json({ sha: 'h1', author: { username: 'agent' }, head_pipeline: { sha: 'h1', status: 'running' } });
  };
  const activity = await gitlabActivity(thread, 'token-activity', fetchImpl);
  assert.equal(activity.own, true);
  assert.deepEqual(activity.pipeline, { head: 'h1', status: 'running' });
  assert.deepEqual(calls, ['/api/v4/projects/acme%2Fwidgets/merge_requests/12/discussions', '/api/v4/user', '/api/v4/projects/acme%2Fwidgets/merge_requests/12']);
  await gitlabActivity(thread, 'token-activity', fetchImpl);
  assert.equal(calls.filter(call => call === '/api/v4/user').length, 1);

  const issue = postedComment(glabNote(issueNote));
  const issueCalls = [];
  const issueActivity = await gitlabActivity(issue, 'token-activity', async url => {
    issueCalls.push(url);
    return json([]);
  });
  assert.equal(issueCalls.length, 1);
  assert.equal(issueActivity.pipeline, null);

  const failing = await gitlabActivity(thread, 'token-other', async url =>
    url.includes('/discussions') ? json(discussions) : { ok: false, status: 403, json: async () => ({}) },
  );
  assert.equal(failing.replies.length, 4);
  assert.equal(failing.own, false);
});

const activity = ({ status = 'success', head = 'h1', own = true, resolved = {} } = {}) => ({
  replies: [],
  own,
  pipeline: { head, status },
  discussions: [
    { id: 'd-ours', ours: true, resolved: resolved['d-ours'] ?? false, resolvedBy: 'Sam' },
    { id: 'd-other', ours: false, resolved: resolved['d-other'] ?? false, resolvedBy: null },
  ],
});

test('a pipeline turning green after a failed or pending one is reported once per head', () => {
  let ci = null;
  const step = status => {
    const found = gitlabEvents({ activity: activity({ status }), seenDiscussions: {}, ciSeen: ci });
    ci = found.ci;
    return found.events.map(event => event.kind);
  };
  assert.deepEqual(step('failed'), []);
  assert.deepEqual(step('success'), ['green']);
  assert.deepEqual(step('success'), []);
  ci = null;
  assert.deepEqual(step('running'), []);
  assert.deepEqual(step('success'), ['green']);
  ci = null;
  assert.deepEqual(step('success'), []);
  const moved = gitlabEvents({ activity: activity({ head: 'h2', status: 'success' }), seenDiscussions: {}, ciSeen: { head: 'h1', hadProblem: true, reported: false } });
  assert.deepEqual(moved.events, []);
  const notMine = gitlabEvents({ activity: activity({ own: false, status: 'success' }), seenDiscussions: {}, ciSeen: { head: 'h1', hadProblem: true, reported: false } });
  assert.deepEqual(notMine.events, []);
});

test('discussions resolved or unresolved since the last look are reported: all of them on your merge request, only yours on others', () => {
  const first = gitlabEvents({ activity: activity(), seenDiscussions: undefined, ciSeen: null });
  assert.deepEqual(first.events, []);
  assert.deepEqual(first.discussions, { 'd-ours': false, 'd-other': false });
  const later = gitlabEvents({ activity: activity({ resolved: { 'd-ours': true, 'd-other': true } }), seenDiscussions: first.discussions, ciSeen: null });
  assert.deepEqual(later.events.map(event => event.text), ['a discussion was resolved by Sam', 'a discussion was resolved']);
  const reopened = gitlabEvents({ activity: activity({ resolved: { 'd-other': false } }), seenDiscussions: later.discussions, ciSeen: null });
  assert.deepEqual(reopened.events.map(event => event.text), ['a discussion was unresolved', 'a discussion was unresolved']);
  const others = gitlabEvents({ activity: activity({ own: false, resolved: { 'd-ours': true, 'd-other': true } }), seenDiscussions: first.discussions, ciSeen: null });
  assert.deepEqual(others.events.map(event => event.id), ['thread:d-ours:resolved']);
});

const clockFrom = start => {
  let time = start;
  return { now: () => time, pause: async ms => (time += ms) };
};

const sequence = steps => {
  let index = 0;
  return async () => steps[Math.min(index++, steps.length - 1)];
};

const freshStore = () => threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-gitlab-')));

const personReply = (thread, id, body) => ({ id, body, createdAt: new Date(Date.parse(thread.postedAt) + 60 * 1000).toISOString(), author: 'Sam', byApp: false, inThread: true });

test('without a profile a green pipeline wakes the session, the merge request stays watched, and the same head never wakes again', async () => {
  const store = freshStore();
  const thread = postedComment(glabNote(mergeNote));
  const clock = clockFrom(Date.parse('2026-12-08T10:01:00Z'));
  const base = { session: 'a', store, now: clock.now, pause: clock.pause, credentialFor: () => 'token', agentCommentIds: () => [] };
  markSeen(store, 'a', clock.now());
  const woken = await runThreadHook({ ...base, thread, fetchActivity: sequence([activity({ status: 'running' }), activity({ status: 'success' })]) });
  assert.equal(woken.message, 'GitLab: changes on what you commented on:\n- https://gitlab.com/acme/widgets/-/merge_requests/12: the pipeline passed after a failing or pending run\nCarry on with anything they change.');
  assert.equal(fs.existsSync(store.json.fileFor('watch', 'a-gitlab-501')), true);
  assert.equal(fs.existsSync(store.locks.fileFor('wait', 'a-gitlab-501')), false);
  markSeen(store, 'a', clock.now());
  markSeen(store, 'b', clock.now());
  const tooSoon = await runThreadHook({ ...base, session: 'b', fetchActivity: async () => assert.fail('adopted while its session was still around') });
  assert.equal(tooSoon, null);
  clock.pause(31 * 60 * 1000);
  markSeen(store, 'b', clock.now());
  let polls = 0;
  const again = await runThreadHook({
    ...base,
    session: 'b',
    fetchActivity: async () => {
      polls += 1;
      return polls < 3 ? activity({ status: 'success' }) : { ...activity({ status: 'success' }), replies: [personReply(thread, '900', 'Merging')] };
    },
  });
  assert.match(again.message, /^GitLab: Sam replied to your comment on .*merge_requests\/12, in a thread that a session which has ended/);
  assert.equal(polls, 3);
});

test('a resolved discussion waits for the end of the turn by default, or 30 minutes', async () => {
  const store = freshStore();
  const thread = postedComment(glabNote(mergeNote));
  const clock = clockFrom(Date.parse('2026-12-08T10:01:00Z'));
  const base = { session: 'a', store, now: clock.now, pause: clock.pause, credentialFor: () => 'token', agentCommentIds: () => [] };
  let polls = 0;
  const outcome = await runThreadHook({
    ...base,
    thread,
    fetchActivity: async () => {
      polls += 1;
      return activity({ status: 'manual', resolved: { 'd-ours': polls > 1 } });
    },
  });
  assert.equal(outcome.message, 'GitLab: changes on what you commented on:\n- https://gitlab.com/acme/widgets/-/merge_requests/12: a discussion was resolved by Sam\nCarry on with anything they change.');
  assert.ok(polls > 50, 'held for about 30 minutes of checks');

  const turnStore = freshStore();
  const turnClock = clockFrom(Date.parse('2026-12-08T10:01:00Z'));
  let turnPolls = 0;
  let stopped = false;
  const turnBase = { session: 'a', store: turnStore, now: turnClock.now, credentialFor: () => 'token', agentCommentIds: () => [] };
  const held = await runThreadHook({
    ...turnBase,
    thread,
    pause: async ms => {
      if (turnPolls >= 3 && !stopped) {
        stopped = true;
        throw new Error('the session ended its turn');
      }
      return turnClock.pause(ms);
    },
    fetchActivity: async () => {
      turnPolls += 1;
      return activity({ status: 'manual', resolved: { 'd-ours': turnPolls > 1 } });
    },
  }).catch(error => error.message);
  assert.equal(held, 'the session ended its turn');
  const atTurnEnd = await runThreadHook({
    ...turnBase,
    endOfTurn: true,
    pause: async () => assert.fail('waited instead of delivering at the end of the turn'),
    fetchActivity: async () => assert.fail('polled'),
  });
  assert.match(atTurnEnd.message, /a discussion was resolved by Sam/);
});

test('a session that takes over a merge request continues from the discussions its owner last saw', async () => {
  const store = freshStore();
  const thread = postedComment(glabNote(mergeNote));
  const clock = clockFrom(Date.parse('2026-12-08T10:01:00Z'));
  const stopAfter = limit => {
    let pauses = 0;
    return async ms => {
      pauses += 1;
      if (pauses > limit) {
        throw new Error('ended');
      }
      return clock.pause(ms);
    };
  };
  const base = { store, now: clock.now, credentialFor: () => 'token', agentCommentIds: () => [] };
  markSeen(store, 'a', clock.now());
  const first = await runThreadHook({ ...base, session: 'a', thread, pause: stopAfter(1), fetchActivity: async () => activity({ status: 'manual' }) }).catch(error => error.message);
  assert.equal(first, 'ended');
  assert.deepEqual(store.json.readJson('watch', 'a-gitlab-501').discussions, { 'd-ours': false, 'd-other': false });
  clock.pause(31 * 60 * 1000);
  markSeen(store, 'b', clock.now());
  const second = await runThreadHook({ ...base, session: 'b', pause: stopAfter(1), fetchActivity: async () => activity({ status: 'manual', resolved: { 'd-ours': true } }) }).catch(error => error.message);
  assert.equal(second, 'ended');
  assert.deepEqual(store.box.peek('thread-batch', 'b').events.map(entry => entry.reply.body), ['a discussion was resolved by Sam']);
});

test('a green pipeline another session already reported for this head wakes no one else', async () => {
  const store = freshStore();
  const thread = postedComment(glabNote(mergeNote));
  const clock = clockFrom(Date.parse('2026-12-08T10:01:00Z'));
  assert.equal(store.markers.claimOnce('decider', 'gitlab-green-https://gitlab.com/acme/widgets!12-h1'), true);
  markSeen(store, 'a', clock.now());
  let polls = 0;
  const outcome = await runThreadHook({
    session: 'a',
    thread,
    store,
    now: clock.now,
    pause: clock.pause,
    credentialFor: () => 'token',
    agentCommentIds: () => [],
    fetchActivity: async () => {
      polls += 1;
      return polls === 1 ? activity({ status: 'failed' }) : polls < 4 ? activity({ status: 'success' }) : { ...activity({ status: 'success' }), replies: [personReply(thread, '902', 'Shipped')] };
    },
  });
  assert.match(outcome.message, /^GitLab: Sam replied to your comment/);
});

test('the Stop hook delivers what this session held for the end of its turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-gitlab-'));
  const store = threadStore(dir);
  const thread = postedComment(glabNote(mergeNote));
  store.box.add('thread-batch', 'a', { events: [{ id: 'gitlab:501:thread:d-ours:resolved:a', thread, reply: { id: 'thread:d-ours:resolved', kind: 'thread', author: 'GitLab', body: 'a discussion was resolved by Sam' }, owner: 'a' }] });
  const run = event =>
    new Promise(resolve => {
      const child = execFile(process.execPath, [hookPath], { env: { PATH: path.dirname(process.execPath), HOME: dir, REPLY_WAITER_STATE_DIR: dir, REPLY_WAITER_PROFILE: path.join(dir, 'none.json') } }, (error, stdout, stderr) =>
        resolve({ code: error ? error.code : 0, stderr }),
      );
      child.stdin.end(JSON.stringify({ session_id: 'a', ...event }));
    });
  const midTurn = await run({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_response: { stdout: '' } });
  assert.equal(midTurn.code, 0);
  const atStop = await run({ hook_event_name: 'Stop' });
  assert.equal(atStop.code, 2);
  assert.match(atStop.stderr, /merge_requests\/12: a discussion was resolved by Sam/);
});

test('presets decide: product sends both events to the digest, engineer wakes on green with a mute line and batches threads', async () => {
  const thread = postedComment(glabNote(mergeNote));
  const run = async preset => {
    const store = freshStore();
    const clock = clockFrom(Date.parse('2026-12-08T10:01:00Z'));
    let polls = 0;
    const outcome = await runThreadHook({
      session: 'a',
      thread,
      store,
      now: clock.now,
      pause: async ms => {
        assert.ok(polls < 10, 'kept polling');
        return clock.pause(ms);
      },
      credentialFor: () => 'token',
      agentCommentIds: () => [],
      profile: { preset, overrides: {} },
      fetchActivity: async () => {
        polls += 1;
        if (polls === 1) {
          return activity({ status: 'failed' });
        }
        if (polls < 5) {
          return activity({ status: 'success', resolved: { 'd-other': true } });
        }
        return { ...activity({ status: 'success', resolved: { 'd-other': true } }), replies: [personReply(thread, '901', 'Thanks')] };
      },
    });
    return { store, outcome };
  };
  const product = await run('product');
  assert.match(product.outcome.message, /^GitLab: Sam replied to your comment/);
  assert.deepEqual(digestLines(product.store.dir, { now: '2026-12-08T12:00:00Z' }), [
    '2026-12-08 off: thread https://gitlab.com/acme/widgets/-/merge_requests/12 (a discussion was resolved); green https://gitlab.com/acme/widgets/-/merge_requests/12 (the pipeline passed after a failing or pending run)',
  ]);
  const engineer = await run('engineer');
  assert.match(engineer.outcome.message, /the pipeline passed after a failing or pending run\nCarry on with anything they change\.\nNot worth a wake\? Run node ~\/\.claude\/hooks\/reply-waiter\.mjs mute green\.$/);
  assert.deepEqual(engineer.store.box.peek('thread-batch', 'a').events.map(entry => entry.reply.body), ['a discussion was resolved']);
});

test('reply-waiter.mjs mute switches one kind off in the profile', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-gitlab-'));
  const profileFile = path.join(dir, 'profile.json');
  const stdout = await new Promise((resolve, reject) =>
    execFile(process.execPath, [hookPath, 'mute', 'green'], { env: { PATH: path.dirname(process.execPath), HOME: dir, REPLY_WAITER_PROFILE: profileFile } }, (error, out) =>
      error ? reject(error) : resolve(out),
    ),
  );
  assert.equal(stdout, 'muted green\n');
  assert.equal(readProfile(profileFile).overrides.green, 'off');
});
