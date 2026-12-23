import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { usageActions } from '../usage-actions.mjs';

const bash = (command, stdout = '') => ({ tool_name: 'Bash', tool_input: { command }, tool_response: { stdout } });
const codex = (cmd, output = '') => ({ tool_name: 'exec_command', tool_input: JSON.stringify({ cmd }), tool_response: { output, exit_code: 0 } });
const mcp = (name, args, value) => ({ tool_name: 'mcp__' + name, tool_input: args, tool_response: [{ type: 'text', text: JSON.stringify(value) }] });
const pull = 'https://github.com/org/app/pull/4';
const merge = 'https://git.example/org/app/-/merge_requests/5';
const issue = 'https://app.sentry.io/issues/1337/';
const slack = { ok: true, channel: 'C1', ts: '1765188000.000100' };

for (const run of [bash, codex]) {
  test(run.name + ' learns reviews, posted comments and eyes claims without retaining their contents', () => {
    for (const [command, output, provider] of [
      ['gh pr review 4 --approve', '', 'github'],
      ['env -u GH_TOKEN gh pr comment 4 -b "feedback"', pull + '#issuecomment-1', 'github'],
      ['gh api repos/org/app/issues/4/reactions -f content=eyes', '{"content":"eyes"}', 'github'],
      ['gh api --method POST repos/org/app/pulls/4/comments/6/replies -f body=yes', '{}', 'github'],
      ['gh api repos/org/app/pulls/4/reviews -f event=APPROVE', '{"state":"APPROVED"}', 'github'],
      ['gh api repos/org/app/issues/4/comments -f body=yes', pull + '#issuecomment-3', 'github'],
      ['npx @dylans/reply-waiter@latest review claim ' + pull, 'claimed', 'github'],
      ['npx -y @dylans/reply-waiter review claim ' + pull, 'claimed', 'github'],
      ['cd app && gh pr review 4 --comment -b "ready; ship"', '', 'github'],
      ['GH_TOKEN=$(gh auth token)\ngh pr review 4 --approve\n', '', 'github'],
      ['glab mr approve 5', '', 'gitlab'],
      ['glab mr note 5 -m "feedback"', merge + '#note_9', 'gitlab'],
      ['glab api projects/123/merge_requests/5/award_emoji -X POST -f name=eyes', '{"name":"eyes"}', 'gitlab'],
      ['node ./cli.mjs review claim ' + merge, 'claimed', 'gitlab'],
      ['~/tools/review-claim.sh claim "' + merge + '"', 'claimed 2026-12-01T00:00:00Z', 'gitlab'],
    ]) assert.deepEqual(usageActions(run(command, output)), [{ provider, kind: 'review' }], command);
  });

  test(run.name + ' recognizes issue and meeting opens and confirmed discussion and channel posts', () => {
    assert.deepEqual(usageActions(run('open "' + issue + '"')), [{ provider: 'sentry', kind: 'issue' }]);
    assert.deepEqual(usageActions(run('xdg-open https://errors.example/acme/issues/32'), { sentryHosts: ['https://errors.example/'] }), [{ provider: 'sentry', kind: 'issue' }]);
    assert.deepEqual(usageActions(run('open https://notes.granola.ai/d/1')), [{ provider: 'granola', kind: 'meeting' }]);
    assert.deepEqual(usageActions(run('amadan discuss reply org/app 7 -body yes', 'Replied to discussion 7.')), [{ provider: 'amadan', kind: 'assignment' }]);
    assert.deepEqual(usageActions(run('curl -X POST https://slack.com/api/chat.postMessage', JSON.stringify(slack))), [{ provider: 'slack', kind: 'request' }]);
  });

  test(run.name + ' ignores read-only commands, unrelated text, false host matches and unsuccessful claims', () => {
    for (const command of [
      'echo "gh pr review 4 --approve"', 'printf "open ' + issue + '"', 'gh pr view 4', 'gh api repos/org/app/pulls/4/comments',
      'gh api -X GET repos/org/app/issues/4/reactions -f content=eyes', 'gh api repos/org/app/issues/4/reactions -f content=heart',
      'gh api --method=GET repos/org/app/pulls/4/comments -f per_page=10', 'gh api repos/org/app/pulls/4/reviews -f body=draft',
      'glab issue note 5', 'git status', 'open https://sentry.io.example/issues/1', 'open https://foo.example/issues/1',
      'open https://org.sentry.io/issues/', 'curl ' + issue, 'amadan discuss list org/app', 'reply-waiter review release ' + pull,
      'gh pr comment 4 -b "hello" --dry-run', 'false && gh pr review 4 --approve || true', 'echo "example && gh pr review 4 --approve"',
      'printf "%s" "a && gh pr review 4 --approve && true"', 'echo hi # example && gh pr review 4 --approve',
      'cat <<TEXT\ngh pr review 4 --approve\nTEXT', 'gh pr view 4 && echo done',
    ]) assert.deepEqual(usageActions(run(command, pull + '#issuecomment-1')), [], command);
    assert.deepEqual(usageActions(run('reply-waiter review claim ' + pull, 'already claimed by you')), []);
    assert.deepEqual(usageActions(run('node review claim ' + pull, 'claimed')), []);
    assert.deepEqual(usageActions(run('amadan discuss reply 7', 'not found')), []);
    assert.deepEqual(usageActions(run('gh api repos/org/app/issues/4/comments -f body=yes', 'https://github.com/org/app/issues/4#issuecomment-2')), []);
  });
}

