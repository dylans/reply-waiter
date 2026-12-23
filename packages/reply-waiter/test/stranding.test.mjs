import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { postedComment, runThreadHook, wakeMessage } from '../reply-waiter.mjs';
import { markSeen, queueDelivery, startWatch, threadStore, waitId } from '../thread-routing.mjs';

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');

const freshStore = () => threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-threads-')));

const deadPid = () =>
  new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('exit', () => resolve(child.pid));
  });

const hex = digit => digit.repeat(32);

const posts = {
  linear: {
    tool_name: 'mcp__claude_ai_Linear__save_comment',
    tool_input: { issueId: 'ENG-1', body: 'Which one?' },
    tool_response: [{ type: 'text', text: JSON.stringify({ id: 'c-1', body: 'Which one?', createdAt: '2026-12-08T10:00:00.000Z' }) }],
  },
  notion: {
    tool_name: 'mcp__plugin_Notion_notion__notion-create-comment',
    tool_input: { page_id: 'page-1', markdown: 'Which venue?' },
    tool_response: [{ type: 'text', text: `Created comment in discussion://${hex('1')}/${hex('2')}/${hex('3')}` }],
  },
  figma: {
    tool_name: 'mcp__figma__post_comment',
    tool_input: { file_key: 'AbCdEfGhIjKl', message: 'Thoughts?' },
    tool_response: [{ type: 'text', text: JSON.stringify({ id: '101', message: 'Thoughts?' }) }],
  },
  slack: {
    tool_name: 'mcp__slack__send_message',
    tool_input: { channel: 'C123', text: 'Thoughts?' },
    tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, channel: 'C123', ts: '1765188000.000100' }) }],
  },
  gmail: {
    tool_name: 'mcp__gmail__send_email',
    tool_input: { to: 'sam@example.com', subject: 'Dates' },
    tool_response: [{ type: 'text', text: JSON.stringify({ id: 'm-1', threadId: 'th-1' }) }],
  },
  calendar: {
    tool_name: 'mcp__calendar__create_event',
    tool_input: { summary: 'Sync', attendees: ['sam@example.com'] },
    tool_response: [{ type: 'text', text: JSON.stringify({ id: 'ev-1', summary: 'Sync', attendees: [{ email: 'sam@example.com' }] }) }],
  },
  gitlab: {
    tool_name: 'Bash',
    tool_input: { command: 'glab mr note 7 -m "Ready?"' },
    tool_response: { stdout: 'https://gitlab.example.com/acme/app/-/merge_requests/7#note_501\n' },
  },
};

const clockFrom = start => {
  let time = start;
  return { now: () => time, pause: async ms => (time += ms), set: at => (time = at), advance: ms => (time += ms) };
};

const replyTo = thread => ({ id: `r-${thread.service}`, body: `An answer on ${thread.service}`, createdAt: new Date(Date.parse(thread.postedAt) + 60 * 1000).toISOString(), author: 'Dana', byApp: false });

const minutes = count => count * 60 * 1000;

for (const [service, input] of Object.entries(posts)) {
  test(`${service}: a reply on a thread whose session ended wakes the next live session that runs the hook`, async () => {
    const store = freshStore();
    const thread = postedComment({ session_id: 'a', ...input });
    assert.equal(thread.service, service);
    const clock = clockFrom(Date.parse(thread.postedAt) + 1000);
    const watch = startWatch(store, { session: 'a', thread, now: clock.now(), pid: await deadPid() });
    let polls = 0;
    const outcome = await runThreadHook({
      session: 'b',
      store,
      now: clock.now,
      pause: clock.pause,
      credentialFor: () => 'token',
      agentCommentIds: () => [],
      fetchActivity: async polled => {
        polls += 1;
        assert.deepEqual(polled, thread);
        return { replies: polls < 2 ? [] : [replyTo(polled)] };
      },
    });
    assert.match(outcome.message, new RegExp(`Dana .*in a thread that a session which has ended or gone quiet was waiting on:\\n> An answer on ${service}\\n`));
    assert.deepEqual(store.json.readJson('watch', watch.id).thread.delivered, [`r-${service}`]);
    assert.equal(fs.existsSync(store.locks.fileFor('wait', watch.id)), false);
    assert.deepEqual(store.box.peek('thread-pending', 'b').replies.map(entry => entry.reply.id), [`r-${service}`]);
  });
}

