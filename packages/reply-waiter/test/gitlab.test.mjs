import { test } from 'node:test';
import assert from 'node:assert/strict';

import { firstReply, gitlabReplies, postedComment, serviceCredential, wakeMessage } from '../reply-waiter.mjs';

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
    requested.push([url, options.headers['private-token']]);
    return pages[new URL(url).searchParams.get('page')];
  };

  const replies = await gitlabReplies(thread, 'token-1', fetchImpl);

  assert.equal(requested[0][0].startsWith('https://gitlab.com/api/v4/projects/acme%2Fwidgets/merge_requests/12/discussions'), true);
  assert.equal(requested[0][1], 'token-1');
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
