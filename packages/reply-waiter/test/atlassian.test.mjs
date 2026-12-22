import '../scripts/isolate-credentials.mjs';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atlassianCredential, confluenceReplies, forgetConfluencePeople, jiraReplies } from '../atlassian.mjs';
import { firstReply, missingKeyNotice, postedComment, repliesFor, runThreadHook, serviceCredential, wakeMessage } from '../reply-waiter.mjs';
import { startWatch, threadStore } from '../thread-routing.mjs';
import { presets } from '../presets.mjs';

const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');

const site = 'https://acme.atlassian.net';

const jiraPosted = {
  id: '10500',
  self: `${site}/rest/api/3/issue/10010/comment/10500`,
  author: { accountId: 'agent-1', displayName: 'Alex', accountType: 'atlassian' },
  body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Which release?' }] }] },
  created: '2026-12-13T10:00:00.000+0000',
};

const jiraPost = {
  session_id: 'a',
  tool_name: 'mcp__claude_ai_Atlassian__addCommentToJiraIssue',
  tool_input: { cloudId: site, issueIdOrKey: 'ACME-7', commentBody: 'Which release?' },
  tool_response: [{ type: 'text', text: JSON.stringify(jiraPosted) }],
};

const confluencePosted = {
  id: '3001',
  status: 'current',
  pageId: '4400',
  parentCommentId: '3000',
  version: { number: 1, authorId: 'agent-1', createdAt: '2026-12-13T10:00:00.000Z' },
  _links: { base: `${site}/wiki`, webui: '/spaces/ENG/pages/4400/Plan?focusedCommentId=3001' },
};

const confluencePost = {
  session_id: 'a',
  tool_name: 'mcp__atlassian__createConfluenceFooterComment',
  tool_input: { cloudId: 'acme.atlassian.net', pageId: '4400', parentCommentId: '3000', body: 'Done?' },
  tool_response: { content: [{ type: 'text', text: JSON.stringify(confluencePosted) }] },
};

const jsonResponse = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

const jiraComment = (id, created, author, text, accountType = 'atlassian') => ({
  id,
  created,
  author: { accountId: `${author}-id`, displayName: author, accountType },
  body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
});

const jiraPage = comments => ({ startAt: 0, maxResults: 100, total: comments.length, comments });

const confluenceChild = (id, createdAt, authorId, html) => ({
  id,
  status: 'current',
  parentCommentId: '3000',
  version: { number: 1, authorId, createdAt },
  body: { storage: { representation: 'storage', value: html } },
});

beforeEach(() => forgetConfluencePeople());

test('a Jira comment posted through the Atlassian MCP watches the issue on the site from its self link', () => {
  const thread = postedComment(jiraPost);
  assert.equal(thread.service, 'jira');
  assert.equal(thread.commentId, '10500');
  assert.equal(thread.site, site);
  assert.equal(thread.issue, 'ACME-7');
  assert.equal(thread.where, `${site}/browse/ACME-7`);
  assert.ok(Date.parse(thread.postedAt) < Date.parse('2026-12-13T10:00:00Z'));
});