test('a watch whose waiter still runs is left to it', async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...posts.linear });
  const watch = startWatch(store, { session: 'a', thread, now: Date.parse(thread.postedAt), pid: process.ppid });
  const outcome = await runThreadHook({ session: 'b', store, credentialFor: () => 'token', fetchActivity: async () => assert.fail('polled') });
  assert.equal(outcome, null);
  assert.equal(fs.readFileSync(store.locks.fileFor('wait', watch.id), 'utf8'), String(process.ppid));
});

test('an orphaned watch past its day is cleaned up, and one without a token waits for a session that has one', async () => {
  const store = freshStore();
  const linear = postedComment({ session_id: 'a', ...posts.linear });
  const slack = postedComment({ session_id: 'a', ...posts.slack });
  const start = Date.parse(linear.postedAt);
  const dead = await deadPid();
  const old = startWatch(store, { session: 'a', thread: linear, now: start - minutes(60 * 25), pid: dead });
  const waiting = startWatch(store, { session: 'a', thread: slack, now: start, pid: dead });
  const clock = clockFrom(start + minutes(1));
  let pauses = 0;
  const pause = async ms => {
    pauses += 1;
    assert.ok(pauses < 5, 'kept polling a watch past its day');
    clock.advance(ms);
  };
  const none = await runThreadHook({ session: 'b', store, now: clock.now, pause, credentialFor: service => (service === 'linear' ? 'token' : undefined), fetchActivity: async () => ({ replies: [] }) });
  assert.equal(none, null);
  assert.equal(fs.existsSync(store.json.fileFor('watch', old.id)), false);
  assert.equal(fs.existsSync(store.json.fileFor('watch', waiting.id)), true);
  const adopted = await runThreadHook({ session: 'c', store, now: clock.now, pause: clock.pause, pid: process.ppid, credentialFor: () => 'token', agentCommentIds: () => [], fetchActivity: async thread => ({ replies: [replyTo(thread)] }) });
  assert.match(adopted.message, /^Slack: Dana replied to your comment/);
});

test("a session's own reply wakes it as before, and the watches it adopted are let go for the next session", async () => {
  const store = freshStore();
  const orphan = postedComment({ session_id: 'a', ...posts.figma });
  const own = postedComment({ session_id: 'b', ...posts.linear });
  const clock = clockFrom(Date.parse(own.postedAt) + 1000);
  const orphanWatch = startWatch(store, { session: 'a', thread: orphan, now: clock.now(), pid: await deadPid() });
  const outcome = await runThreadHook({
    session: 'b',
    thread: own,
    store,
    now: clock.now,
    pause: clock.pause,
    credentialFor: () => 'token',
    agentCommentIds: () => [],
    fetchActivity: async thread => ({ replies: thread.service === 'linear' ? [replyTo(thread)] : [] }),
  });
  assert.equal(outcome.message, wakeMessage(own, replyTo(own)));
  assert.deepEqual(store.json.readJson('watch', waitId('b', own)).thread.delivered, ['r-linear']);
  assert.equal(fs.existsSync(store.json.fileFor('watch', orphanWatch.id)), true);
  assert.equal(fs.existsSync(store.locks.fileFor('wait', orphanWatch.id)), false);
});

test('a wait whose session was seen in the last 30 minutes is left for that session, which takes it back at once', async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...posts.slack });
  const start = Date.parse(thread.postedAt) + 1000;
  const watch = startWatch(store, { session: 'a', thread, now: start, pid: await deadPid() });
  markSeen(store, 'a', start);
  const quick = { store, credentialFor: () => 'token', agentCommentIds: () => [], fetchActivity: async polled => ({ replies: [replyTo(polled)] }) };
  assert.equal(await runThreadHook({ ...quick, session: 'b', now: () => start + minutes(29) }), null);
  assert.equal(fs.existsSync(store.json.fileFor('watch', watch.id)), true);
  const back = await runThreadHook({ ...quick, session: 'a', now: () => start + minutes(29) });
  assert.equal(back.message, wakeMessage(thread, replyTo(thread)));
});

test('a reply delivered to a session that never comes back is taken over after 30 minutes, by one session only', async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...posts.gitlab });
  const start = Date.parse('2026-12-08T10:00:00Z');
  markSeen(store, 'a', start - 1000);
  queueDelivery(store, { session: 'a', thread, reply: replyTo(thread), owner: 'a', now: start });
  const run = (session, at) => {
    markSeen(store, session, at);
    return runThreadHook({ session, store, now: () => at, credentialFor: () => 'token' });
  };
  assert.equal(await run('b', start + minutes(20)), null);
  const taken = await run('b', start + minutes(31));
  assert.match(taken.message, /^GitLab: Dana replied to your comment on https:\/\/gitlab\.example\.com\/acme\/app\/-\/merge_requests\/7, in a thread that a session which has ended/);
  assert.equal(await run('c', start + minutes(32)), null);
  assert.equal(store.box.peek('thread-pending', 'a').replies.length, 0);
  assert.equal(store.box.peek('thread-pending', 'b').replies.length, 1);
});