test('MCP learns successful actions, never drafts, reads, searches or failed calls', () => {
  assert.deepEqual(usageActions(mcp('slack__send_message', { thread_ts: '1.2' }, slack)), [{ provider: 'slack', kind: 'request' }]);
  assert.deepEqual(usageActions(mcp('github__pull_request_review_write', { method: 'submit_pending', event: 'APPROVE' }, { id: 1 })), [{ provider: 'github', kind: 'review' }]);
  assert.deepEqual(usageActions(mcp('gitlab__create_merge_request_note', {}, { id: 1 })), [{ provider: 'gitlab', kind: 'review' }]);
  assert.deepEqual(usageActions(mcp('browser__browser_navigate', { url: issue }, { ok: true })), [{ provider: 'sentry', kind: 'issue' }]);
  assert.deepEqual(usageActions(mcp('sentry__get_issue_details', { issueUrl: issue }, { id: '123' })), [{ provider: 'sentry', kind: 'issue' }]);
  assert.deepEqual(usageActions(mcp('granola__get_note', { noteId: '1' }, { id: '1' })), [{ provider: 'granola', kind: 'meeting' }]);
  assert.deepEqual(usageActions(mcp('slack__send_message', {}, { ...slack, ok: false })), []);
  assert.deepEqual(usageActions(mcp('slack__list_replies', {}, slack)), []);
  assert.deepEqual(usageActions(mcp('github__pull_request_review_write', { method: 'create' }, { id: 1 })), []);
  assert.deepEqual(usageActions(mcp('github__get_pull_request', {}, { html_url: pull })), []);
  assert.deepEqual(usageActions(mcp('gitlab__approve_merge_request', {}, { error: 'forbidden' })), []);
  assert.deepEqual(usageActions(mcp('browser__search', { url: issue }, {})), []);
});

test('shell failures and interrupted or unfinished calls never establish routing', () => {
  const review = bash('gh pr review 4 --approve');
  for (const tool_response of [undefined, { interrupted: true }, { exit_code: 1 }, { exitCode: 2 }, { isError: true },
    { output: 'Process exited with code 1' }, { output: 'Script running with cell ID 13' }, { stderr: 'gh: permission denied' },
    { stdout: '{"message":"Not Found","status":"404"}' }, { stdout: '', success: false }, { session_id: 123, output: '' }]) {
    assert.deepEqual(usageActions({ ...review, tool_response }), []);
  }
});
