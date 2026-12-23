import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { firstReply, missingKeyNotice, postedComment, repliesFor, runThreadHook, serviceCredential, wakeMessage } from '../reply-waiter.mjs';
import { microsoftAccessToken, outlookReplies, plainBody, saveRotatedCredential, sharepointAccessNotice, sharepointReplies, teamsReplies } from '../microsoft-graph.mjs';
import { microsoftClient, requestDeviceCode, sharepointHostOf, waitForSignIn } from '../microsoft-sign-in.mjs';
import { presets } from '../presets.mjs';
import { startWatch, threadStore } from '../thread-routing.mjs';

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');

let credentialCount = 0;
const freshCredential = () => {
  credentialCount += 1;
  return JSON.stringify({ client_id: 'app-id', tenant: 'acme-tenant', refresh_token: `refresh-${credentialCount}` });
};

const graph = routes => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const href = String(url);
    calls.push({ url: href, options });
    if (href.startsWith('https://login.microsoftonline.com/')) {
      return { ok: true, status: 200, json: async () => ({ access_token: 'access', expires_in: 3600 }) };
    }
    const route = [...routes, [/\/me\?\$select=id,mail,userPrincipalName/, { id: 'u-me' }]].find(([pattern]) => pattern.test(decodeURIComponent(href)));
    if (!route) {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    const body = typeof route[1] === 'function' ? route[1](href) : route[1];
    return { ok: true, status: 200, json: async () => body };
  };
  return { fetchImpl, calls };
};

const channelMessage = ({ id, replyToId = null, text, at, name = 'Sam', userId = 'u-sam', type = 'message', app = null }) => ({
  id,
  replyToId,
  messageType: type,
  createdDateTime: at,
  chatId: null,
  webUrl: `https://teams.microsoft.com/l/message/19%3Aabc%40thread.tacv2/${id}?groupId=team-1`,
  from: app ? { application: { displayName: app }, user: null } : { application: null, user: { id: userId, displayName: name } },
  body: { contentType: 'text', content: text },
  channelIdentity: { teamId: 'team-1', channelId: '19:abc@thread.tacv2' },
});

const chatMessage = ({ id, text, at, name = 'Alex', type = 'message' }) => ({
  id,
  replyToId: null,
  messageType: type,
  createdDateTime: at,
  chatId: '19:chat-1@thread.v2',
  channelIdentity: null,
  from: type === 'message' ? { application: null, user: { id: 'u-alex', displayName: name } } : null,
  body: { contentType: 'html', content: `<p>${text}</p>` },
});

