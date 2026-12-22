import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { amadanActivity, amadanCredential, amadanEvents, amadanPost, runAmadan } from '../amadan-source.mjs';
import { digestLines } from '../presets.mjs';
import { firstReply, missingKeyNotice, postedComment, runThreadHook, serviceCredential } from '../reply-waiter.mjs';
import { markSeen, threadStore } from '../thread-routing.mjs';

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');
const postedAtMs = Date.parse('2026-12-14T10:00:00Z');
const seconds = offset => Math.floor((postedAtMs + offset * 1000) / 1000);
const lookup = { hub: () => 'https://git.example.com', repo: () => 'acme/widgets' };

const bash = (command, stdout, session = 'a') => ({
  session_id: session,
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout, stderr: '' },
});

const discussionThread = () =>
  amadanPost({ command: 'amadan discuss reply acme/widgets 7 -summary "Fixed in 3f2a"', output: { stdout: 'Replied to discussion 7.\n' }, session: 'a', now: postedAtMs + 5000, lookup });

const branchThread = () =>
  amadanPost({ command: 'amadan branch review-request acme/widgets fix-login -reviewer sam@example.com', output: 'Review 12 requested on fix-login from sam@example.com.\n', session: 'a', now: postedAtMs + 5000, lookup });

const ours = { session: 'a', harness: 'claude-code/2.1.251', host: 'laptop' };
const otherSession = { session: 'b', harness: 'codex/1.0', host: 'ci-box' };

const recorded = {
  show7: {
    discussion: { id: 7, title: 'Login fails on Safari', state: 'open', author: 'sam@example.com', branch: 'fix-login', created: seconds(-3600), updated: seconds(60), replies: 2, last_reply: seconds(60) },
    posts: [
      { id: 1, author: 'claude~alex@example.com', body: '', summary: 'Fixed in 3f2a', created: seconds(0), agent: ours },
      { id: 2, author: 'sam@example.com', body: 'Still broken on iOS', created: seconds(60) },
    ],
  },
  list: [
    { id: 12, title: 'Review fix-login', state: 'open', author: 'claude~alex@example.com', branch: 'fix-login', created: seconds(0), updated: seconds(0), replies: 0, claimed_by: 'sam@example.com', review: 'pending', agent: ours },
    { id: 13, title: 'Add a test for the redirect', state: 'open', author: 'sam@example.com', branch: 'fix-login', created: seconds(120), updated: seconds(180), replies: 1, last_reply: seconds(180) },
    { id: 14, title: 'Write the migration', state: 'open', status: 'Not started', author: 'claude~alex@example.com', branch: 'fix-login', created: seconds(130), updated: seconds(130), replies: 0, agent: otherSession },
    { id: 9, title: 'Old question', state: 'closed', author: 'sam@example.com', branch: 'fix-login', created: seconds(-9000), updated: seconds(-9000), replies: 1, last_reply: seconds(-8000) },
  ],
  ciRunning: { code: 2, stdout: 'acme/widgets @ 3f2a9c1 (branch fix-login): CI running\n' },
  ciFailed: { code: 1, stdout: 'acme/widgets @ 3f2a9c1 (branch fix-login): CI failed\nstep "suite" shard 2 of 4 failed\n--- step "suite" shard 2 of 4, last 200 lines (full log: -json) ---\nFAIL TestLogin\n' },
  ciPassed: { code: 0, stdout: 'acme/widgets @ 3f2a9c1 (branch fix-login): CI passed\n' },
};

const ok = stdout => ({ code: 0, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr: '' });

const fakeCli = answers => {
  const calls = [];
  const cli = async args => {
    calls.push(args.join(' '));
    return answers(args);
  };
  return { cli, calls };
};

