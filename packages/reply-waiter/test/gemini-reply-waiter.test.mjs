import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { install, parseInstallArgs } from '../cli.mjs';
import { peerStore, registerPeerSession, sendPeer } from '../peer-messages.mjs';
import { queueDelivery, threadStore } from '../thread-routing.mjs';

const session = 'd89b3ba0-9a72-420f-b43e-37969fb22a36';
const after = { hook_event_name: 'AfterAgent', prompt: 'Private prompt', prompt_response: 'Private output', stop_hook_active: false };
const retry = { ...after, stop_hook_active: true };
const before = { hook_event_name: 'BeforeAgent', prompt: after.prompt };
const start = { hook_event_name: 'SessionStart', source: 'startup' };
const resume = { ...start, source: 'resume' };

function fixture(t, { holdResponse = false } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-test-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const { dir, settings } = install({ ...parseInstallArgs(['--gemini'], home), home });
  const state = path.join(home, 'state');
  const profile = path.join(home, 'profile.json');
  const env = {
    PATH: [home, path.dirname(process.execPath)].join(path.delimiter), HOME: home,
    REPLY_WAITER_STATE_DIR: state, REPLY_WAITER_PROFILE: profile,
    LINEAR_API_KEY: 'test-only', GITLAB_TOKEN: 'test-only',
  };
  const fakeApi = path.join(home, 'api.mjs');
  fs.writeFileSync(fakeApi, `
    import fs from 'node:fs';
    import { setTimeout as pause } from 'node:timers/promises';
    globalThis.fetch = async (url, init) => {
      fs.appendFileSync('calls', url + '\\n');
      if (!process.env.RESPONSE) throw new Error('offline');
      while (${holdResponse} && !fs.existsSync('release')) await pause(10);
      return Response.json(JSON.parse(process.env.RESPONSE));
    };
  `);
  const hook = (fields, response) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ['--import', fakeApi, path.join(dir, 'gemini-reply-waiter.mjs')], {
      env: { ...env, RESPONSE: JSON.stringify(response) }, cwd: home, timeout: 10000,
    }, (error, stdout, stderr) => {
      if (error || stderr) return reject(error || new Error(stderr));
      try {
        resolve(JSON.parse(stdout));
      } catch (parseError) {
        reject(parseError);
      }
    });
    child.stdin.end(typeof fields === 'string' ? fields : JSON.stringify({
      session_id: session, cwd: home, timestamp: new Date().toISOString(), transcript_path: path.join(home, 'chat.json'), ...fields,
    }));
  });
  const peer = (args, extra) => execFileSync(process.execPath, [path.join(dir, 'peer-messages.mjs'), ...args], {
    env: { ...env, ...extra }, cwd: home, encoding: 'utf8', stdio: 'pipe',
  });
  const store = peerStore(state);
  const send = body => sendPeer({ store, fromSession: 'other', to: session, profile: null, body });
  const calls = () => fs.existsSync(path.join(home, 'calls')) ? fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n') : [];
  return { home, state, profile, peer, store, send, calls, hook, matcher: new RegExp(JSON.parse(settings).hooks.AfterTool[0].matcher) };
}

test('startup and resume register Gemini for peers and thread waits, BeforeAgent refreshes presence without consuming', async t => {
  const { home, state, store, peer, hook, send } = fixture(t);
  assert.deepEqual(await hook(start), {});
  const presence = store.sessions()[session];
  assert.equal(presence.tool, 'gemini');
  assert.equal(presence.cwd, home);
  assert.ok(threadStore(state).json.readSince(session, 0, 'seen') > 0);
  assert.match(peer(['register', 'reader'], { GEMINI_SESSION_ID: session }), /reader for gemini/);
  send('Still waiting.');
  assert.deepEqual(await hook(before), {});
  assert.ok(Date.parse(store.sessions()[session].seenAt) > Date.parse(presence.seenAt));
  assert.deepEqual(await hook(resume), {});
  assert.equal(store.sessions()[session].name, 'reader');
  assert.equal(store.inbox(session).length, 1);
  assert.deepEqual(Object.keys(store.sessions()), [session]);
});