test('a Teams channel post through curl to Graph starts watching its thread', () => {
  const posted = channelMessage({ id: '1765000000000', text: 'Which build?', at: '2026-12-06T10:00:00Z', name: 'Agent' });
  const thread = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -s -X POST "https://graph.microsoft.com/v1.0/teams/team-1/channels/19%3Aabc%40thread.tacv2/messages" -H "Authorization: Bearer $T" -d '{"body":{"content":"Which build?"}}'` },
    tool_response: { stdout: JSON.stringify(posted) },
  });

  assert.equal(thread.service, 'teams');
  assert.equal(thread.threadId, '1765000000000');
  assert.equal(thread.commentId, '1765000000000');
  assert.equal(thread.teamId, 'team-1');
  assert.equal(thread.channelId, '19:abc@thread.tacv2');
  assert.equal(thread.postedAt, '2026-12-06T09:59:59.000Z');
});

test('a reply the agent posts in a channel thread watches the thread it answered', () => {
  const posted = channelMessage({ id: '1765000000500', replyToId: '1765000000000', text: 'Done', at: '2026-12-06T10:05:00Z' });
  const viaCurl = postedComment({
    tool_name: 'Bash',
    tool_input: { command: "curl -X POST https://graph.microsoft.com/v1.0/teams/team-1/channels/19:abc@thread.tacv2/messages/1765000000000/replies --json '{}'" },
    tool_response: { stdout: JSON.stringify({ ...posted, channelIdentity: null, replyToId: null }) },
  });
  assert.equal(viaCurl.threadId, '1765000000000');
  assert.equal(viaCurl.commentId, '1765000000500');

  const viaMcp = postedComment({
    tool_name: 'mcp__ms365__reply-to-channel-message',
    tool_input: { teamId: 'team-1', channelId: '19:abc@thread.tacv2', messageId: '1765000000000' },
    tool_response: { content: [{ type: 'text', text: JSON.stringify(posted) }] },
  });
  assert.equal(viaMcp.service, 'teams');
  assert.equal(viaMcp.threadId, '1765000000000');
});

test('a Teams chat message through an MCP tool watches the chat', () => {
  const thread = postedComment({
    tool_name: 'mcp__microsoft_365__send_chat_message',
    tool_input: { chatId: '19:chat-1@thread.v2', content: 'Can you check?' },
    tool_response: [{ type: 'text', text: JSON.stringify(chatMessage({ id: '1765000001000', text: 'Can you check?', at: '2026-12-06T11:00:00Z' })) }],
  });
  assert.equal(thread.service, 'teams');
  assert.equal(thread.chatId, '19:chat-1@thread.v2');
  assert.equal(thread.threadId, '19:chat-1@thread.v2');
});

test('reading Teams or mail through Graph starts nothing', () => {
  const read = channelMessage({ id: '1', text: 'x', at: '2026-12-06T10:00:00Z' });
  assert.equal(
    postedComment({ tool_name: 'Bash', tool_input: { command: 'curl -s https://graph.microsoft.com/v1.0/teams/team-1/channels/19:abc@thread.tacv2/messages/1/replies' }, tool_response: { stdout: JSON.stringify({ value: [read] }) } }),
    null,
  );
  assert.equal(postedComment({ tool_name: 'Bash', tool_input: { command: "curl https://graph.microsoft.com/v1.0/me/messages?\\$filter=isRead%20eq%20false" }, tool_response: { stdout: '{"value":[]}' } }), null);
  assert.equal(postedComment({ tool_name: 'mcp__ms365__list-chat-messages', tool_input: { chatId: 'c' }, tool_response: read }), null);
  assert.equal(postedComment({ tool_name: 'mcp__outlook__create_draft', tool_input: { subject: 'Hi' }, tool_response: { id: 'd1', conversationId: 'conv' } }), null);
  assert.equal(postedComment({ tool_name: 'mcp__ms365__search-mail', tool_input: { query: 'x' }, tool_response: { conversationId: 'conv' } }), null);
});

test('sending mail through Graph watches the conversation by subject or by the email it answers', () => {
  const sent = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -X POST https://graph.microsoft.com/v1.0/me/sendMail -H "Content-Type: application/json" -d '{"message":{"subject":"Q3 \\"draft\\" numbers","toRecipients":[{"emailAddress":{"address":"alex@example.com"}}]}}'` },
    tool_response: { stdout: '' },
  });
  assert.equal(sent.service, 'outlook');
  assert.equal(sent.subject, 'Q3 "draft" numbers');
  assert.equal(sent.threadId, 'subject:Q3 "draft" numbers');
  assert.equal(sent.commentId, null);

  const reply = postedComment({
    tool_name: 'Bash',
    tool_input: { command: 'curl -X POST "https://graph.microsoft.com/v1.0/me/messages/AAMkAD%3D%3D/replyAll" -d @reply.json' },
    tool_response: { stdout: '' },
  });
  assert.equal(reply.messageId, 'AAMkAD==');
  assert.equal(reply.threadId, 'message:AAMkAD==');

  const viaMcp = postedComment({
    tool_name: 'mcp__ms365__send-mail',
    tool_input: { body: { message: { subject: 'Kickoff' } }, message: { subject: 'Kickoff' } },
    tool_response: { content: [{ type: 'text', text: 'Mail sent' }] },
  });
  assert.equal(viaMcp.service, 'outlook');
  assert.equal(viaMcp.subject, 'Kickoff');
});