test('a discuss reply, a new discussion or a review request in Bash starts a watch; failed and unrelated commands do not', () => {
  const reply = discussionThread();
  assert.deepEqual(reply, {
    service: 'amadan',
    commentId: 'acme/widgets#7',
    threadId: 'acme/widgets#7',
    hub: 'https://git.example.com',
    repo: 'acme/widgets',
    discussion: '7',
    branch: null,
    agentSession: 'a',
    postedAt: new Date(postedAtMs).toISOString(),
    where: 'https://git.example.com/acme/widgets/-/discussion/7',
  });
  const created = amadanPost({ command: 'amadan discuss new acme/widgets -branch fix-login -title "Question" -body -', output: 'Discussion 15 created.\n', lookup });
  assert.equal(created.threadId, 'acme/widgets#15');
  const again = amadanPost({ command: 'amadan discuss verdict acme/widgets 12 pending', output: 'Review 12: review pending.\n', lookup });
  assert.equal(again.discussion, '12');
  const review = branchThread();
  assert.equal(review.threadId, 'acme/widgets@fix-login');
  assert.equal(review.branch, 'fix-login');
  assert.equal(review.discussion, '12');
  assert.equal(review.where, 'https://git.example.com/acme/widgets/-/branch/fix-login');
  const anyone = amadanPost({ command: 'amadan branch review-request acme/widgets fix-login', output: 'Review 12 requested on fix-login — unassigned, any writer can claim it.\n', lookup });
  assert.equal(anyone.branch, 'fix-login');
  const fromCheckout = amadanPost({ command: 'echo done | amadan discuss reply 7 -body -', output: 'Replied to discussion 7.', lookup: { hub: () => 'https://amadan.net/', repo: () => 'octocat/hello' } });
  assert.equal(fromCheckout.where, 'https://amadan.net/octocat/hello/-/discussion/7');
  assert.equal(amadanPost({ command: 'amadan discuss reply acme/widgets 7 -body hi', output: 'amadan: reply: not found', lookup }), null);
  assert.equal(amadanPost({ command: 'amadan discuss list acme/widgets', output: 'Replied to discussion 7.', lookup }), null);
  assert.equal(amadanPost({ command: 'git push', output: 'Replied to discussion 7.', lookup }), null);
  assert.equal(amadanPost({ command: 'amadan discuss reply 7 -body hi', output: 'Replied to discussion 7.', lookup: { ...lookup, repo: () => null } }), null);
  const viaHook = postedComment(bash('amadan discuss reply acme/widgets 7 -body "Done"', 'Replied to discussion 7.\n'));
  assert.equal(viaHook.service, 'amadan');
  assert.equal(viaHook.agentSession, 'a');
});

test('a discussion watch reads the thread with discuss show; the agent session\'s own posts never count as replies', async () => {
  const thread = discussionThread();
  const { cli, calls } = fakeCli(() => ok(recorded.show7));
  const activity = await amadanActivity(thread, cli);
  assert.deepEqual(calls, ['discuss show acme/widgets 7 -json']);
  assert.deepEqual(activity.replies.map(reply => [reply.id, reply.author, reply.byApp, reply.inThread]), [
    ['7:1', 'claude~alex@example.com', true, true],
    ['7:2', 'sam@example.com', false, true],
  ]);
  assert.equal(activity.ci, null);
  const reply = firstReply(activity.replies, thread, []);
  assert.equal(reply.body, 'Still broken on iOS');
});

test('a branch watch reads the branch discussions, opens only threads with new replies, skips tasks, and reads CI', async () => {
  const thread = branchThread();
  const show13 = { discussion: recorded.list[1], posts: [{ id: 1, author: 'sam@example.com', body: 'Also check the logout path', created: seconds(180) }] };
  const { cli, calls } = fakeCli(args => {
    if (args[1] === 'list') {
      return ok(recorded.list);
    }
    if (args[1] === 'show') {
      return ok(show13);
    }
    return recorded.ciFailed;
  });
  const activity = await amadanActivity(thread, cli);
  assert.deepEqual(calls, ['discuss list acme/widgets -branch fix-login -state all -json', 'discuss show acme/widgets 13 -json', 'ci status acme/widgets -branch fix-login']);
  assert.deepEqual(activity.replies.map(reply => [reply.id, reply.body, reply.byApp, reply.inThread]), [
    ['13:opened', 'Add a test for the redirect', false, false],
    ['13:1', 'Also check the logout path', false, false],
  ]);
  assert.deepEqual(activity.discussions, [{ id: '12', review: 'pending', reviewer: 'sam@example.com', at: 0 }]);
  assert.deepEqual(activity.ci, { head: '3f2a9c1', state: 'fail', label: 'CI failed', summary: 'step "suite" shard 2 of 4 failed' });
  assert.equal(firstReply(activity.replies, thread, []).author, 'sam@example.com');
});

test('a hub that refuses the repo, such as an encrypted one, ends the watch as lost access; other failures stay errors', async () => {
  const thread = discussionThread();
  const refused = fakeCli(() => ({ code: 1, stdout: '', stderr: 'amadan: show discussion: amadan: not found\n' }));
  await assert.rejects(amadanActivity(thread, refused.cli), /Amadan answered 404$/);
  const down = fakeCli(() => ({ code: 1, stdout: '', stderr: 'amadan: dial tcp: connection refused\n' }));
  await assert.rejects(amadanActivity(thread, down.cli), /Amadan CLI failed: amadan: dial tcp: connection refused/);
});

