import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubAdapter } from '../github-adapter.mjs';
import { gitlabAdapter } from '../gitlab-adapter.mjs';

const project = { host: 'gitlab.example.com', project: 'group/sub/app' };
const base = 'https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fapp';

test('host capabilities distinguish unavailable reads from empty results', async () => {
  const rest = githubAdapter(() => [], 'example/app');
  assert.equal(rest.capabilities.has('threads'), false);
  assert.equal(rest.capabilities.has('approvals'), false);
  const gh = githubAdapter({ graphql: () => ({ data: { repository: { pullRequest: { reviewThreads: { nodes: [] } } } } }) }, 'example/app');
  assert.equal(gh.capabilities.has('threads'), true);
  assert.deepEqual(gh.threads(1), []);
  const gl = gitlabAdapter(async () => [], project);
  assert.equal(gl.capabilities.has('threads'), true);
  assert.deepEqual(await gl.ref(1).threads(), []);
  assert.equal(gl.capabilities.has('removal'), false);
  assert.equal(gl.capabilities.has('versions'), true);
  assert.equal(gh.capabilities.has('versions'), false);
});

test('approval rules distinguish an unavailable endpoint from no rules and propagate permission errors', async () => {
  const source = status => gitlabAdapter(async url => {
    assert.equal(url, base + '/merge_requests/9/approval_state');
    if (status !== 200) throw Object.assign(new Error('denied'), { status });
    return { rules: [] };
  }, project).ref(9);
  assert.deepEqual(await source(200).approvalRules(), []);
  assert.equal(await source(404).approvalRules(), undefined);
  await assert.rejects(source(403).approvalRules(), { status: 403 });
});

test('GitLab scopes paginated jobs, versions, notes and comparisons to the requested project', async () => {
  const calls = [];
  const host = gitlabAdapter(async url => {
    calls.push(url);
    return url.endsWith('page=1') ? Array.from({ length: 100 }, (_, id) => ({ id })) : [{ id: 100 }];
  }, project);
  const request = host.ref(8);
  await request.comments('desc', 2);
  await request.version(13);
  await host.compare('old', 'new');
  assert.equal((await host.jobs(22)).length, 101);
  assert.deepEqual(calls.map(url => url.slice(base.length)), [
    '/merge_requests/8/notes?sort=desc&order_by=created_at&per_page=100&page=2',
    '/merge_requests/8/versions/13',
    '/repository/compare?from=old&to=new&straight=true',
    '/pipelines/22/jobs?per_page=100&page=1',
    '/pipelines/22/jobs?per_page=100&page=2',
  ]);
  assert.ok(calls.every(url => url.startsWith(base)));
});