test('named peers deliver once, keep their frame and route an explicit reply back to the sender', async t => {
  const { home, peer, store, hook } = fixture(t);
  await hook(start);
  registerPeerSession({ session: 'other', tool: 'codex', cwd: home, store });
  peer(['register', 'reader'], { GEMINI_CLI: '1', CODEX_THREAD_ID: 'other' });
  assert.match(peer(['list']), /reader\tgemini/);
  const sent = peer(['send', '--to', 'reader', '--expect-reply', 'Please check the example.'], { CODEX_THREAD_ID: 'other' });
  assert.match(sent, /next turn end/);
  const [id] = sent.match(/pm-[a-f0-9]+/);
  const delivered = await hook(after);
  assert.deepEqual(Object.keys(delivered).sort(), ['decision', 'reason']);
  assert.equal(delivered.decision, 'deny');
  assert.match(delivered.reason, /not from your user/);
  assert.match(delivered.reason, /Please check the example/);
  assert.ok(delivered.reason.includes('~/.gemini/hooks/peer-messages.mjs send --re ' + id));
  assert.ok(delivered.reason.includes('~/.gemini/hooks/peer-messages.mjs mute peer'));
  assert.doesNotMatch(delivered.reason, /Private/);
  peer(['send', '--re', id, 'The example works.'], { GEMINI_SESSION_ID: session });
  assert.equal(store.inbox('other')[0].from.tool, 'gemini');
  assert.equal(store.inbox('other')[0].re, id);
  assert.deepEqual(await hook(after), {});
});

test('two Gemini sessions in one folder need an explicit sender', async t => {
  const { peer, hook } = fixture(t);
  await hook(start);
  await hook({ ...start, session_id: 'second' });
  assert.throws(() => peer(['register', 'reader'], { GEMINI_CLI: '1' }), /--from-session/);
  assert.match(peer(['register', 'reader', '--from-session', session], { GEMINI_CLI: '1' }), new RegExp(session));
});

test('a peer arriving during the retry survives the retry, a mute and two concurrent turn ends', async t => {
  const { hook, send, profile, store } = fixture(t);
  await hook(start);
  send('First message.');
  assert.match((await hook(after)).reason, /First message/);
  send('Next message.');
  assert.deepEqual(await hook(before), {});
  assert.deepEqual(await hook(retry), {});
  fs.writeFileSync(profile, JSON.stringify({ overrides: { peer: 'off' } }));
  assert.deepEqual(await hook(after), {});
  assert.equal(store.inbox(session).length, 1);
  fs.writeFileSync(profile, JSON.stringify({ overrides: { peer: 'batch' } }));
  const answers = await Promise.all([hook(after), hook(after)]);
  assert.equal(answers.filter(item => item.decision === 'deny').length, 1);
  assert.match(answers.find(item => item.reason).reason, /Next message/);
  assert.deepEqual(await hook(after), {});
});

test('empty, unknown and malformed events allow the turn and do not persist prompts', async t => {
  const { hook, state, calls } = fixture(t);
  for (const input of ['{', '', 'null', {}, { ...after, session_id: '' }, { hook_event_name: 'Other' }, after]) {
    assert.deepEqual(await hook(input), {});
  }
  assert.deepEqual(calls(), []);
  for (const file of fs.readdirSync(state)) assert.doesNotMatch(fs.readFileSync(path.join(state, file), 'utf8'), /Private/);
});

const comment = (id = 'root', createdAt = new Date().toISOString()) => ({
  hook_event_name: 'AfterTool', tool_name: 'mcp_team_linear_save_comment',
  mcp_context: { server_name: 'team_linear', tool_name: 'save_comment' },
  tool_input: { issueId: 'APP-7', parentId: 'root' },
  tool_response: { llmContent: [{ text: `<untrusted_context>\n${JSON.stringify({ id, body: 'Question', createdAt })}\n</untrusted_context>` }] },
});
const linear = (...nodes) => ({ data: { comment: {
  id: 'root', body: 'Question', createdAt: new Date(Date.now() - 60000).toISOString(), children: { nodes },
} } });
const response = (id, body) => ({ id, body, user: { name: 'Reader' }, createdAt: new Date().toISOString() });