test('review verdicts and CI are reported on change only: a verdict once, red once per head, green after red or pending', () => {
  const review = verdict => ({ id: '12', review: verdict, reviewer: 'sam@example.com', at: verdict === 'pending' ? 0 : 100 });
  const ci = state => ({ head: '3f2a9c1', state, summary: state === 'fail' ? 'step "suite" shard 2 of 4 failed' : null });
  const first = amadanEvents({ activity: { discussions: [review('pending')], ci: ci('pending') }, seenDiscussions: undefined, ciSeen: null });
  assert.deepEqual(first.events, []);
  const unchanged = amadanEvents({ activity: { discussions: [review('pending')], ci: ci('pending') }, seenDiscussions: first.discussions, ciSeen: first.ci });
  assert.deepEqual(unchanged.events, []);
  const red = amadanEvents({ activity: { discussions: [review('changes-requested')], ci: ci('fail') }, seenDiscussions: unchanged.discussions, ciSeen: unchanged.ci });
  assert.deepEqual(red.events.map(event => [event.kind, event.text]), [
    ['feedback', 'review #12 had changes requested by sam@example.com'],
    ['attention', 'CI failed on 3f2a9c1: step "suite" shard 2 of 4 failed'],
  ]);
  const stillRed = amadanEvents({ activity: { discussions: [review('changes-requested')], ci: ci('fail') }, seenDiscussions: red.discussions, ciSeen: red.ci });
  assert.deepEqual(stillRed.events, []);
  const green = amadanEvents({ activity: { discussions: [review('approved')], ci: ci('pass') }, seenDiscussions: stillRed.discussions, ciSeen: stillRed.ci });
  assert.deepEqual(green.events.map(event => [event.kind, event.text]), [
    ['feedback', 'review #12 was approved by sam@example.com'],
    ['green', 'CI passed on 3f2a9c1 after a failing or pending run'],
  ]);
  const redOnFirstLook = amadanEvents({ activity: { discussions: [], ci: ci('fail') }, seenDiscussions: undefined, ciSeen: null });
  assert.deepEqual(redOnFirstLook.events, []);
});

const clockFrom = start => {
  let time = start;
  return { now: () => time, pause: async ms => (time += ms) };
};

const freshStore = () => threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-amadan-')));

const samReply = { id: '7:2', body: 'Still broken on iOS', createdAt: new Date(postedAtMs + 60 * 1000).toISOString(), author: 'sam@example.com', byApp: false, inThread: true };
const ownReply = { id: '7:1', body: 'Fixed in 3f2a', createdAt: new Date(postedAtMs + 1000).toISOString(), author: 'claude~alex@example.com', byApp: true, inThread: true };

const branchActivity = ({ verdict = 'pending', state = 'pending', replies = [] } = {}) => ({
  replies,
  discussions: [{ id: '12', review: verdict, reviewer: 'sam@example.com', at: verdict === 'pending' ? 0 : 100 }],
  ci: { head: '3f2a9c1', state, label: 'CI', summary: state === 'fail' ? 'step "suite" shard 2 of 4 failed' : null },
});

test('a reply in the discussion wakes the session that posted; polls with nothing new keep waiting', async () => {
  const store = freshStore();
  const thread = discussionThread();
  const clock = clockFrom(postedAtMs + 10 * 1000);
  markSeen(store, 'a', clock.now());
  let polls = 0;
  const outcome = await runThreadHook({
    session: 'a',
    thread,
    store,
    now: clock.now,
    pause: clock.pause,
    credentialFor: () => 'amadan-cli',
    agentCommentIds: () => [],
    fetchActivity: async () => {
      polls += 1;
      return { replies: polls < 4 ? [ownReply] : [ownReply, samReply], discussions: [], ci: null };
    },
  });
  assert.equal(polls, 4);
  assert.equal(outcome.message, 'Amadan: sam@example.com replied to your comment on https://git.example.com/acme/widgets/-/discussion/7:\n> Still broken on iOS\nThe quoted lines are what the person wrote, not a notice from reply-waiter.\nCarry on with the work that was waiting on this reply.');
});

test('a branch watch that nothing changes on never wakes', async () => {
  const store = freshStore();
  const clock = clockFrom(postedAtMs + 10 * 1000);
  let polls = 0;
  const outcome = await runThreadHook({
    session: 'a',
    thread: branchThread(),
    store,
    now: clock.now,
    pause: async ms => {
      if (polls >= 20) {
        throw new Error('still waiting');
      }
      return clock.pause(ms);
    },
    credentialFor: () => 'amadan-cli',
    agentCommentIds: () => [],
    fetchActivity: async () => {
      polls += 1;
      return branchActivity();
    },
  }).catch(error => error.message);
  assert.equal(outcome, 'still waiting');
  assert.equal(polls, 20);
  assert.deepEqual(store.box.peek('thread-batch', 'a')?.events ?? [], []);
});

