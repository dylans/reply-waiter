import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubAdapter, readinessQuery } from '../github-adapter.mjs';

test('check runs are shared, but a final request sees the moved head', () => {
  const calls = [];
  const host = githubAdapter(url => {
    calls.push(url);
    if (url.endsWith('/pulls/3')) return [{ head: { sha: calls.length === 1 ? 'old' : 'new' } }];
    return [{ check_runs: [{ name: 'build' }] }, { check_runs: [{ name: 'test' }] }];
  }, 'sample/app');
  assert.deepEqual(calls, []);
  assert.equal(host.request(3).head.sha, 'old');
  assert.deepEqual(host.checks('old'), [{ name: 'build' }, { name: 'test' }]);
  assert.equal(host.checks('old').length, 2);
  assert.equal(host.request(3, { fresh: true }).head.sha, 'new');
  assert.deepEqual(calls, [
    'repos/sample/app/pulls/3',
    'repos/sample/app/commits/old/check-runs?filter=latest&per_page=100',
    'repos/sample/app/pulls/3',
  ]);
});

test('readiness requires every page on the same head and fails on unavailable evidence', () => {
  const pull = { number: 9, head: { sha: 'one' } };
  const calls = [];
  let second = 'one';
  const gh = {
    graphql(query, variables) {
      assert.equal(query, readinessQuery);
      calls.push({ ...variables });
      const oid = variables.after ? second : 'one';
      const contexts = {
        nodes: [{ isRequired: true, id: calls.length }, { isRequired: false }],
        pageInfo: { hasNextPage: !variables.after, endCursor: 'next' },
      };
      const commits = { nodes: [{ commit: { oid, statusCheckRollup: { contexts } } }] };
      return { data: { repository: { pullRequest: { state: 'OPEN', headRefOid: oid, commits } } } };
    },
  };
  const host = githubAdapter(gh, 'example/repo');
  assert.deepEqual(host.approvals(pull, pull).required.map(item => item.id), [1, 2]);
  assert.deepEqual(calls, [
    { owner: 'example', name: 'repo', number: 9 },
    { owner: 'example', name: 'repo', number: 9, after: 'next' },
  ]);
  second = 'two';
  assert.equal(host.approvals(pull, pull), null);
  gh.graphql = () => ({ errors: [{ message: 'access denied' }] });
  assert.throws(() => host.approvals(pull, pull), /Readiness unavailable/);
});

test('the GitHub adapter keeps issue comments, review comments and comparison modes separate', () => {
  const calls = [];
  const gh = url => {
    calls.push(url);
    return [{ commits: [{ sha: 'a' }] }, { commits: [{ sha: 'b' }] }];
  };
  gh.page = url => ({ url });
  const host = githubAdapter(gh, 'example/app');
  assert.equal(host.threads, undefined);
  host.comments(7);
  host.reviewComments(7);
  assert.deepEqual(host.compare('previous', 'head'), { url: 'repos/example/app/compare/previous...head' });
  assert.deepEqual(host.baseCommits('release/base', 'head'), ['a', 'b']);
  assert.deepEqual(calls, [
    'repos/example/app/issues/7/comments?per_page=100',
    'repos/example/app/pulls/7/comments?per_page=100',
    'repos/example/app/compare/release%2Fbase...head?per_page=100',
  ]);
});