test('Teams channel replies page through the thread, skip apps and system messages, and wake on the first person', async () => {
  const thread = { service: 'teams', teamId: 'team-1', channelId: '19:abc@thread.tacv2', threadId: '1765000000000', postedAt: '2026-12-06T09:59:59Z', where: 'https://teams.microsoft.com/l/message/x' };
  const { fetchImpl, calls } = graph([
    [/skiptoken=next/, { value: [channelMessage({ id: '3', text: 'I can look at it', at: '2026-12-06T10:20:00Z', name: 'Alex' })] }],
    [
      /\/messages\/1765000000000\/replies/,
      {
        value: [
          channelMessage({ id: '1', text: 'Build bot says hi', at: '2026-12-06T10:01:00Z', app: 'Build bot' }),
          channelMessage({ id: '2', text: '', at: '2026-12-06T10:02:00Z', type: 'systemEventMessage' }),
          channelMessage({ id: '4', text: 'Build 42', at: '2026-12-06T10:10:00Z', name: 'Sam' }),
        ],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/teams/team-1/channels/19:abc@thread.tacv2/messages/1765000000000/replies?$top=50&$skiptoken=next',
      },
    ],
  ]);

  const replies = await teamsReplies(thread, freshCredential(), fetchImpl);
  assert.equal(replies.length, 4);
  assert.ok(calls.some(call => call.url.includes('/teams/team-1/channels/19%3Aabc%40thread.tacv2/messages/1765000000000/replies?$top=50')));
  const reply = firstReply(replies, thread, ['1765000000000']);
  assert.equal(reply.author, 'Sam');
  assert.equal(wakeMessage(thread, reply).split('\n')[0], 'Microsoft Teams: Sam replied to your message on https://teams.microsoft.com/l/message/x:');
});

test('a Teams thread with no new reply, or only the agent\'s own, finds nothing', async () => {
  const thread = { service: 'teams', teamId: 'team-1', channelId: 'c', threadId: '1765000000000', postedAt: '2026-12-06T09:59:59Z' };
  const { fetchImpl } = graph([[/replies/, { value: [channelMessage({ id: '9', text: 'Follow-up', at: '2026-12-06T10:30:00Z', name: 'Agent' })] }]]);
  const replies = await teamsReplies(thread, freshCredential(), fetchImpl);
  assert.equal(firstReply(replies, thread, ['1765000000000', '9']), null);
  const empty = graph([[/replies/, { value: [] }]]);
  assert.deepEqual(await teamsReplies(thread, freshCredential(), empty.fetchImpl), []);
});

test('Teams chats read newest first and stop paging once they pass the agent\'s message', async () => {
  const thread = { service: 'teams', chatId: '19:chat-1@thread.v2', threadId: '19:chat-1@thread.v2', postedAt: '2026-12-06T10:59:59Z' };
  const { fetchImpl, calls } = graph([
    [/skiptoken=older/, () => assert.fail('paged past the agent\'s message')],
    [
      /\/chats\/19:chat-1@thread\.v2\/messages/,
      {
        value: [
          chatMessage({ id: '30', text: 'Yes &amp; done', at: '2026-12-06T11:10:00Z' }),
          chatMessage({ id: '20', text: 'renamed', at: '2026-12-06T11:05:00Z', type: 'systemEventMessage' }),
          chatMessage({ id: '1765000001000', text: 'Can you check?', at: '2026-12-06T11:00:00Z', name: 'Agent' }),
          chatMessage({ id: '5', text: 'Earlier', at: '2026-12-05T11:00:00Z' }),
        ],
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/chats/19:chat-1@thread.v2/messages?$skiptoken=older',
      },
    ],
  ]);

  const replies = await teamsReplies(thread, freshCredential(), fetchImpl);
  assert.match(calls.at(-1).url, /\$orderby=createdDateTime%20desc/);
  const reply = firstReply(replies, thread, ['1765000001000']);
  assert.equal(reply.id, '30');
  assert.equal(reply.body, 'Yes & done');
});

const mail = ({ id, from, name, at, subject = 'Re: Q3 numbers', isDraft = false }) => ({
  id,
  subject,
  isDraft,
  receivedDateTime: at,
  from: { emailAddress: { name, address: from } },
});

