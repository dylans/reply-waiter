import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { firstReply, gitlabActivity, gitlabFetch, gitlabReplies, postedComment, serviceCredential, wakeMessage } from '../reply-waiter.mjs';

const noteUrl = 'https://gitlab.com/acme/widgets/-/merge_requests/12#note_501';

const glabNote = (stdout, command = 'glab mr note 12 -m "Which branch?"') => ({
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout, stderr: '' },
});

test('a glab note in Bash starts watching that GitLab thread', () => {
  const thread = postedComment(glabNote(`${noteUrl}\n`));

  assert.equal(thread.service, 'gitlab');
  assert.equal(thread.commentId, '501');
  assert.equal(thread.threadId, '501');
  assert.equal(thread.host, 'https://gitlab.com');
  assert.equal(thread.project, 'acme/widgets');
  assert.equal(thread.kind, 'merge_requests');
  assert.equal(thread.iid, '12');
  assert.equal(thread.where, 'https://gitlab.com/acme/widgets/-/merge_requests/12');
});

test('an issue note in a nested group is watched too', () => {
  const thread = postedComment(
    glabNote('https://gitlab.com/acme/tools/widgets/-/issues/7#note_88', 'glab issue note 7 -m "Repro?"'),
  );

  assert.equal(thread.project, 'acme/tools/widgets');
  assert.equal(thread.kind, 'issues');
});

test('other shell commands and glab commands that post nothing are ignored', () => {
  assert.equal(postedComment(glabNote(`${noteUrl}\n`, 'cat notes.txt')), null);
  assert.equal(postedComment(glabNote('no link here')), null);
  assert.equal(postedComment({ tool_name: 'Read', tool_input: {}, tool_response: noteUrl }), null);
});

const discussionsPage = (discussions, nextPage = '') => ({
  ok: true,
  json: async () => discussions,
  headers: { get: name => (name === 'x-next-page' ? nextPage : null) },
});

test('GitLab replies come from every discussion page, with system notes marked as app notes', async () => {
  const thread = postedComment(glabNote(`${noteUrl}\n`));
  const requested = [];
  const pages = {
    1: discussionsPage(
      [
        {
          notes: [
            { id: 501, body: 'Which branch?', created_at: '2026-12-05T10:00:00Z', author: { name: 'Agent' } },
            { id: 502, body: 'main', created_at: '2026-12-05T10:05:00Z', author: { name: 'Sam' } },
          ],
        },
      ],
      '2',
    ),
    2: discussionsPage([
      { notes: [{ id: 600, body: 'added 1 commit', created_at: '2026-12-05T10:01:00Z', system: true, author: { name: 'Sam' } }] },
    ]),
  };
  const fetchImpl = async (url, options) => {
    requested.push([url, options.headers.authorization]);
    return pages[new URL(url).searchParams.get('page')];
  };

  const replies = await gitlabReplies(thread, 'token-1', fetchImpl);

  assert.equal(requested[0][0].startsWith('https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/12/discussions'), true);
  assert.equal(requested[0][1], 'Bearer token-1');
  assert.equal(requested.length, 2);
  assert.deepEqual(
    replies.map(reply => [reply.id, reply.byApp, reply.inThread]),
    [
      ['501', false, true],
      ['502', false, true],
      ['600', true, false],
    ],
  );
  const reply = firstReply(replies, { ...thread, postedAt: '2026-12-05T10:00:30Z' }, ['501']);
  assert.equal(reply.id, '502');
});

test('a reply in the thread reads as a reply, a new comment elsewhere as a comment', () => {
  const thread = postedComment(glabNote(`${noteUrl}\n`));
  const reply = { author: 'Sam', body: 'main', inThread: true };

  assert.match(wakeMessage(thread, reply), /^GitLab: Sam replied to your comment on https:\/\/gitlab.com\/acme\/widgets\/-\/merge_requests\/12:/);
  assert.match(wakeMessage(thread, { ...reply, inThread: false }), /^GitLab: Sam commented on /);
});

test('the GitLab token falls back to glab\'s own sign-in after the environment and Keychain', () => {
  const noKeychain = () => undefined;

  assert.equal(serviceCredential('gitlab', { GITLAB_TOKEN: 'env' }, noKeychain, () => 'glab'), 'env');
  assert.equal(serviceCredential('gitlab', {}, () => 'keychain', () => 'glab'), 'keychain');
  assert.equal(serviceCredential('gitlab', {}, noKeychain, () => 'glab'), 'glab');
  assert.equal(serviceCredential('linear', {}, noKeychain, () => 'glab'), undefined);
});

const answer = (status, body = []) => ({ ok: status < 300, status, headers: new Headers(), json: async () => body });

test('an OAuth token from glab only works as a Bearer header, and thread follow sends it that way', async () => {
  const thread = { service: 'gitlab', host: 'https://gitlab.com', project: 'acme/widgets', kind: 'merge_requests', iid: '12', threadId: '501' };
  const body = url => {
    if (url.endsWith('/user')) return { username: 'oauth-agent' };
    if (url.endsWith('/merge_requests/12')) return { sha: 'h1', author: { username: 'oauth-agent' }, head_pipeline: { sha: 'h1', status: 'failed' } };
    return [];
  };
  const oauthOnly = async (url, options) => (options.headers.authorization === 'Bearer oauth-1' ? answer(200, body(url)) : answer(401));
  assert.deepEqual(await gitlabReplies(thread, 'oauth-1', oauthOnly), []);
  const activity = await gitlabActivity(thread, 'oauth-1', oauthOnly);
  assert.equal(activity.own, true);
  assert.deepEqual(activity.pipeline, { head: 'h1', status: 'failed' });
});

test('a token GitLab refuses as Bearer is retried once as a private token', async () => {
  const sent = [];
  const privateOnly = async (url, options) => {
    sent.push(Object.keys(options.headers)[0]);
    return options.headers['private-token'] === 'pat-1' ? answer(200, []) : answer(401);
  };
  assert.equal((await gitlabFetch('https://gitlab.com/api/v4/user', 'pat-1', privateOnly)).status, 200);
  assert.deepEqual(sent, ['authorization', 'private-token']);
  const refused = await gitlabFetch('https://gitlab.com/api/v4/user', 'bad', async () => answer(403));
  assert.equal(refused.status, 403);
});