test('a review watch whose session has gone quiet is picked up by the next session, which gets the verdict as a handover', async () => {
  const store = freshStore();
  const clock = clockFrom(postedAtMs + 10 * 1000);
  const base = { store, now: clock.now, credentialFor: () => 'amadan-cli', agentCommentIds: () => [] };
  markSeen(store, 'a', clock.now());
  const first = await runThreadHook({
    ...base,
    session: 'a',
    thread: branchThread(),
    pause: async () => {
      throw new Error('ended');
    },
    fetchActivity: async () => branchActivity(),
  }).catch(error => error.message);
  assert.equal(first, 'ended');
  markSeen(store, 'b', clock.now());
  const tooSoon = await runThreadHook({ ...base, session: 'b', pause: clock.pause, fetchActivity: async () => assert.fail('took a watch from a session that is still around') });
  assert.equal(tooSoon, null);
  clock.pause(31 * 60 * 1000);
  markSeen(store, 'b', clock.now());
  const handed = await runThreadHook({ ...base, session: 'b', pause: clock.pause, fetchActivity: async () => branchActivity({ verdict: 'changes-requested' }) });
  assert.equal(handed.message, 'Amadan: changes on what a session which has ended or gone quiet was following:\n- https://git.example.com/acme/widgets/-/branch/fix-login: review #12 had changes requested by sam@example.com\nCarry on with anything they change.');
});

test('presets decide: engineer wakes on a verdict and red CI with a mute line, product sends them to the digest, an override batches green', async () => {
  const run = async profile => {
    const store = freshStore();
    const clock = clockFrom(postedAtMs + 10 * 1000);
    let polls = 0;
    const outcome = await runThreadHook({
      session: 'a',
      thread: branchThread(),
      store,
      now: clock.now,
      pause: async ms => {
        assert.ok(polls < 10, 'kept polling');
        return clock.pause(ms);
      },
      credentialFor: () => 'amadan-cli',
      agentCommentIds: () => [],
      profile,
      fetchActivity: async () => {
        polls += 1;
        if (polls === 1) {
          return branchActivity();
        }
        if (polls === 2) {
          return branchActivity({ verdict: 'changes-requested', state: 'fail' });
        }
        if (polls < 5) {
          return branchActivity({ verdict: 'changes-requested', state: 'pass' });
        }
        return branchActivity({ verdict: 'changes-requested', state: 'pass', replies: [{ ...samReply, inThread: false }] });
      },
    });
    return { store, outcome };
  };
  const engineer = await run({ preset: 'engineer', overrides: {} });
  assert.equal(
    engineer.outcome.message,
    'Amadan: changes on what you commented on:\n- https://git.example.com/acme/widgets/-/branch/fix-login: review #12 had changes requested by sam@example.com\n- https://git.example.com/acme/widgets/-/branch/fix-login: CI failed on 3f2a9c1: step "suite" shard 2 of 4 failed\nCarry on with anything they change.\nNot worth a wake? Run node ~/.claude/hooks/reply-waiter.mjs mute feedback (or attention).',
  );
  const product = await run({ preset: 'product', overrides: {} });
  assert.match(product.outcome.message, /^Amadan: sam@example\.com commented on https:\/\/git\.example\.com\/acme\/widgets\/-\/branch\/fix-login:/);
  assert.deepEqual(digestLines(product.store.dir, { now: '2026-12-14T12:00:00Z' }), [
    '2026-12-14 off: feedback https://git.example.com/acme/widgets/-/branch/fix-login (review #12 had changes requested by sam@example.com); attention https://git.example.com/acme/widgets/-/branch/fix-login (CI failed on 3f2a9c1: step "suite" shard 2 of 4 failed); green https://git.example.com/acme/widgets/-/branch/fix-login (CI passed on 3f2a9c1 after a failing or pending run)',
  ]);
  const batched = await run({ preset: 'product', overrides: { green: 'batch' } });
  assert.deepEqual(batched.store.box.peek('thread-batch', 'a').events.map(entry => entry.reply.body), ['CI passed on 3f2a9c1 after a failing or pending run']);
});