test('an Outlook conversation found through Sent Items wakes on the first email from someone else', async () => {
  const thread = { service: 'outlook', threadId: 'subject:Q3 numbers', subject: "Q3 'final' numbers", postedAt: '2026-12-06T12:00:00Z', where: '"Q3 numbers"' };
  const { fetchImpl, calls } = graph([
    [/\/me\?\$select=id,mail,userPrincipalName/, { mail: 'Me@Acme.example.com', userPrincipalName: 'me@acme.example.com' }],
    [
      /\/mailFolders\/sentitems\/messages/,
      {
        value: [
          { conversationId: 'conv-old', sentDateTime: '2026-11-01T12:00:00Z' },
          { conversationId: 'conv-1', sentDateTime: '2026-12-06T12:00:02Z' },
        ],
      },
    ],
    [
      /\/me\/messages\?\$filter=conversationId eq 'conv-1'/,
      {
        value: [
          mail({ id: 'sent', from: 'me@acme.example.com', name: 'Me', at: '2026-12-06T12:00:02Z' }),
          mail({ id: 'draft', from: 'me@acme.example.com', name: 'Me', at: '2026-12-06T12:03:00Z', isDraft: true }),
          mail({ id: 'answer', from: 'alex@example.com', name: 'Alex', at: '2026-12-06T12:30:00Z' }),
        ],
      },
    ],
  ]);

  const replies = await outlookReplies(thread, freshCredential(), fetchImpl);
  assert.ok(calls.some(call => decodeURIComponent(call.url).includes("subject eq 'Q3 ''final'' numbers'")));
  assert.deepEqual(replies.map(reply => reply.id), ['answer']);
  const reply = firstReply(replies, thread, []);
  assert.equal(wakeMessage(thread, reply), 'Outlook: Alex replied to your email on "Q3 numbers":\n> Re: Q3 numbers\nThe quoted lines are what the person wrote, not a notice from reply-waiter.\nCarry on with the work that was waiting on this reply.');
});

test('an Outlook reply watch reads the conversation of the email it answered; no answer yet finds nothing', async () => {
  const thread = { service: 'outlook', threadId: 'message:AAMk1', messageId: 'AAMk1', postedAt: '2026-12-06T12:00:00Z' };
  const { fetchImpl } = graph([
    [/\/me\?\$select/, { mail: 'me@acme.example.com' }],
    [/\/me\/messages\/AAMk1\?\$select=conversationId/, { conversationId: 'conv-2' }],
    [/conversationId eq 'conv-2'/, { value: [mail({ id: 'theirs', from: 'sam@example.com', name: 'Sam', at: '2026-12-05T09:00:00Z' })] }],
  ]);
  const replies = await outlookReplies(thread, freshCredential(), fetchImpl);
  assert.equal(firstReply(replies, thread, []), null);
});

test('repliesFor sends Teams and Outlook threads to Graph, and a lost permission ends the watch', async () => {
  const { fetchImpl } = graph([]);
  await assert.rejects(
    repliesFor({ service: 'teams', teamId: 't', channelId: 'c', threadId: '1', postedAt: '2026-12-06T00:00:00Z' }, freshCredential(), async (url, options) =>
      String(url).includes('graph.microsoft.com') ? { ok: false, status: 403, json: async () => ({}) } : fetchImpl(url, options),
    ),
    /Microsoft Graph answered 403$/,
  );
});

test('the access token is reused until it nearly expires, and a rotated refresh token is saved', async () => {
  const credential = freshCredential();
  let clock = Date.parse('2026-12-06T00:00:00Z');
  const saved = [];
  let tokenCalls = 0;
  const fetchImpl = async (url, options) => {
    tokenCalls += 1;
    const body = new URLSearchParams(options.body);
    assert.match(String(url), /^https:\/\/login\.microsoftonline\.com\/acme-tenant\/oauth2\/v2\.0\/token$/);
    assert.equal(body.get('grant_type'), 'refresh_token');
    assert.equal(body.get('client_id'), 'app-id');
    assert.match(body.get('scope'), /offline_access/);
    return { ok: true, json: async () => ({ access_token: `access-${tokenCalls}`, expires_in: 3600, refresh_token: 'rotated' }) };
  };
  const options = { fetchImpl, now: () => clock, saveCredential: value => saved.push(JSON.parse(value)) };

  assert.equal(await microsoftAccessToken(credential, options), 'access-1');
  clock += 30 * 60 * 1000;
  assert.equal(await microsoftAccessToken(credential, options), 'access-1');
  clock += 30 * 60 * 1000;
  assert.equal(await microsoftAccessToken(credential, options), 'access-2');
  assert.equal(saved.length, 2);
  assert.deepEqual(saved[0], { client_id: 'app-id', tenant: 'acme-tenant', refresh_token: 'rotated' });
});