test('a posted thread survives a failed poll and resume, ignores own and bot comments, and delivers once across processes', async t => {
  const { hook, calls, matcher } = fixture(t);
  await hook(start);
  const post = comment();
  assert.match(post.tool_name, matcher);
  assert.deepEqual(await hook(post), {});
  assert.deepEqual(await hook(after), {});
  await hook(resume);
  assert.deepEqual(await hook(retry), {});
  assert.equal(calls().length, 1);
  assert.deepEqual(await hook(after, linear(response('root', 'Own comment'), { ...response('bot', 'Generated'), botActor: { name: 'Bot' } })), {});
  const replies = linear(response('r1', 'Please use blue.'));
  const results = await Promise.all([hook(after, replies), hook(after, replies)]);
  const delivered = results.filter(result => result.decision === 'deny');
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].reason, /not from your user.*\n\nLinear: Reader .*APP-7:\nPlease use blue\./);
  assert.doesNotMatch(delivered[0].reason, /Private|test-only|Question|Generated/);
  await hook(post);
  assert.deepEqual(await hook(after, replies), {});
});

test('peer mail takes precedence over the thread mailbox and retries leave it intact', async t => {
  const { state, hook, send } = fixture(t);
  await hook(start);
  const store = threadStore(state);
  const entry = { session, owner: session, now: Date.now(), thread: { service: 'linear', threadId: 'thread' }, reply: { id: 'answer', author: 'Reader', body: 'Approved color.' } };
  queueDelivery(store, entry);
  send('Review update.');
  assert.match((await hook(after)).reason, /Review update/);
  assert.deepEqual(await hook(before), {});
  assert.deepEqual(await hook(retry), {});
  assert.match((await hook(after)).reason, /Approved color/);
  queueDelivery(store, entry);
  assert.deepEqual(await hook(after), {});
});

test('a thread reply discovered by both the mailbox and the API gets one delivery in either order', async t => {
  const { state, hook } = fixture(t);
  await hook(start);
  const store = threadStore(state);
  for (const mailboxFirst of [true, false]) {
    const commentId = 'question-' + mailboxFirst;
    await hook(comment(commentId));
    const reply = response('answer-' + mailboxFirst, 'Ship blue.');
    const entry = {
      session, owner: session, now: Date.now(), thread: { service: 'linear', threadId: 'root', commentId },
      reply: { ...reply, author: reply.user.name },
    };
    if (mailboxFirst) queueDelivery(store, entry);
    assert.match((await hook(after, linear(reply))).reason, /Ship blue/);
    if (!mailboxFirst) queueDelivery(store, entry);
    assert.deepEqual(await hook(after, linear(reply)), {});
  }
});

test('failed, expired, unrelated and edited posts create no waits', async t => {
  const { hook, calls } = fixture(t);
  const post = comment();
  await hook({ ...post, tool_response: { ...post.tool_response, error: { message: 'failed' } } });
  await hook({ ...post, tool_input: { id: 'existing' } });
  await hook({ ...post, mcp_context: { server_name: 'linear', tool_name: 'list_comments' } });
  await hook(comment('old', new Date(Date.now() - 25 * 3600000).toISOString()));
  assert.deepEqual(await hook(after), {});
  assert.deepEqual(calls(), []);
});

test('a newer post replaces the wait, and retry, mute and other sessions leave the reply unread', async t => {
  const { hook, profile, calls } = fixture(t);
  await hook(comment('first', new Date(Date.now() - 60000).toISOString()));
  await hook(comment('second'));
  await hook(comment('late', new Date(Date.now() - 45000).toISOString()));
  const replies = linear(
    { ...response('old', 'Out of date.'), createdAt: new Date(Date.now() - 30000).toISOString() },
    response('answer', 'Current answer.'),
  );
  assert.deepEqual(await hook(retry, replies), {});
  assert.deepEqual(await hook({ ...after, session_id: 'other' }, replies), {});
  fs.writeFileSync(profile, JSON.stringify({ overrides: { reply: 'off' } }));
  assert.deepEqual(await hook(after, replies), {});
  assert.deepEqual(calls(), []);
  fs.writeFileSync(profile, '{}');
  assert.match((await hook(after, replies)).reason, /Current answer/);
  assert.deepEqual(await hook(after, replies), {});
  assert.equal(calls().length, 1);
});

