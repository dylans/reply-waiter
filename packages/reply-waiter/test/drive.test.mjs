import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { firstReply, missingKeyNotice, postedComment, repliesFor, runThreadHook, wakeMessage } from '../reply-waiter.mjs';
import { driveReplies, driveScope, driveScopeNotice, driveSignInCurrent } from '../drive-comments.mjs';
import { consentUrl, missingScopes, savedCredential } from '../google-sign-in.mjs';
import { hookFiles } from '../cli.mjs';
import { startWatch, threadStore } from '../thread-routing.mjs';

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');
const docId = '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789';
const credential = JSON.stringify({ client_id: 'id', client_secret: 'secret', refresh_token: 'refresh', scope: driveScope });

const recordedComment = {
  id: 'AAAA1',
  createdTime: '2026-12-05T05:00:00.000Z',
  content: 'Is this the right figure for Q3?',
  resolved: false,
  author: { displayName: 'Alex', me: true },
  replies: [
    { id: 'AAAA2', createdTime: '2026-12-05T05:00:30.000Z', content: 'Adding a source.', author: { displayName: 'Alex', me: true } },
    { id: 'AAAA3', createdTime: '2026-12-05T05:20:00.000Z', content: '', deleted: true, author: { displayName: 'Sam' } },
    { id: 'AAAA4', createdTime: '2026-12-05T05:30:00.000Z', content: 'Yes, it matches the board deck.', author: { displayName: 'Sam', me: false } },
  ],
};

const google = body => {
  const urls = [];
  const fetchImpl = async url => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => (String(url).startsWith('https://oauth2.googleapis.com') ? { access_token: 'access' } : body),
    };
  };
  return { urls, fetchImpl };
};

const thread = { service: 'drive', threadId: 'AAAA1', fileId: docId, postedAt: '2026-12-05T05:00:00Z', where: `https://docs.google.com/document/d/${docId}/edit` };

test('a comment posted through a Docs MCP tool starts watching its thread', () => {
  const watched = postedComment({
    tool_name: 'mcp__google_workspace__create_document_comment',
    tool_input: { document_id: docId, comment_content: 'Is this the right figure for Q3?' },
    tool_response: { content: [{ type: 'text', text: 'Comment created successfully!\nComment ID: AAAA1\nAuthor: Alex' }] },
  });

  assert.equal(watched.service, 'drive');
  assert.equal(watched.commentId, 'AAAA1');
  assert.equal(watched.threadId, 'AAAA1');
  assert.equal(watched.fileId, docId);
  assert.equal(watched.where, `https://docs.google.com/document/d/${docId}/edit`);
});