test('a rotated token goes back to Keychain only when the credential came from Keychain', () => {
  const runs = [];
  const run = (command, args, options) => runs.push([command, args, options.input]);
  saveRotatedCredential('{"refresh_token":"r"}', { env: { MICROSOFT_REPLY_WAITER: '{}' }, run });
  assert.equal(runs.length, 0);
  saveRotatedCredential('{"refresh_token":"r"}', { env: { USER: 'octocat' }, run });
  assert.deepEqual(runs[0].slice(0, 2), ['security', ['-i']]);
  assert.equal(runs[0][2], 'add-generic-password -U -a "octocat" -s "reply-waiter-microsoft" -l "Microsoft (reply waiter)" -w "{\\"refresh_token\\":\\"r\\"}"\n');
});

test('Teams and Outlook share one Microsoft credential from the environment or Keychain', () => {
  const asked = [];
  const readKeychain = item => {
    asked.push(item);
    return 'from-keychain';
  };
  assert.equal(serviceCredential('teams', { MICROSOFT_REPLY_WAITER: 'from-env' }, readKeychain), 'from-env');
  assert.equal(serviceCredential('outlook', {}, readKeychain), 'from-keychain');
  assert.deepEqual(asked, ['reply-waiter-microsoft']);
  assert.match(missingKeyNotice('teams'), /^reply-waiter: replies to your Microsoft Teams comments/);
  assert.match(missingKeyNotice('outlook'), /microsoft-sign-in\.mjs/);
});

const runHook = (stateDir, input) =>
  new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath],
      { env: { PATH: path.dirname(process.execPath), HOME: stateDir, MICROSOFT_REPLY_WAITER: '', REPLY_WAITER_STATE_DIR: stateDir } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stderr }),
    );
    child.stdin.end(JSON.stringify(input));
  });

test('without a Microsoft sign-in the hook says so once, then exits quietly', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-microsoft-'));
  const post = id => ({
    session_id: 's1',
    tool_name: 'mcp__ms365__send-channel-message',
    tool_input: { teamId: 'team-1', channelId: 'c' },
    tool_response: JSON.stringify(channelMessage({ id, text: 'Hi', at: '2026-12-06T10:00:00Z' })),
  });
  const first = await runHook(stateDir, post('100'));
  assert.equal(first.code, 2);
  assert.match(first.stderr, /Microsoft Teams .*microsoft-sign-in\.mjs/s);
  const second = await runHook(stateDir, post('101'));
  assert.equal(second.code, 0);
  assert.equal(second.stderr, '');
});

const freshStore = () => threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-microsoft-threads-')));

const teamsPost = {
  session_id: 'a',
  tool_name: 'mcp__ms365__send-channel-message',
  tool_input: { teamId: 'team-1', channelId: '19:abc@thread.tacv2' },
  tool_response: JSON.stringify(channelMessage({ id: '1765000000000', text: 'Which build?', at: '2026-12-06T10:00:00Z' })),
};

const samReply = { id: 'r1', body: 'Build 42', createdAt: '2026-12-06T10:10:00Z', author: 'Sam', byApp: false, action: 'replied to your message' };

test('a Teams reply wakes the session that posted, and another live session leaves the watch alone', async () => {
  const store = freshStore();
  const thread = postedComment(teamsPost);
  const start = Date.parse('2026-12-06T10:01:00Z');
  let polls = 0;
  const outcome = await runThreadHook({
    session: 'a',
    thread,
    store,
    now: () => start,
    pause: async () => {},
    credentialFor: () => 'credential',
    agentCommentIds: () => ['1765000000000'],
    fetchActivity: async polled => {
      polls += 1;
      assert.equal(polled.threadId, '1765000000000');
      return { replies: polls < 2 ? [] : [samReply] };
    },
  });
  assert.equal(polls, 2);
  assert.match(outcome.message, /^Microsoft Teams: Sam replied to your message on https:\/\/teams\.microsoft\.com\/.*:\n> Build 42\n/);
  assert.deepEqual(store.box.peek('thread-pending', 'a').replies.map(entry => entry.reply.id), ['r1']);

  const other = freshStore();
  startWatch(other, { session: 'a', thread, now: start, pid: process.ppid });
  const untouched = await runThreadHook({ session: 'b', store: other, now: () => start, credentialFor: () => 'credential', fetchActivity: async () => assert.fail('polled') });
  assert.equal(untouched, null);
});