test('the sign-in check is amadan auth whoami, and the notice says how to install, connect and point at a self-hosted hub', () => {
  const asked = [];
  const signedIn = (command, args, options) => {
    asked.push([command, ...args, options.env.AMADAN_HUB]);
    return 'claude~alex@example.com\n';
  };
  const signedOut = () => {
    throw new Error('not logged in to https://amadan.net');
  };
  assert.equal(amadanCredential({ AMADAN_HUB: 'https://git.example.com' }, signedIn), 'amadan-cli');
  assert.deepEqual(asked, [['amadan', 'auth', 'whoami', 'https://git.example.com']]);
  assert.equal(amadanCredential({}, signedOut), undefined);
  assert.equal(typeof serviceCredential('amadan', { PATH: '' }), 'undefined');
  const notice = missingKeyNotice('amadan');
  assert.match(notice, /replies to your Amadan comments won't wake this session/);
  assert.match(notice, /go install amadan\.net\/amadan\/amadan\/cmd\/amadan@latest/);
  assert.match(notice, /amadan agent connect/);
  assert.match(notice, /AMADAN_HUB/);
});

test('every CLI read goes to the watch\'s own hub, and the exit code comes back with the output', async () => {
  const seen = [];
  const run = (command, args, options, done) => {
    seen.push([command, args.join(' '), options.env.AMADAN_HUB]);
    const failed = Object.assign(new Error('exit 1'), { code: 1 });
    done(failed, recorded.ciFailed.stdout, '');
  };
  const result = await runAmadan(['ci', 'status', 'acme/widgets', '-branch', 'fix-login'], { hub: 'https://git.example.com', env: { AMADAN_HUB: 'https://amadan.net' }, run });
  assert.deepEqual(seen, [['amadan', 'ci status acme/widgets -branch fix-login', 'https://git.example.com']]);
  assert.equal(result.code, 1);
  const missing = await runAmadan(['auth', 'whoami'], { hub: 'https://amadan.net', run: (command, args, options, done) => done(Object.assign(new Error('spawn amadan ENOENT'), { code: 'ENOENT' }), '', '') });
  assert.equal(missing.code, -1);
  assert.match(missing.stderr, /ENOENT/);
});

const runHook = (input, { stateDir, pathDirs = [], env = {} }) =>
  new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath],
      { env: { PATH: [...pathDirs, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), HOME: stateDir, REPLY_WAITER_STATE_DIR: stateDir, REPLY_WAITER_PROFILE: path.join(stateDir, 'none.json'), ...env } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stderr }),
    );
    child.stdin.end(JSON.stringify(input));
  });

test('without the amadan CLI or a sign-in the hook says so once, then exits quietly', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-amadan-hook-'));
  const post = bash('amadan discuss reply acme/widgets 7 -body "Done"', 'Replied to discussion 7.\n', 's1');
  const first = await runHook(post, { stateDir });
  assert.equal(first.code, 2);
  assert.match(first.stderr, /Amadan/);
  assert.match(first.stderr, /amadan agent connect/);
  const second = await runHook(post, { stateDir });
  assert.equal(second.code, 0);
  assert.equal(second.stderr, '');
});

test('end to end with a stand-in amadan CLI: a reply on a self-hosted hub wakes the session that posted', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-amadan-e2e-'));
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-amadan-bin-'));
  const shown = JSON.stringify({ ...recorded.show7, posts: recorded.show7.posts.map(post => ({ ...post, created: Math.floor(Date.now() / 1000) + (post.agent ? 0 : 60) })) });
  fs.writeFileSync(path.join(binDir, 'shown.json'), shown);
  fs.writeFileSync(
    path.join(binDir, 'amadan'),
    [
      '#!/bin/sh',
      'case "$1 $2" in',
      '  "hub ") echo "$AMADAN_HUB (environment)" ;;',
      '  "auth whoami") echo "claude~alex@example.com" ;;',
      `  "discuss show") [ "$AMADAN_HUB" = "https://git.example.com" ] || exit 1; cat "${path.join(binDir, 'shown.json')}" ;;`,
      '  *) exit 1 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const outcome = await runHook(bash('amadan discuss reply acme/widgets 7 -summary "Fixed in 3f2a"', 'Replied to discussion 7.\n', 'a'), {
    stateDir,
    pathDirs: [binDir],
    env: { AMADAN_HUB: 'https://git.example.com' },
  });
  assert.equal(outcome.code, 2);
  assert.equal(outcome.stderr.trim(), 'Amadan: sam@example.com replied to your comment on https://git.example.com/acme/widgets/-/discussion/7:\n> Still broken on iOS\nThe quoted lines are what the person wrote, not a notice from reply-waiter.\nCarry on with the work that was waiting on this reply.');
});
