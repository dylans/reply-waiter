import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check, wakeMessage, makeGh } from '../github-watcher.mjs';

const repo = 'example/app';
const at = '2026-12-10T12:00:00Z';
const event = { event: 'removed_from_merge_queue', created_at: at, node_id: 'event-id' };
const atCheck = '2026-12-10T11:59:55Z';
const run = (number, head_sha) => ({
  head_sha,
  workflow_id: 1,
  html_url: `https://github.com/example/app/actions/runs/${30 - number}`,
  head_branch: `gh-readonly-queue/release/v1/pr-${number}-aaa`,
  event: 'merge_group',
});
const commit = (oid, parent) => ({ oid, parents: { nodes: [{ oid: parent }] } });
const failure = {
  name: 'Unit tests (2 of 6)',
  conclusion: 'FAILURE',
  completedAt: atCheck,
  checkSuite: { workflowRun: { event: 'merge_group', url: 'https://github.com/example/app/actions/runs/23' } },
};

function fixture({ timeline = [event], reason = 'failed_checks', checks = [failure], batch = false, earlier = [], failAt = 0 } = {}) {
  const calls = [];
  const errors = [];
  const history = batch ? [commit('ccc', 'bbb'), commit('bbb', 'aaa')] : [commit('ccc', 'aaa')];
  const beforeCommit = { oid: 'ccc', history: { nodes: history }, statusCheckRollup: { contexts: { nodes: checks } } };
  const gh = makeGh({}, (_, args) => {
    const endpoint = args.at(-1);
    if (args.includes('--paginate')) {
      if (endpoint.includes('/pulls?'))
        return JSON.stringify([[{ number: 7, title: 'Change', user: { login: 'me' }, head: { sha: 'own' }, base: { ref: 'release/v1' } }]]);
      if (endpoint.includes('/timeline?')) return JSON.stringify([timeline]);
      return '[]';
    }
    calls.push(args);
    if (calls.length === failAt) throw new Error('lookup failed');
    if (args[1] === 'graphql') return JSON.stringify({ data: { node: { reason, beforeCommit } } });
    if (endpoint.includes('/actions/runs?')) return JSON.stringify({ workflow_runs: [run(7, 'ccc'), run(8, 'bbb'), run(10, 'ddd')] });
    if (endpoint.includes('/commits/bbb/check-runs?')) return JSON.stringify({ check_runs: earlier });
    throw new Error('unexpected call');
  });
  const poll = (state = {}) =>
    check({
      config: { repos: [repo], watchOwnPullRequests: true, ignoreCommenters: [] },
      gh,
      me: 'me',
      state,
      now: () => '2026-12-10T12:01:00Z',
      reporter: { reportOnce: (key, error) => errors.push([key, error.message]) },
    });
  return { calls, errors, poll };
}

test('a new removal names the exact solo group checks and links the run once', async () => {
  const { poll, calls, errors } = fixture({
    checks: [
      failure,
      { ...failure, name: 'Lint', conclusion: 'CANCELLED' },
      { ...failure, name: 'unrelated', checkSuite: { workflowRun: { event: 'pull_request' } } },
      { ...failure, name: 'late', completedAt: '2026-12-10T16:00:00Z' },
    ],
  });
  const first = await poll();
  const message = wakeMessage(first);
  assert.match(message, /removed from the merge queue: Unit tests \(2 of 6\) failed in the merge group/);
  assert.match(message, /Lint was cancelled/);
  assert.match(message, /https:\/\/github.com\/example\/app\/actions\/runs\/23/);
  assert.match(message, /only #7 was tested/);
  assert.doesNotMatch(message, /unrelated|late|#8|#10/);
  assert.deepEqual((await poll(first.state)).attention, []);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('id=event-id'));
  assert.deepEqual(errors, []);
});

test('a batch-mate failure is identified on the earlier group without blaming a change', async () => {
  const earlier = [
    {
      head_sha: 'bbb',
      name: failure.name,
      conclusion: 'failure',
      completed_at: atCheck,
      html_url: 'https://github.com/example/app/actions/runs/22',
    },
  ];
  const { poll, calls, errors } = fixture({ batch: true, earlier });
  const message = wakeMessage(await poll());
  assert.match(message, /batch also held #8/);
  assert.match(message, /also failed on #8 without #7/);
  assert.match(message, /runs\/22/);
  assert.match(message, /attribution unknown/);
  assert.doesNotMatch(message, /#10/);
  assert.equal(calls.length, 3);
  assert.deepEqual(errors, []);
});

test('batch membership alone does not assign fault', async () => {
  const { poll } = fixture({
    batch: true,
    earlier: [
      {
        head_sha: 'bbb',
        name: failure.name,
        conclusion: 'failure',
        completed_at: atCheck,
        html_url: 'https://github.com/example/app/actions/runs/51/job/15',
      },
    ],
  });
  const message = wakeMessage(await poll());
  assert.match(message, /batch also held #8; attribution unknown/);
  assert.doesNotMatch(message, /also failed on/);
});

test('failure of any lookup keeps the original wake and reports once for the event', async () => {
  for (const failAt of [1, 2, 3]) {
    const { poll, errors, calls } = fixture({ batch: true, failAt });
    const first = await poll();
    assert.deepEqual(first.attention[0].reasons, ['removed from the merge queue']);
    await poll(first.state);
    assert.deepEqual(errors, [[`merge-queue:example/app#7:${at}`, 'lookup failed']]);
    assert.equal(calls.length, failAt);
  }
});

test('no enrichment calls for ordinary timeline events and no check claims for manual exits', async () => {
  const ordinary = fixture({ timeline: [{ ...event, event: 'review_dismissed' }] });
  await ordinary.poll();
  assert.equal(ordinary.calls.length, 0);
  const manual = fixture({ reason: 'manual' });
  assert.deepEqual((await manual.poll()).attention[0].reasons, ['removed from the merge queue']);
  assert.equal(manual.calls.length, 1);
});

test('merge-group checks awaiting approval link to the check rather than reporting a failure', async () => {
  const { poll } = fixture({ checks: [{ ...failure, conclusion: 'ACTION_REQUIRED', detailsUrl: 'https://example.org/job/2' }] });
  const message = wakeMessage(await poll());
  assert.match(message, /waiting for maintainer approval.*https:\/\/example.org\/job\/2/);
  assert.doesNotMatch(message, /failed/);
});