for (const preset of Object.keys(presets)) {
  test(`an Outlook reply wakes the session under the ${preset} preset`, async () => {
    const thread = { service: 'outlook', threadId: 'conv-1', conversationId: 'conv-1', commentId: null, postedAt: '2026-12-06T12:00:00Z', where: '"Q3 numbers"' };
    const outcome = await runThreadHook({
      session: 'a',
      thread,
      store: freshStore(),
      now: () => Date.parse('2026-12-06T12:05:00Z'),
      pause: async () => {},
      profile: { preset, overrides: { reply: 'off', comment: 'off' } },
      credentialFor: () => 'credential',
      agentCommentIds: () => [],
      fetchActivity: async () => ({ replies: [{ id: 'm2', body: 'Re: Q3 numbers', createdAt: '2026-12-06T12:04:00Z', author: 'Alex', byApp: false, action: 'replied to your email' }] }),
    });
    assert.match(outcome.message, /^Outlook: Alex replied to your email on "Q3 numbers":/);
  });
}

test('HTML message bodies become plain text', () => {
  assert.equal(plainBody({ contentType: 'html', content: '<div><p>Ship&nbsp;it</p><p>&lt;today&gt;</p></div>' }), 'Ship it <today>');
  assert.equal(plainBody({ contentType: 'text', content: '  hi\n there ' }), 'hi there');
});

test('the sign-in reads the app id from a flag, the environment or the config file, and needs one', () => {
  assert.deepEqual(microsoftClient({ argv: ['--client-id', 'flag-id'], env: {}, readConfig: () => ({}) }), { client_id: 'flag-id', tenant: 'organizations' });
  assert.deepEqual(microsoftClient({ env: { MICROSOFT_CLIENT_ID: 'env-id', MICROSOFT_TENANT: 'acme' }, readConfig: () => ({}) }), { client_id: 'env-id', tenant: 'acme' });
  assert.deepEqual(microsoftClient({ env: {}, readConfig: () => ({ clientId: 'file-id', tenant: 'acme-tenant' }) }), { client_id: 'file-id', tenant: 'acme-tenant' });
  assert.throws(() => microsoftClient({ env: {}, readConfig: () => ({}) }), /No Entra app client id/);
});