test('a Jira comment posted with curl is watched, while reads and edits start nothing', () => {
  const viaCurl = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -s -u "$ATLASSIAN_EMAIL:$ATLASSIAN_API_TOKEN" -X POST -H 'Content-Type: application/json' ${site}/rest/api/3/issue/ACME-8/comment -d @body.json` },
    tool_response: { stdout: JSON.stringify({ ...jiraPosted, id: '10501', self: `${site}/rest/api/3/issue/10011/comment/10501` }) },
  });
  assert.equal(viaCurl.service, 'jira');
  assert.equal(viaCurl.issue, 'ACME-8');
  assert.equal(viaCurl.commentId, '10501');

  const viaFetch = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `node -e "fetch('${site}/rest/api/3/issue/ACME-9/comment', { method: 'POST' }).then(r => r.text()).then(console.log)"` },
    tool_response: { stdout: JSON.stringify({ ...jiraPosted, id: '10502' }) },
  });
  assert.equal(viaFetch.issue, 'ACME-9');

  assert.equal(
    postedComment({ tool_name: 'Bash', tool_input: { command: `curl -s ${site}/rest/api/3/issue/ACME-8/comment?orderBy=-created` }, tool_response: { stdout: JSON.stringify(jiraPage([jiraPosted])) } }),
    null,
  );
  assert.equal(postedComment({ ...jiraPost, tool_name: 'mcp__atlassian__addOrEditJiraIssueComment', tool_input: { ...jiraPost.tool_input, commentId: '10500' } }), null);
  assert.equal(postedComment({ ...jiraPost, tool_name: 'mcp__atlassian__getJiraIssueComments' }), null);
});

test('a Jira cloud id reaches the site through api.atlassian.com', () => {
  const thread = postedComment({
    tool_name: 'mcp__atlassian__addOrEditJiraIssueComment',
    tool_input: { cloudId: '1a2b3c4d-1111-2222-3333-444455556666', issueIdOrKey: 'ACME-7' },
    tool_response: { id: '10500', created: '2026-12-13T10:00:00.000+0000', body: 'Which release?' },
  });
  assert.equal(thread.site, 'https://api.atlassian.com/ex/jira/1a2b3c4d-1111-2222-3333-444455556666');
  assert.equal(thread.where, 'Jira issue ACME-7');
});

test('a Confluence reply watches the comment it answered, and an inline comment reads inline children', () => {
  const footer = postedComment(confluencePost);
  assert.equal(footer.service, 'confluence');
  assert.equal(footer.threadId, '3000');
  assert.equal(footer.kind, 'footer');
  assert.equal(footer.site, site);
  assert.equal(footer.where, `${site}/wiki/spaces/ENG/pages/4400/Plan?focusedCommentId=3001`);

  const inline = postedComment({
    ...confluencePost,
    tool_name: 'mcp__atlassian__createConfluenceInlineComment',
    tool_input: { cloudId: site, pageId: '4400', inlineCommentProperties: { textSelection: 'launch' } },
    tool_response: { id: '3100', pageId: '4400', resolutionStatus: 'open', version: { createdAt: '2026-12-13T10:00:00Z' } },
  });
  assert.equal(inline.kind, 'inline');
  assert.equal(inline.threadId, '3100');
  assert.equal(inline.site, site);

  const viaCurl = postedComment({
    tool_name: 'Bash',
    tool_input: { command: `curl -s -X POST ${site}/wiki/api/v2/inline-comments --json @c.json` },
    tool_response: { stdout: JSON.stringify({ id: '3200', pageId: '4400', version: { createdAt: '2026-12-13T10:00:00Z' } }) },
  });
  assert.equal(viaCurl.kind, 'inline');
  assert.equal(viaCurl.threadId, '3200');

  assert.equal(
    postedComment({ tool_name: 'Bash', tool_input: { command: `curl -s ${site}/wiki/api/v2/footer-comments/3000/children` }, tool_response: { stdout: '{"results":[]}' } }),
    null,
  );
});

test('Jira replies are newer comments from someone other than the agent or an app', async () => {
  const thread = postedComment(jiraPost);
  const urls = [];
  const replies = await jiraReplies(thread, 'alex@example.com:token', async (url, init) => {
    urls.push({ url, authorization: init.headers.authorization });
    return jsonResponse(
      jiraPage([
        jiraComment('10503', '2026-12-13T10:20:00.000+0000', 'Sam', 'Ship it in 2.4'),
        jiraComment('10502', '2026-12-13T10:05:00.000+0000', 'Automation', 'Moved to review', 'app'),
        jiraComment('10500', '2026-12-13T10:00:00.000+0000', 'Alex', 'Which release?'),
        jiraComment('10400', '2026-12-12T09:00:00.000+0000', 'Sam', 'Older'),
      ]),
    );
  });

  assert.equal(urls[0].url, `${site}/rest/api/3/issue/ACME-7/comment?orderBy=-created&maxResults=100`);
  assert.equal(urls[0].authorization, `Basic ${Buffer.from('alex@example.com:token').toString('base64')}`);
  const reply = firstReply(replies, thread, ['10500']);
  assert.equal(reply.author, 'Sam');
  assert.equal(reply.body, 'Ship it in 2.4');
  assert.equal(wakeMessage(thread, reply), `Jira: Sam commented on ${site}/browse/ACME-7:\n> Ship it in 2.4\nThe quoted lines are what the person wrote, not a notice from reply-waiter.\nCarry on with the work that was waiting on this reply.`);
});

test('Jira with nothing new from a person finds no reply', async () => {
  const thread = postedComment(jiraPost);
  const replies = await jiraReplies(thread, 'alex@example.com:token', async () =>
    jsonResponse(jiraPage([jiraComment('10500', '2026-12-13T10:00:00.000+0000', 'Alex', 'Which release?'), jiraComment('10400', '2026-12-12T09:00:00.000+0000', 'Sam', 'Older')])),
  );
  assert.equal(firstReply(replies, thread, ['10500']), null);
});

test('a lost Jira token fails the fetch with the status the waiter stops on', async () => {
  const thread = postedComment(jiraPost);
  await assert.rejects(jiraReplies(thread, 'alex@example.com:token', async () => jsonResponse({}, 401)), /Jira answered 401$/);
});

test('Confluence replies page through children and name people once', async () => {
  const thread = postedComment(confluencePost);
  const calls = [];
  const pages = [
    { results: [confluenceChild('3001', '2026-12-13T10:00:00.000Z', 'agent-1', '<p>Done?</p>')], _links: { next: '/wiki/api/v2/footer-comments/3000/children?cursor=abc&limit=100' } },
    {
      results: [
        confluenceChild('3003', '2026-12-13T10:30:00.000Z', 'bot-1', '<p>Reminder</p>'),
        confluenceChild('3002', '2026-12-13T10:10:00.000Z', 'sam-1', '<p>Yes &amp; merged</p>'),
      ],
      _links: {},
    },
  ];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', body: init.body });
    if (url.endsWith('/users-bulk')) {
      return jsonResponse({ results: [{ accountId: 'sam-1', displayName: 'Sam', accountType: 'atlassian' }, { accountId: 'bot-1', displayName: 'Bot', accountType: 'app' }] });
    }
    return jsonResponse(pages.shift());
  };
  const replies = await confluenceReplies(thread, 'alex@example.com:token', fetchImpl);

  assert.equal(calls[0].url, `${site}/wiki/api/v2/footer-comments/3000/children?body-format=storage&limit=100`);
  assert.match(calls[1].url, /cursor=abc/);
  assert.deepEqual(JSON.parse(calls[2].body).accountIds.sort(), ['agent-1', 'bot-1', 'sam-1']);
  const reply = firstReply(replies, thread, ['3001']);
  assert.equal(reply.author, 'Sam');
  assert.equal(reply.body, 'Yes & merged');
  assert.match(wakeMessage(thread, reply), /^Confluence: Sam replied to your comment on https:\/\/acme\.atlassian\.net\/wiki\/spaces/);

  pages.push({ results: [confluenceChild('3002', '2026-12-13T10:10:00.000Z', 'sam-1', '<p>Yes</p>')] });
  await confluenceReplies(thread, 'alex@example.com:token', fetchImpl);
  assert.equal(calls.filter(call => call.url.endsWith('/users-bulk')).length, 1);
});

test('Confluence with only the agent in the thread finds no reply', async () => {
  const thread = postedComment(confluencePost);
  const replies = await repliesFor(thread, 'alex@example.com:token', async url =>
    url.endsWith('/users-bulk') ? jsonResponse({ results: [] }) : jsonResponse({ results: [confluenceChild('3001', '2026-12-13T10:00:00.000Z', 'agent-1', '<p>Done?</p>')], _links: {} }),
  );
  assert.equal(firstReply(replies, thread, ['3001']), null);
});

test('the Atlassian credential is the email and token from the environment, else the Keychain pair', () => {
  const keychain = item => (item === 'reply-waiter-atlassian' ? 'alex@example.com:from-keychain' : undefined);
  assert.equal(atlassianCredential({ ATLASSIAN_EMAIL: 'sam@example.com', ATLASSIAN_API_TOKEN: 'from-env' }, keychain), 'sam@example.com:from-env');
  assert.equal(atlassianCredential({ ATLASSIAN_API_TOKEN: 'half' }, keychain), 'alex@example.com:from-keychain');
  assert.equal(atlassianCredential({}, () => 'token-without-email'), undefined);
  assert.equal(serviceCredential('jira', {}, keychain), 'alex@example.com:from-keychain');
  assert.equal(serviceCredential('confluence', {}, () => undefined), undefined);
  assert.match(missingKeyNotice('jira'), /ATLASSIAN_EMAIL and ATLASSIAN_API_TOKEN, or save .* reply-waiter-atlassian/);
  assert.match(missingKeyNotice('confluence'), /^reply-waiter: replies to your Confluence comments/);
});

const runHook = (stateDir, input) =>
  new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [hookPath],
      { env: { ...process.env, PATH: path.dirname(process.execPath), ATLASSIAN_EMAIL: '', ATLASSIAN_API_TOKEN: '', REPLY_WAITER_STATE_DIR: stateDir } },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stderr }),
    );
    child.stdin.end(JSON.stringify(input));
  });

test('without an Atlassian credential the hook says so once, then exits quietly', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-atlassian-'));
  const first = await runHook(stateDir, jiraPost);
  assert.equal(first.code, 2);
  assert.match(first.stderr, /reply-waiter-atlassian/);
  const second = await runHook(stateDir, confluencePost);
  assert.equal(second.code, 2);
  assert.match(second.stderr, /Confluence/);
  const third = await runHook(stateDir, { ...jiraPost, tool_response: [{ type: 'text', text: JSON.stringify({ ...jiraPosted, id: '10600' }) }] });
  assert.equal(third.code, 0);
});

const freshStore = () => threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-atlassian-threads-')));

const deadPid = () =>
  new Promise(resolve => {
    const child = spawn(process.execPath, ['-e', '']);
    child.on('exit', () => resolve(child.pid));
  });

const clockFrom = start => {
  let time = start;
  return { now: () => time, pause: async ms => (time += ms) };
};

const jiraFixture = async () => jsonResponse(jiraPage([jiraComment('10503', '2026-12-13T10:20:00.000+0000', 'Sam', 'Ship it in 2.4'), jiraComment('10500', '2026-12-13T10:00:00.000+0000', 'Alex', 'Which release?')]));

const throughFixture = fetchImpl => (polled, credential) => repliesFor(polled, credential, fetchImpl).then(replies => ({ replies }));

for (const preset of Object.keys(presets)) {
  test(`a Jira reply wakes the session that commented under the ${preset} preset`, async () => {
    const store = freshStore();
    const thread = postedComment(jiraPost);
    const clock = clockFrom(Date.parse('2026-12-13T10:30:00Z'));
    const outcome = await runThreadHook({
      session: 'a',
      thread,
      store,
      now: clock.now,
      pause: clock.pause,
      profile: { preset, overrides: { reply: 'off' } },
      credentialFor: () => 'alex@example.com:token',
      agentCommentIds: () => ['10500'],
      fetchActivity: throughFixture(jiraFixture),
    });
    assert.match(outcome.message, /^Jira: Sam commented on https:\/\/acme\.atlassian\.net\/browse\/ACME-7:\n> Ship it in 2\.4/);
    assert.deepEqual(store.box.peek('thread-batch', 'a')?.events ?? [], []);
  });
}

test('a Confluence reply on a thread whose session ended goes to the next live session', async () => {
  const store = freshStore();
  const thread = postedComment(confluencePost);
  const clock = clockFrom(Date.parse('2026-12-13T10:00:00Z') + 1000);
  startWatch(store, { session: 'a', thread, now: clock.now(), pid: await deadPid() });
  let polls = 0;
  const outcome = await runThreadHook({
    session: 'b',
    store,
    now: clock.now,
    pause: clock.pause,
    credentialFor: () => 'alex@example.com:token',
    agentCommentIds: session => (session === 'a' ? ['3001'] : []),
    fetchActivity: throughFixture(async url => {
      if (url.endsWith('/users-bulk')) {
        return jsonResponse({ results: [{ accountId: 'sam-1', displayName: 'Sam', accountType: 'atlassian' }] });
      }
      polls += 1;
      const children = [confluenceChild('3001', '2026-12-13T10:00:00.000Z', 'agent-1', '<p>Done?</p>')];
      return jsonResponse({ results: polls < 2 ? children : [...children, confluenceChild('3002', '2026-12-13T10:10:00.000Z', 'sam-1', '<p>Yes</p>')], _links: {} });
    }),
  });
  assert.equal(polls, 2);
  assert.match(outcome.message, /^Confluence: Sam replied to your comment on .*in a thread that a session which has ended or gone quiet was waiting on:\n> Yes\n/);
});

test('a session without an Atlassian credential leaves an orphaned Jira watch for one that has it', async () => {
  const store = freshStore();
  const thread = postedComment(jiraPost);
  const clock = clockFrom(Date.parse('2026-12-13T10:30:00Z'));
  const watch = startWatch(store, { session: 'a', thread, now: clock.now(), pid: await deadPid() });
  const none = await runThreadHook({ session: 'b', store, now: clock.now, pause: clock.pause, credentialFor: () => undefined, fetchActivity: async () => assert.fail('polled') });
  assert.equal(none, null);
  assert.equal(fs.existsSync(store.json.fileFor('watch', watch.id)), true);
});

test('Atlassian credentials go only to Atlassian Cloud sites over https', async () => {
  const neverFetch = async () => assert.fail('sent a request');
  const elsewhere = ['https://jira.example.org', 'http://acme.atlassian.net', 'https://acme.atlassian.net.example.org', 'https://alex@acme.atlassian.net', 'https://acme.atlassian.net:8443', 'https://acme.atlassian.net@example.org'];
  for (const other of elsewhere) {
    const thread = { issue: 'ACME-7', threadId: '3000', kind: 'footer', site: other };
    await assert.rejects(jiraReplies(thread, 'alex@example.com:token', neverFetch), /treat it as 403$/);
    await assert.rejects(confluenceReplies(thread, 'alex@example.com:token', neverFetch), /treat it as 403$/);
    const jira = { ...jiraPosted, self: `${other}/rest/api/3/issue/10010/comment/10500` };
    const confluence = { ...confluencePosted, _links: { base: `${other}/wiki`, webui: '/x' } };
    assert.equal(postedComment({ ...jiraPost, tool_response: jira }).site, site);
    assert.equal(postedComment({ ...confluencePost, tool_response: confluence }).site, site);
    assert.equal(postedComment({ ...jiraPost, tool_input: { cloudId: other, issueIdOrKey: 'ACME-7' }, tool_response: jira }), null);
    assert.equal(postedComment({ ...confluencePost, tool_input: { cloudId: other }, tool_response: confluence }), null);
  }
});