test('a reply through a Sheets or Slides tool keeps the thread of the comment it answers', () => {
  const sheet = postedComment({
    tool_name: 'mcp__google_workspace__reply_to_spreadsheet_comment',
    tool_input: { spreadsheet_id: docId, comment_id: 'AAAA1', reply_content: 'Updated.' },
    tool_response: [{ type: 'text', text: JSON.stringify({ kind: 'drive#reply', id: 'AAAA9', content: 'Updated.', createdTime: '2026-12-05T06:00:00Z' }) }],
  });
  assert.equal(sheet.threadId, 'AAAA1');
  assert.equal(sheet.commentId, 'AAAA9');
  assert.match(sheet.where, /docs\.google\.com\/spreadsheets\/d\//);

  const slides = postedComment({
    tool_name: 'mcp__drive__create_comment',
    tool_input: { url: `https://docs.google.com/presentation/d/${docId}/edit#slide=id.p1`, content: 'Swap this chart?' },
    tool_response: { kind: 'drive#comment', id: 'BBBB1', content: 'Swap this chart?', htmlContent: 'Swap this chart?' },
  });
  assert.equal(slides.threadId, 'BBBB1');
  assert.match(slides.where, /presentation\/d\//);
});

test('a curl or fetch POST to the Drive comments API is watched; a GET is not', () => {
  const comment = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -s -X POST "https://www.googleapis.com/drive/v3/files/${docId}/comments?fields=*" -d @c.json` },
    tool_response: { stdout: JSON.stringify({ kind: 'drive#comment', id: 'CCCC1', content: 'Hi', createdTime: '2026-12-05T06:00:00Z' }) },
  });
  assert.equal(comment.threadId, 'CCCC1');
  assert.equal(comment.where, `https://drive.google.com/open?id=${docId}`);

  const reply = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `node -e "fetch('https://www.googleapis.com/drive/v3/files/${docId}/comments/CCCC1/replies', { method: 'POST' })"` },
    tool_response: { stdout: JSON.stringify({ kind: 'drive#reply', id: 'CCCC2', content: 'More', createdTime: '2026-12-05T06:01:00Z' }) },
  });
  assert.equal(reply.threadId, 'CCCC1');
  assert.equal(reply.commentId, 'CCCC2');

  const read = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -s "https://www.googleapis.com/drive/v3/files/${docId}/comments/CCCC1"` },
    tool_response: { stdout: JSON.stringify({ kind: 'drive#comment', id: 'CCCC1', content: 'Hi', createdTime: '2026-12-05T06:00:00Z' }) },
  });
  assert.equal(read, null);
});

test('reading, listing, resolving or deleting comments starts nothing, and a tool without a file starts nothing', () => {
  const response = { kind: 'drive#comment', id: 'AAAA1', content: 'x', createdTime: '2026-12-05T05:00:00Z' };
  for (const tool_name of ['mcp__google_workspace__read_document_comments', 'mcp__drive__list_comments', 'mcp__google_workspace__resolve_document_comment', 'mcp__drive__delete_comment']) {
    assert.equal(postedComment({ tool_name, tool_input: { document_id: docId }, tool_response: response }), null, tool_name);
  }
  assert.equal(postedComment({ tool_name: 'mcp__drive__create_comment', tool_input: { content: 'x' }, tool_response: response }), null);
});

test('replies read the one comment with includeDeleted false, skip deleted replies, and wake on the first from someone else', async () => {
  const { urls, fetchImpl } = google(recordedComment);
  const replies = await driveReplies(thread, credential, fetchImpl);

  const read = new URL(urls[1]);
  assert.equal(read.pathname, `/drive/v3/files/${docId}/comments/AAAA1`);
  assert.equal(read.searchParams.get('includeDeleted'), 'false');
  assert.match(read.searchParams.get('fields'), /replies\(.*action/);
  assert.deepEqual(replies.map(reply => reply.id), ['AAAA1', 'AAAA2', 'AAAA4']);

  const reply = firstReply(replies, thread, ['AAAA1', 'AAAA2']);
  assert.equal(reply.author, 'Sam');
  assert.equal(
    wakeMessage(thread, reply).split('\n')[0],
    `Google Drive: Sam replied to your comment on https://docs.google.com/document/d/${docId}/edit:`,
  );
});

test('no reply since the comment is no change', async () => {
  const quiet = { ...recordedComment, replies: recordedComment.replies.slice(0, 1) };
  const replies = await driveReplies(thread, credential, google(quiet).fetchImpl);
  assert.equal(firstReply(replies, thread, ['AAAA1', 'AAAA2']), null);
});

test('resolving or reopening the comment wakes the session and says so, with or without a note', async () => {
  const resolved = {
    ...recordedComment,
    resolved: true,
    replies: [{ id: 'AAAA5', createdTime: '2026-12-05T05:40:00.000Z', action: 'resolve', author: { displayName: 'Sam' } }],
  };
  const reply = firstReply(await driveReplies(thread, credential, google(resolved).fetchImpl), thread, ['AAAA1']);
  assert.match(wakeMessage(thread, reply), /^Google Drive: Sam resolved your comment on .*:\n> Resolved without a note\./);

  const reopened = { ...recordedComment, replies: [{ id: 'AAAA6', createdTime: '2026-12-05T05:50:00.000Z', action: 'reopen', content: 'Still off by one', author: { displayName: 'Alex' } }] };
  const again = firstReply(await driveReplies(thread, credential, google(reopened).fetchImpl), thread, ['AAAA1']);
  assert.match(wakeMessage(thread, again), /Alex reopened your comment .*:\n> Still off by one/);
});