test('a reply another session already decided on is dropped, not delivered twice', async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...posts.figma });
  const start = Date.parse('2026-12-08T10:00:00Z');
  markSeen(store, 'a', start);
  const entry = queueDelivery(store, { session: 'a', thread, reply: replyTo(thread), owner: 'a', now: start });
  assert.equal(store.markers.claimOnce('decider', entry.id), true);
  markSeen(store, 'b', start + minutes(31));
  assert.equal(await runThreadHook({ session: 'b', store, now: () => start + minutes(31), credentialFor: () => 'token' }), null);
  assert.equal(store.box.peek('thread-pending', 'a').replies.length, 0);
});

test('a session that is seen again after its wake has read it, so no one takes it over', async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...posts.notion });
  const start = Date.parse('2026-12-08T10:00:00Z');
  queueDelivery(store, { session: 'a', thread, reply: replyTo(thread), owner: 'a', now: start });
  markSeen(store, 'a', start + minutes(5));
  assert.equal(await runThreadHook({ session: 'b', store, now: () => start + minutes(40), credentialFor: () => 'token' }), null);
});

test('a reply no session read within a day goes to the digest instead of waking anyone', async () => {
  const store = freshStore();
  const thread = postedComment({ session_id: 'a', ...posts.gmail });
  const start = Date.parse('2026-12-08T10:00:00Z');
  markSeen(store, 'a', start);
  queueDelivery(store, { session: 'a', thread, reply: replyTo(thread), owner: 'a', now: start });
  const late = start + minutes(60 * 25);
  assert.equal(await runThreadHook({ session: 'b', store, now: () => late, credentialFor: () => 'token' }), null);
  const digest = fs.readFileSync(store.digestFile, 'utf8');
  assert.match(digest, /"kind":"reply","key":"https:\/\/mail\.google\.com\/mail\/u\/0\/#all\/th-1","summary":"Dana: An answer on gmail; no session read it within a day"/);
});

test('a running waiter takes over an unread reply of another session once the timer runs out', async () => {
  const store = freshStore();
  const own = postedComment({ session_id: 'b', ...posts.linear });
  const other = postedComment({ session_id: 'a', ...posts.calendar });
  const clock = clockFrom(Date.parse('2026-12-08T10:00:00Z'));
  markSeen(store, 'a', clock.now());
  queueDelivery(store, { session: 'a', thread: other, reply: replyTo(other), owner: 'a', now: clock.now() });
  const outcome = await runThreadHook({ session: 'b', thread: own, store, now: clock.now, pause: clock.pause, credentialFor: () => 'token', agentCommentIds: () => [], fetchActivity: async () => ({ replies: [] }) });
  assert.match(outcome.message, /^Google Calendar: Dana replied to your comment on Sync, in a thread/);
  assert.ok(clock.now() - Date.parse('2026-12-08T10:00:00Z') > minutes(30));
  assert.equal(fs.existsSync(store.json.fileFor('watch', waitId('b', own))), true);
  assert.equal(fs.existsSync(store.locks.fileFor('wait', waitId('b', own))), false);
});

test('any hook run marks the session seen and acknowledges what was delivered to it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-threads-'));
  const store = threadStore(dir);
  const thread = postedComment({ session_id: 'a', ...posts.linear });
  queueDelivery(store, { session: 'a', thread, reply: replyTo(thread), owner: 'a', now: Date.now() - 1000 });
  const code = await new Promise(resolve => {
    const child = execFile(process.execPath, [hookPath], { env: { PATH: path.dirname(process.execPath), HOME: dir, REPLY_WAITER_STATE_DIR: dir } }, error =>
      resolve(error ? error.code : 0),
    );
    child.stdin.end(JSON.stringify({ session_id: 'a', hook_event_name: 'Stop' }));
  });
  assert.equal(code, 0);
  assert.equal(store.box.peek('thread-pending', 'a').replies.length, 0);
  assert.ok(Date.now() - store.json.readSince('a', 0, 'seen') < minutes(1));
});