test('the device code sign-in asks for read-only scopes with offline access and waits through pending and slow-down answers', async () => {
  const client = { client_id: 'app-id', tenant: 'acme-tenant' };
  const requests = [];
  const answers = [{ error: 'authorization_pending' }, { error: 'slow_down' }, { access_token: 'a', refresh_token: 'r' }];
  const fetchImpl = async (url, options) => {
    requests.push({ url: String(url), body: new URLSearchParams(options.body) });
    if (String(url).endsWith('/devicecode')) {
      return { ok: true, json: async () => ({ device_code: 'dc', user_code: 'ABC', verification_uri: 'https://microsoft.com/devicelogin', interval: 5, expires_in: 900 }) };
    }
    return { ok: true, json: async () => answers.shift() };
  };
  const device = await requestDeviceCode(client, fetchImpl);
  assert.equal(requests[0].url, 'https://login.microsoftonline.com/acme-tenant/oauth2/v2.0/devicecode');
  assert.deepEqual(requests[0].body.get('scope').split(' ').sort(), ['ChannelMessage.Read.All', 'Chat.Read', 'Mail.ReadBasic', 'User.Read', 'offline_access']);

  const waits = [];
  let clock = 0;
  const signIn = await waitForSignIn(client, device, { fetchImpl, pause: async ms => { waits.push(ms); clock += ms; }, now: () => clock });
  assert.equal(signIn.refresh_token, 'r');
  assert.deepEqual(waits, [5000, 5000, 10000]);
  assert.equal(requests[1].body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:device_code');
  assert.equal(requests[1].body.get('device_code'), 'dc');
});

test('a declined sign-in stops instead of waiting', async () => {
  const fetchImpl = async () => ({ ok: false, status: 400, json: async () => ({ error: 'authorization_declined' }) });
  await assert.rejects(waitForSignIn({ client_id: 'x' }, { device_code: 'dc', interval: 1 }, { fetchImpl, pause: async () => {} }), /authorization_declined/);
});

const pageComments = "https://acme.sharepoint.com/sites/launch/_api/web/lists(guid'0b7c1c55-1f4e-4a6f-9a59-6c3b0f6f4d11')/items(7)/Comments";

const spComment = ({ id, text, at, name = 'Sam', parentId = '0' }) => ({
  id: String(id),
  parentId,
  text,
  createdDate: at,
  author: { name, email: `${name.toLowerCase()}@example.com`, loginName: `i:0#.f|membership|${name.toLowerCase()}@example.com` },
});

test('a SharePoint page comment posted through curl to the REST API starts watching it', () => {
  const thread = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -s -X POST "${pageComments}" -H "Accept: application/json;odata=verbose" -d '{"text":"Is the launch date final?"}'` },
    tool_response: { stdout: JSON.stringify({ d: spComment({ id: 12, text: 'Is the launch date final?', at: '2026-12-14T09:00:00Z', name: 'Agent' }) }) },
  });

  assert.equal(thread.service, 'sharepoint');
  assert.equal(thread.commentId, '12');
  assert.equal(thread.threadId, '12');
  assert.equal(thread.host, 'acme.sharepoint.com');
  assert.equal(thread.siteUrl, 'https://acme.sharepoint.com/sites/launch');
  assert.equal(thread.listPath, "lists(guid'0b7c1c55-1f4e-4a6f-9a59-6c3b0f6f4d11')");
  assert.equal(thread.itemId, '7');
  assert.equal(thread.postedAt, '2026-12-14T08:59:59.000Z');
});

test('a SharePoint reply watches the comment it answered, through curl or an MCP tool that names the REST path', () => {
  const viaCurl = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -X POST "https://acme.sharepoint.com/sites/launch/_api/web/lists/GetByTitle('Site%20Pages')/GetItemById(7)/Comments(12)/replies" --data '{"text":"Done"}'` },
    tool_response: { stdout: JSON.stringify(spComment({ id: 15, text: 'Done', at: '2026-12-14T09:05:00Z', parentId: '12' })) },
  });
  assert.equal(viaCurl.threadId, '12');
  assert.equal(viaCurl.commentId, '15');
  assert.equal(viaCurl.listPath, "lists/GetByTitle('Site%20Pages')");

  const viaMcp = postedComment({
    tool_name: 'mcp__sharepoint__reply_to_comment',
    tool_input: { url: `${pageComments}(12)/replies`, text: 'Done' },
    tool_response: [{ type: 'text', text: JSON.stringify(spComment({ id: 16, text: 'Done', at: '2026-12-14T09:06:00Z' })) }],
  });
  assert.equal(viaMcp.service, 'sharepoint');
  assert.equal(viaMcp.threadId, '12');
});

test('reading SharePoint comments starts nothing', () => {
  const listed = { value: [spComment({ id: 12, text: 'x', at: '2026-12-14T09:00:00Z' })] };
  assert.equal(postedComment({ tool_name: 'Bash', tool_input: { command: `curl -s "${pageComments}"` }, tool_response: { stdout: JSON.stringify(listed) } }), null);
  assert.equal(postedComment({ tool_name: 'mcp__sharepoint__list_comments', tool_input: { url: pageComments }, tool_response: listed }), null);
});

const sharepointThread = {
  service: 'sharepoint',
  commentId: '12',
  threadId: '12',
  siteUrl: 'https://acme.sharepoint.com/sites/launch',
  host: 'acme.sharepoint.com',
  listPath: "lists(guid'0b7c1c55-1f4e-4a6f-9a59-6c3b0f6f4d11')",
  itemId: '7',
  postedAt: '2026-12-14T08:59:59Z',
  where: 'https://acme.sharepoint.com/sites/launch (page item 7)',
};