test('a token without Drive access fails the read as lost access', async () => {
  const fetchImpl = async url => (String(url).startsWith('https://oauth2') ? { ok: true, json: async () => ({ access_token: 'a' }) } : { ok: false, status: 403 });
  await assert.rejects(repliesFor(thread, credential, fetchImpl), /Google answered 403$/);
});

const freshStore = () => threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-drive-')));

const deadPid = () =>
  new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('exit', () => resolve(child.pid));
  });

test('a reply wakes the session that posted the comment, and a session that ended hands it to the next live one', async () => {
  const own = await runThreadHook({
    session: 'a',
    thread,
    store: freshStore(),
    now: () => Date.parse('2026-12-05T05:31:00Z'),
    pause: async () => {},
    credentialFor: service => (service === 'drive' ? credential : undefined),
    agentCommentIds: () => ['AAAA1', 'AAAA2'],
    fetchActivity: async (polled, token) => ({ replies: await driveReplies(polled, token, google(recordedComment).fetchImpl) }),
  });
  assert.match(own.message, /^Google Drive: Sam replied to your comment/);

  const store = freshStore();
  const start = Date.parse('2026-12-05T05:01:00Z');
  startWatch(store, { session: 'a', thread, now: start, pid: await deadPid() });
  const handed = await runThreadHook({
    session: 'b',
    store,
    now: () => start + 60 * 60 * 1000,
    pause: async () => {},
    credentialFor: () => credential,
    agentCommentIds: session => (session === 'a' ? ['AAAA1', 'AAAA2'] : []),
    fetchActivity: async polled => ({ replies: await driveReplies(polled, credential, google(recordedComment).fetchImpl) }),
  });
  assert.match(handed.message, /^Google Drive: Sam replied to your comment .*a session which has ended or gone quiet/);
  assert.deepEqual(store.box.peek('thread-pending', 'b').replies.map(entry => entry.reply.id), ['AAAA4']);
});

test('a Drive reply wakes whatever the preset, since replies are not a preset kind', async () => {
  for (const preset of ['engineer', 'product', 'designer', 'infra']) {
    const outcome = await runThreadHook({
      session: 'a',
      thread,
      store: freshStore(),
      profile: { preset, overrides: { reply: 'off', comment: 'off', thread: 'off' } },
      now: () => Date.parse('2026-12-05T05:31:00Z'),
      pause: async () => {},
      credentialFor: () => credential,
      agentCommentIds: () => ['AAAA1', 'AAAA2'],
      fetchActivity: async polled => ({ replies: await driveReplies(polled, credential, google(recordedComment).fetchImpl) }),
    });
    assert.match(outcome.message, /Sam replied/, preset);
  }
});

test('a saved sign-in counts as current only when Google granted Drive access', () => {
  assert.equal(driveSignInCurrent(credential), true);
  assert.equal(driveSignInCurrent(JSON.stringify({ client_id: 'id', client_secret: 's', refresh_token: 'r' })), false);
  assert.equal(driveSignInCurrent(JSON.stringify({ client_id: 'id', refresh_token: 'r', scope: 'https://www.googleapis.com/auth/gmail.metadata' })), false);
  assert.equal(driveSignInCurrent('not json'), false);
  assert.match(driveScopeNotice(), /google-sign-in\.mjs .* again/);
  assert.match(missingKeyNotice('drive'), /Google Drive comments[\s\S]*google-sign-in\.mjs/);
});

