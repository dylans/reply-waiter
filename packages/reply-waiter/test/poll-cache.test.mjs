import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubAdapter } from '../github-adapter.mjs';
import { gitlabAdapter } from '../gitlab-adapter.mjs';
import { gitlabReview, requestNeeds } from '../gitlab-review.mjs';

const repo = 'example/app';
const project = { host: 'gitlab.example.org', project: repo };

test('GitHub shares successful GETs only within one poll and refreshes the head on demand', () => {
  let reads = 0;
  const client = () => [{ head: { sha: String(++reads) } }];
  const host = githubAdapter(client, repo);
  assert.equal(host.request(7).head.sha, '1');
  assert.equal(host.request(7).head.sha, '1');
  assert.equal(host.request(7, { fresh: true }).head.sha, '2');
  assert.equal(host.request(7).head.sha, '2');
  assert.equal(host.request(8).head.sha, '3');
  assert.equal(githubAdapter(client, repo).request(7).head.sha, '4');
});

test('GitHub isolates single pages from paginated reads, retries errors and never caches GraphQL', () => {
  let reads = 0;
  let pages = 0;
  let posts = 0;
  const client = () => {
    if (++reads === 1) throw new Error('offline');
    return [{ commits: [{ sha: 'a' }] }, { commits: [{ sha: 'b' }] }];
  };
  client.page = () => ({ id: ++pages });
  client.graphql = () => ++posts;
  const host = githubAdapter(client, repo);
  assert.deepEqual(host.compare('base', 'tip'), { id: 1 });
  assert.throws(() => host.commits('base', 'tip'), /offline/);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(host.commits('base', 'tip'), [{ sha: 'a' }, { sha: 'b' }]);
    assert.deepEqual(host.compare('base', 'tip'), { id: 1 });
    assert.equal(host.statusRollup('tip'), i + 1);
  }
  assert.equal(reads, 2);
});

test('GitLab shares pending reads across references, with fresh head checks and retries after failure', async () => {
  const reads = [];
  const host = gitlabAdapter(() => {
    const read = Promise.withResolvers();
    reads.push(read);
    return read.promise;
  }, project);
  const first = host.ref(3).request();
  assert.equal(host.request(3), first);
  const current = host.request(3, { fresh: true });
  assert.notEqual(current, first);
  reads[1].resolve({ sha: 'new' });
  assert.equal((await current).sha, 'new');
  reads[0].reject(new Error('timeout'));
  await assert.rejects(first, /timeout/);
  assert.equal(host.ref(3).request(), current);
  const failed = host.ref(3).request({ fresh: true });
  reads[2].reject(new Error('denied'));
  await assert.rejects(failed, /denied/);
  const retry = host.request(3);
  assert.equal(reads.length, 4);
  reads[3].resolve({ sha: 'retried' });
  assert.equal((await retry).sha, 'retried');
});

test('GitLab isolates polls and preserves query, page and sort order in the cache key', async () => {
  let reads = 0;
  const get = async () => [++reads];
  const host = gitlabAdapter(get, project);
  const ref = host.ref(3);
  assert.deepEqual(await ref.comments('asc', 1), [1]);
  assert.deepEqual(await ref.comments('asc', 2), [2]);
  assert.deepEqual(await ref.comments('desc', 1), [3]);
  assert.deepEqual(await host.ref(3).comments('asc', 1), [1]);
  assert.deepEqual(await gitlabAdapter(get, project).ref(3).comments('asc', 1), [4]);
});

test('GitLab distinguishes missing approval rules from an empty rule set and a permission failure', async () => {
  let reads = 0;
  let status = 404;
  const get = async () => {
    reads++;
    if (status !== 200) throw Object.assign(new Error('unavailable'), { status });
    return { rules: [] };
  };
  const host = gitlabAdapter(get, project);
  assert.ok(host.capabilities.has('approvalRules'));
  assert.equal(await host.ref(1).approvalRules(), undefined);
  assert.equal(host.capabilities.has('approvalRules'), false);
  assert.equal(await host.ref(2).approvalRules(), undefined);
  assert.equal(reads, 1);
  status = 403;
  const next = gitlabAdapter(get, project);
  await assert.rejects(next.ref(1).approvalRules(), { status: 403 });
  assert.ok(next.capabilities.has('approvalRules'));
  status = 200;
  assert.deepEqual(await next.ref(1).approvalRules(), []);
  assert.ok(next.capabilities.has('approvalRules'));
});

test('GitLab rechecks tracked heads for readiness and review policy after a push', async () => {
  const request = { iid: 3, state: 'opened', sha: 'old', head_pipeline: null };
  let current = request;
  const host = gitlabAdapter(async () => current, project);
  const requests = [];
  await host.tracked(requests, { 3: {} }, () => true, assert.fail);
  assert.deepEqual(requests, [request]);
  const ref = host.ref(3);
  current = { ...request, sha: 'new' };
  assert.deepEqual(await requestNeeds(ref, request.sha), ['current open head']);
  const rules = [{ name: 'quiet', when: { ci: 'none' }, action: 'ignore' }];
  const previous = current;
  current = { ...request, sha: 'newer' };
  await assert.rejects(gitlabReview({ ref, request: previous, rules }), /head changed/);
});