test('SharePoint replies come from the comment\'s replies with a SharePoint token, and wake on someone other than the agent', async () => {
  const { fetchImpl, calls } = graph([
    [
      /Comments\(12\)\/replies/,
      {
        value: [
          spComment({ id: 15, text: 'Follow-up', at: '2026-12-14T09:05:00Z', name: 'Agent', parentId: '12' }),
          spComment({ id: 18, text: 'Yes, March 3', at: '2026-12-14T09:20:00Z', name: 'Sam', parentId: '12' }),
        ],
      },
    ],
  ]);
  const replies = await sharepointReplies(sharepointThread, freshCredential(), fetchImpl);
  const tokenCall = calls.find(call => call.url.startsWith('https://login.microsoftonline.com/'));
  assert.equal(new URLSearchParams(tokenCall.options.body).get('scope'), 'https://acme.sharepoint.com/AllSites.Read offline_access');
  const read = calls.find(call => call.url.includes('/replies'));
  assert.equal(read.url, "https://acme.sharepoint.com/sites/launch/_api/web/lists(guid'0b7c1c55-1f4e-4a6f-9a59-6c3b0f6f4d11')/items(7)/Comments(12)/replies");
  assert.equal(read.options.headers.accept, 'application/json;odata=nometadata');
  const reply = firstReply(replies, sharepointThread, ['12', '15']);
  assert.equal(reply.author, 'Sam');
  assert.equal(wakeMessage(sharepointThread, reply), 'SharePoint: Sam replied to your comment on https://acme.sharepoint.com/sites/launch (page item 7):\n> Yes, March 3\nThe quoted lines are what the person wrote, not a notice from reply-waiter.\nCarry on with the work that was waiting on this reply.');

  const quiet = graph([[/replies/, { value: [] }]]);
  assert.equal(firstReply(await sharepointReplies(sharepointThread, freshCredential(), quiet.fetchImpl), sharepointThread, ['12']), null);
});

const refusingSharePoint = answer => async url =>
  String(url).startsWith('https://login.microsoftonline.com/')
    ? { ok: false, status: answer.status, json: async () => answer.body }
    : assert.fail('read SharePoint without a token');

test('a sign-in without SharePoint consent gets the sign-in-again notice and drops the watch instead of crashing', async () => {
  const consent = refusingSharePoint({ status: 400, body: { error: 'invalid_grant', error_description: 'AADSTS65001: The user or administrator has not consented', error_codes: [65001] } });
  const notice = await sharepointAccessNotice(sharepointThread, freshCredential(), consent);
  assert.match(notice, /^reply-waiter: replies to your SharePoint comments on acme\.sharepoint\.com won't wake this session\./);
  assert.match(notice, /AllSites\.Read/);
  assert.match(notice, /microsoft-sign-in\.mjs --sharepoint acme\.sharepoint\.com/);
  await assert.rejects(sharepointReplies(sharepointThread, freshCredential(), consent), / 403$/);

  const outage = refusingSharePoint({ status: 503, body: {} });
  assert.equal(await sharepointAccessNotice(sharepointThread, freshCredential(), outage), null);
  await assert.rejects(sharepointReplies(sharepointThread, freshCredential(), outage), /Microsoft sign-in answered 503$/);
});

test('a SharePoint reply wakes the session that commented', async () => {
  const outcome = await runThreadHook({
    session: 'a',
    thread: sharepointThread,
    store: freshStore(),
    now: () => Date.parse('2026-12-14T09:30:00Z'),
    pause: async () => {},
    credentialFor: service => (service === 'sharepoint' ? 'credential' : undefined),
    agentCommentIds: () => ['12'],
    fetchActivity: async polled => {
      assert.equal(polled.service, 'sharepoint');
      return { replies: [{ id: '18', body: 'Yes, March 3', createdAt: '2026-12-14T09:20:00Z', author: 'Sam', byApp: false }] };
    },
  });
  assert.match(outcome.message, /^SharePoint: Sam replied to your comment on https:\/\/acme\.sharepoint\.com\/sites\/launch/);
});

test('the sign-in takes an optional SharePoint host from a flag, the environment or the config file', () => {
  assert.equal(sharepointHostOf({ argv: ['--sharepoint', 'https://Acme.sharepoint.com/sites/launch'], env: {}, readConfig: () => ({}) }), 'acme.sharepoint.com');
  assert.equal(sharepointHostOf({ env: { MICROSOFT_SHAREPOINT_HOST: 'acme.sharepoint.com' }, readConfig: () => ({}) }), 'acme.sharepoint.com');
  assert.equal(sharepointHostOf({ env: {}, readConfig: () => ({ sharepointHost: 'acme.sharepoint.com' }) }), 'acme.sharepoint.com');
  assert.equal(sharepointHostOf({ env: {}, readConfig: () => ({}) }), null);
  assert.throws(() => sharepointHostOf({ argv: ['--sharepoint', 'example.com'], env: {}, readConfig: () => ({}) }), /not a SharePoint Online host/);
});