test('the consent link adds read-only Drive, and the saved sign-in records what Google granted', () => {
  const url = new URL(consentUrl({ client_id: 'id', client_secret: 's' }, 'http://127.0.0.1:5000', { state: 's', challenge: 'c' }));
  assert.match(url.searchParams.get('scope'), /auth\/drive\.readonly/);
  assert.doesNotMatch(url.searchParams.get('scope'), /auth\/drive(\s|$)/);
  const saved = savedCredential({ client_id: 'id', client_secret: 's' }, { refresh_token: 'r', scope: `openid ${driveScope}`, access_token: 'never saved' });
  assert.deepEqual(Object.keys(saved).sort(), ['client_id', 'client_secret', 'refresh_token', 'scope']);
  assert.equal(driveSignInCurrent(JSON.stringify(saved)), true);
  assert.deepEqual(missingScopes('https://www.googleapis.com/auth/gmail.metadata https://www.googleapis.com/auth/calendar.events.readonly'), [driveScope]);
});

test('the installer copies the Drive module the hook imports', () => {
  assert.ok(hookFiles.includes('drive-comments.mjs'));
});

const runHook = (stdin, env) =>
  new Promise(resolve => {
    const child = execFile(process.execPath, [hookPath], { env: { PATH: path.dirname(process.execPath), HOME: os.tmpdir(), ...env } }, error =>
      resolve(error ? error.code : 0),
    );
    child.stdin.end(JSON.stringify(stdin));
  });

const docsPost = id => ({
  session_id: 's1',
  tool_name: 'mcp__google_workspace__create_document_comment',
  tool_input: { document_id: docId, comment_content: 'Which figure?' },
  tool_response: [{ type: 'text', text: `Comment created successfully!\nComment ID: ${id}` }],
});

test('without a Google sign-in the hook says so once, then exits quietly', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-drive-hook-'));
  const env = { REPLY_WAITER_STATE_DIR: stateDir, GOOGLE_REPLY_WAITER: '' };
  assert.equal(await runHook(docsPost('AAAA1'), env), 2);
  assert.equal(await runHook(docsPost('AAAA2'), env), 0);
});

test('a sign-in saved before Drive was added gets a one-time notice to sign in again, never a crash or a poll', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-drive-hook-'));
  const env = {
    REPLY_WAITER_STATE_DIR: stateDir,
    GOOGLE_REPLY_WAITER: JSON.stringify({ client_id: 'id', client_secret: 'secret', refresh_token: 'old' }),
  };
  assert.equal(await runHook(docsPost('AAAA1'), env), 2);
  assert.equal(await runHook(docsPost('AAAA2'), env), 0);
  assert.equal(fs.readdirSync(stateDir).some(name => name.startsWith('watch-')), false);
});

test('one Claude wake and mailbox entry carry both the reply and a follow-up resolution', async () => {
  const store = freshStore();
  const correction = {
    id: 'AAAA5', createdTime: '2026-12-05T05:30:20Z', author: { displayName: 'Lee' }, action: 'resolve', content: 'Correction, use 41.',
  };
  const comment = { ...recordedComment, replies: [...recordedComment.replies, correction] };
  const result = await runThreadHook({
    session: 'a', thread, store,
    now: () => Date.parse('2026-12-05T05:31:00Z'),
    pause: async () => assert.fail('a second poll was needed'),
    credentialFor: () => credential,
    agentCommentIds: () => ['AAAA1', 'AAAA2'],
    fetchActivity: async polled => ({ replies: await driveReplies(polled, credential, google(comment).fetchImpl) }),
  });
  assert.match(result.message, /Sam replied.*Yes, it matches.*Lee resolved your comment.*Correction, use 41\./s);
  const { replies } = store.box.peek('thread-pending', 'a');
  assert.equal(replies.length, 1);
  assert.match(replies[0].reply.body, /Yes, it matches.*Correction, use 41\./s);
});