test('shell notes only follow the configured GitLab host and the original discussion', async t => {
  const { hook, calls, matcher } = fixture(t);
  const note = host => ({
    hook_event_name: 'AfterTool', tool_name: 'run_shell_command', tool_input: { command: 'glab mr note 42 -m question' },
    tool_response: { llmContent: `<untrusted_context source="shell">\nOutput: https://${host}/org/project/-/merge_requests/42#note_42\nProcess Group PGID: 12\n</untrusted_context>` },
  });
  assert.match(note('gitlab.com').tool_name, matcher);
  const failed = note('gitlab.com');
  failed.tool_response.llmContent = failed.tool_response.llmContent.replace('Process Group', 'Exit Code: 1\nProcess Group');
  await hook(failed);
  await hook(note('example.org'));
  assert.deepEqual(await hook(after), {});
  assert.deepEqual(calls(), []);
  await hook(note('gitlab.com'));
  const reply = { id: 43, body: 'Answer.', created_at: new Date().toISOString(), author: { name: 'Reviewer' } };
  assert.deepEqual(await hook(after, [{ notes: [reply] }]), {});
  assert.match((await hook(after, [{ notes: [{ id: 42 }, reply] }])).reason, /Answer\./);
  assert.equal(calls().length, 2);
});

test('Gemini cancels Amadan sign-in and discussion reads at the turn deadline and retries the wait once', async t => {
  const { home, hook, calls } = fixture(t);
  fs.appendFileSync(path.join(home, 'api.mjs'), `
    AbortSignal.timeout = ms => {
      const deadline = new AbortController();
      if (ms <= 10000) setInterval(() => {
        if (fs.existsSync('slow')) deadline.abort();
      }, 10).unref();
      return deadline.signal;
    };
  `);
  fs.writeFileSync(path.join(home, 'amadan'), `#!${process.execPath}
    const fs = require('node:fs');
    const command = process.argv.slice(2).join(' ');
    fs.appendFileSync('calls', command + '\\n');
    if (command === 'hub') console.log('https://example.test');
    if (command === 'auth whoami') console.log('reader');
    if (command === 'discuss show example/app 7 -json') {
      const post = { id: 2, created: Math.floor(Date.now() / 1000), author: 'Reader', body: 'Reply received.' };
      console.log(JSON.stringify({ discussion: {}, posts: [post] }));
    }
    if (process.env.RESPONSE && command === JSON.parse(process.env.RESPONSE)) {
      process.on('SIGTERM', () => {});
      fs.writeFileSync('slow', '');
      setTimeout(() => fs.appendFileSync('calls', 'finished late\\n'), 1500);
    }
  `, { mode: 0o755 });
  await hook({
    hook_event_name: 'AfterTool', tool_name: 'run_shell_command',
    tool_input: { command: 'amadan branch review-request example/app topic' },
    tool_response: { returnDisplay: 'Review 7 requested on topic — unassigned, any writer can claim it.' },
  });
  const auth = 'auth whoami';
  const show = 'discuss show example/app 7 -json';
  assert.deepEqual(await hook(after, auth), {});
  assert.deepEqual(calls(), ['hub', auth]);
  fs.unlinkSync(path.join(home, 'slow'));
  assert.deepEqual(await hook(after, show), {});
  assert.deepEqual(calls(), ['hub', auth, auth, show]);
  fs.unlinkSync(path.join(home, 'slow'));
  const delivered = await hook(after);
  assert.equal(delivered.decision, 'deny');
  assert.match(delivered.reason, /not from your user.*\n\nAmadan: Reader .*Reply received\./s);
  assert.deepEqual(await hook(after), {});
  assert.deepEqual(calls(), ['hub', auth, auth, show, auth, show]);
});

test('a thread API read in flight cannot consume a follow-up registration', async t => {
  const { home, calls, hook } = fixture(t, { holdResponse: true });
  await hook(comment());
  const first = hook(after, linear(response('stale', 'Previous reply.')));
  try {
    const deadline = Date.now() + 5000;
    while (!calls().length && Date.now() < deadline) await pause(10);
    assert.equal(calls().length, 1);
    await hook(comment('follow-up'));
  } finally {
    fs.writeFileSync(path.join(home, 'release'), '');
  }
  assert.deepEqual(await first, {});
  assert.match((await hook(after, linear(response('new', 'New reply.')))).reason, /New reply/);
});
