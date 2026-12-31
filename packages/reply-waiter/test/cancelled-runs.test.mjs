import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, makeGh, wakeMessage as githubWake } from '../github-watcher.mjs';
import { check as gitlabCheck, dryRun, projectEvents, wakeMessage as gitlabWake } from '../gitlab-watcher.mjs';

const now = '2026-12-14T12:00:00Z';
const sha = 'abcdef123456';
const me = 'reader';
const repo = 'example/app';
const project = { host: 'gitlab.com', project: repo };
function fixture() {
  const pull = { number: 1, user: { login: 'author' }, head: { sha }, base: { ref: 'main' }, title: 'Change' };
  const mr = { iid: 1, sha, author: { username: 'author' }, reviewers: [{ username: me }], title: 'Change', created_at: now };
  const routes = { 'pulls/1': [pull], 'merge_requests/1': mr };
  const calls = [];
  const urls = [];
  const lookup = (url) => {
    urls.push(url);
    const route = decodeURIComponent(url)
      .split(repo + '/')
      .at(-1)
      .split('?')[0];
    calls.push(route);
    if (route === 'pulls') return [pull];
    if (route === 'merge_requests') return [mr];
    return routes[route] ?? [];
  };
  const github = (state = {}, options = {}) =>
    check({
      config: {
        repos: [repo],
        watchOwnPullRequests: true,
        watchReviewQueue: true,
        ignoreAuthors: [],
        ignoreCommenters: [],
        flagCancelledRuns: true,
        ...options,
      },
      state,
      me,
      gh: lookup,
      now: () => now,
    });
  const gitlab = (state = { since: '2026-12-14T11:00:00Z' }, options = {}) =>
    projectEvents({
      project,
      me,
      state,
      now,
      get: lookup,
      flagCancelledRuns: true,
      events: { review: true, opened: true, ready: true, pipeline: true },
      ...options,
    });
  return { pull, mr, routes, calls, urls, github, gitlab, lookup };
}

const restriction = 'Retry commands are for the user only. Never rerun automatically.';

function retryFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'job-retries-'));
  const previous = process.env.REPLY_WAITER_STATE_DIR;
  process.env.REPLY_WAITER_STATE_DIR = dir;
  t.after(() => {
    if (previous === undefined) delete process.env.REPLY_WAITER_STATE_DIR;
    else process.env.REPLY_WAITER_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const setup = fixture();
  const { pull, mr, lookup, routes, calls } = setup;
  pull.user.login = me;
  pull.state = 'open';
  pull.head.ref = 'feature';
  pull.head.repo = { id: 32 };
  mr.author.username = me;
  mr.state = 'opened';
  mr.source_branch = 'feature';
  const run = { id: 10, workflow_id: 5, head_sha: sha, head_branch: 'feature', head_repository: { id: 32 }, event: 'pull_request', status: 'completed' };
  const jobs = [];
  routes['actions/runs/10'] = [run];
  routes['actions/runs/10/jobs'] = [{ jobs }];
  const checks = routes['commits/' + sha + '/check-runs'] = [];
  const addJob = (id, name, conclusion) => {
    jobs.push({ id, name, conclusion, run_id: 10, head_sha: sha });
    checks.push({
      name, conclusion, status: 'completed', head_sha: sha, app: { slug: 'github-actions' },
      details_url: `https://github.com/${repo}/actions/runs/10/job/${id}`,
    });
  };
  const posts = [];
  const post = url => {
    calls.push('POST');
    posts.push(url);
  };
  lookup.retryJob = post;
  return { ...setup, posts, post, run, jobs, checks, addJob };
}

const autoRerun = { cancelledDuplicates: true, flakyJobs: ['Unit *'], maxPerHead: 1 };

test('GitHub retries the matching job, rechecks the head last and persists the budget across sessions', async t => {
  const { github, posts, calls, addJob, checks, pull, routes, run } = retryFixture(t);
  const settings = { flagCancelledRuns: false, autoRerun };
  addJob(11, 'Unit (1 of 2)', 'failure');
  addJob(12, 'Lint', 'failure');
  addJob(13, 'Unit (2 of 2)', 'timed_out');
  const first = await github({}, settings);
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
  assert.equal(calls[calls.indexOf('POST') - 1], 'pulls/1');
  assert.match(githubWake(first, settings), /requested rerun.*Unit \(1 of 2\).*https:\/\/github.com\/example\/app\/actions\/runs\/10/);
  await github(JSON.parse(JSON.stringify(first.state)), settings);
  checks.length = 0;
  addJob(14, 'Unit (1 of 2)', 'failure');
  await github({}, settings);
  assert.equal(posts.length, 1);
  pull.head.sha = run.head_sha = 'new';
  routes['commits/new/check-runs'] = checks;
  checks[0].head_sha = 'new';
  routes['actions/runs/10/jobs'][0].jobs.at(-1).head_sha = 'new';
  await github({}, settings);
  assert.equal(posts.length, 2);
});

test('GitHub saves the retry for a failed shard until the workflow finishes', async t => {
  const { github, run, posts, addJob, calls } = retryFixture(t);
  addJob(11, 'Unit (1 of 2)', 'failure');
  let state = {};
  for (const status of ['in_progress', 'queued', undefined]) {
    run.status = status;
    const result = await github(state, { autoRerun });
    assert.deepEqual(posts, []);
    assert.doesNotMatch(githubWake(result, {}) ?? '', /requested rerun/);
    state = result.state;
  }
  assert.equal(calls.includes('actions/runs/10/jobs'), false);
  run.status = 'completed';
  const finished = await github(state, { autoRerun });
  assert.match(githubWake(finished, {}), /requested rerun of Unit \(1 of 2\)/);
  await github(finished.state, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
});

test('a wildcard-only pattern disables automatic retries even alongside a valid pattern', async t => {
  const { github, posts, addJob } = retryFixture(t);
  addJob(11, 'Publish', 'failure');
  addJob(12, 'Unit Tests', 'failure');
  for (const pattern of ['*', '**', ' * * ', '   ']) {
    await github({}, { autoRerun: { flakyJobs: ['Unit *', pattern] } });
    assert.deepEqual(posts, [], pattern);
  }
});

test('two GitHub reviewers sharing a state directory cannot both retry the same failed job', async t => {
  const { github, addJob, posts, pull, routes } = retryFixture(t);
  pull.user.login = 'author';
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  addJob(11, 'Unit Tests', 'failure');
  const results = await Promise.all([github({}, { autoRerun }), github({}, { autoRerun })]);
  assert.equal(posts.length, 1);
  assert.equal(results.filter(result => githubWake(result, {})?.includes('requested rerun')).length, 1);
});

test('GitHub checks the live head again for every job and preserves the first notice if the head moves', async t => {
  const { github, lookup, post, addJob, pull, routes, posts } = retryFixture(t);
  addJob(11, 'Unit A', 'failure');
  addJob(12, 'Unit B', 'failure');
  lookup.retryJob = url => {
    post(url);
    routes['pulls/1'] = [{ ...pull, head: { ...pull.head, sha: 'moved' } }];
  };
  const result = await github({}, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
  assert.match(githubWake(result, {}), /requested rerun of Unit A/);
});

test('GitHub reports running duplicates and retries the cancellation only after a sibling succeeds', async t => {
  const { github, addJob, checks, posts } = retryFixture(t);
  addJob(11, 'A', 'cancelled');
  addJob(12, 'B', 'cancelled');
  addJob(13, 'C', 'cancelled');
  addJob(14, 'D', 'cancelled');
  addJob(15, 'E', 'cancelled');
  addJob(16, 'A', 'success');
  addJob(17, 'B', 'skipped');
  checks.push({ name: 'C', head_sha: sha, status: 'in_progress', app: { slug: 'github-actions' } },
    { name: 'D', head_sha: 'past', conclusion: 'success', app: { slug: 'github-actions' } },
    { name: 'E', head_sha: sha, status: 'queued', app: { slug: 'github-actions' } });
  await github({}, { autoRerun: { flakyJobs: ['A*'] } });
  assert.equal(posts.length, 0);
  const result = await github({}, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
  const message = githubWake(result, {});
  assert.match(message, /requested rerun.*A/);
  assert.match(message, /cancelled: B/);
  assert.doesNotMatch(message, /cancelled duplicate: A,/);
  assert.match(message, /cancelled duplicate: C, run 10/);
  assert.match(message, /cancelled duplicate: E, run 10/);
  const sibling = checks.find(check => check.status === 'in_progress');
  sibling.status = 'completed';
  sibling.conclusion = 'success';
  const next = await github(result.state, { autoRerun });
  assert.match(githubWake(next, {}), /requested rerun of C/);
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun', 'repos/example/app/actions/jobs/13/rerun']);
});

test('GitHub holds a rerun without spending it while another run of the same workflow is live on the head', async t => {
  const { github, posts, addJob, routes, run, urls } = retryFixture(t);
  addJob(11, 'Review', 'cancelled');
  addJob(12, 'Review', 'success');
  addJob(13, 'Unit Tests', 'failure');
  const sibling = { id: 20, workflow_id: 5, head_sha: sha };
  routes['actions/runs'] = [{ workflow_runs: [run] }, { workflow_runs: [sibling] }];
  let state = {};
  for (const status of ['in_progress', 'queued', 'waiting', 'pending', 'requested']) {
    sibling.status = status;
    const result = await github(state, { autoRerun });
    assert.deepEqual(posts, [], status);
    assert.doesNotMatch(githubWake(result, {}) ?? '', /requested rerun/);
    state = result.state;
  }
  assert.ok(urls.includes(`repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`));
  sibling.status = 'completed';
  const finished = await github(state, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun', 'repos/example/app/actions/jobs/13/rerun']);
  assert.match(githubWake(finished, {}), /requested rerun of Review/);
});

test('GitHub looks for a live sibling run again before every rerun', async t => {
  const { github, lookup, post, posts, addJob, routes, run } = retryFixture(t);
  addJob(11, 'Unit A', 'failure');
  addJob(12, 'Unit B', 'failure');
  routes['actions/runs'] = [{ workflow_runs: [run] }];
  lookup.retryJob = url => {
    post(url);
    routes['actions/runs'] = [{ workflow_runs: [run, { id: 20, workflow_id: 5, head_sha: sha, status: 'queued' }] }];
  };
  await github({}, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
});

test('a live run of another workflow does not hold a rerun', async t => {
  const { github, posts, addJob, routes, run } = retryFixture(t);
  addJob(11, 'Unit Tests', 'failure');
  routes['actions/runs'] = [{ workflow_runs: [run, { id: 20, workflow_id: 6, head_sha: sha, status: 'in_progress' }] }];
  await github({}, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
});

test('GitHub reruns one of two sibling runs per poll, even before the first shows as live', async t => {
  const { github, posts, addJob, routes, run, checks } = retryFixture(t);
  addJob(11, 'Unit A', 'failure');
  const sibling = { ...run, id: 20 };
  const siblingJob = { id: 21, name: 'Unit B', conclusion: 'failure', run_id: 20, head_sha: sha };
  checks.push({ ...checks[0], name: 'Unit B', details_url: `https://github.com/${repo}/actions/runs/20/job/21` });
  routes['actions/runs'] = [{ workflow_runs: [run, sibling] }];
  routes['actions/runs/20'] = [sibling];
  routes['actions/runs/20/jobs'] = [{ jobs: [siblingJob] }];
  const first = await github({}, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
  await github(first.state, { autoRerun });
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun', 'repos/example/app/actions/jobs/21/rerun']);
});

test('GitHub refuses moved heads, queue runs, stale jobs, unrelated branches and inactive settings', async t => {
  const { github, routes, pull, addJob, posts, run, jobs, checks, calls } = retryFixture(t);
  addJob(19, 'Unit Tests', 'failure');
  for (const options of [{}, { retryCommands: 'user', autoRerun }, { autoRerun: { ...autoRerun, maxPerHead: 0 } },
    { autoRerun: { flakyJobs: 'Unit Tests' } }, { autoRerun: { flakyJobs: ['Unit'] } }]) await github({}, options);
  assert.equal(calls.includes('actions/runs/10'), false);
  for (const [object, key, value] of [
    [run, 'event', 'merge_group'], [run, 'head_branch', 'gh-readonly-queue/main/pr-1-abc'], [run, 'head_branch', 'other'],
    [run, 'head_sha', 'old'], [run, 'id', 22], [run, 'head_repository', { id: 99 }], [run, 'pull_requests', [{ number: 2 }]],
    [checks[0], 'head_sha', 'old'],
    [checks[0], 'app', { slug: 'other' }], [jobs[0], 'head_sha', 'old'], [jobs[0], 'name', 'Other'],
    [jobs[0], 'conclusion', 'success'], [jobs[0], 'id', 18], [pull, 'draft', true], [pull, 'state', 'closed'],
  ]) {
    const original = object[key];
    object[key] = value;
    await github({}, { autoRerun });
    object[key] = original;
    assert.equal(posts.length, 0, key);
  }
  routes['pulls/1'] = [{ ...pull, head: { ...pull.head, sha: 'moved' } }];
  await github({}, { autoRerun });
  assert.equal(posts.length, 0);
  routes['pulls/1'] = [pull];
  await github({}, { autoRerun });
  assert.equal(posts.length, 1);
});

test('GitHub verifies a cached claim before writing and accepts only a current review or live claim', async t => {
  const { pull, github, routes, addJob, posts } = retryFixture(t);
  pull.user.login = 'author';
  addJob(11, 'Unit Tests', 'failure');
  const options = { autoRerun, watchReviewQueue: false };
  routes['pulls/1/reviews'] = [{ user: { login: me }, commit_id: 'previous', state: 'COMMENTED' }];
  await github({}, options);
  const ciClaims = { [repo + '#1']: { active: true, sha, checked: Date.parse(now) } };
  await github({ ciClaims }, options);
  assert.equal(posts.length, 0);
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  await github({}, options);
  assert.equal(posts.length, 1);
  routes['issues/1/reactions'] = [];
  routes['pulls/1/reviews'][0].commit_id = sha;
  addJob(12, 'Unit More', 'failure');
  await github({}, options);
  assert.equal(posts.length, 2);
});

test('a larger cap requires distinct attempts and a lost POST response still consumes a slot', async t => {
  const { github, lookup, addJob, post, posts } = retryFixture(t);
  const options = { autoRerun: { flakyJobs: ['Unit *'], maxPerHead: 2 } };
  addJob(11, 'Unit Tests', 'failure');
  lookup.retryJob = url => { post(url); throw new Error('timeout'); };
  const first = await github({}, options);
  assert.doesNotMatch(githubWake(first, options) ?? '', /requested rerun/);
  lookup.retryJob = post;
  await github({}, options);
  addJob(12, 'Unit Tests', 'failure');
  await github({}, options);
  addJob(13, 'Unit Tests', 'failure');
  await github({}, options);
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun', 'repos/example/app/actions/jobs/12/rerun']);
});

test('GitHub skips a queue ref even if the event says push, and matches the whole job name literally except for stars', async t => {
  const { github, pull, run, posts, addJob } = retryFixture(t);
  addJob(11, 'Check [web] / Unit (1 of 2)', 'failure');
  addJob(12, 'Check w / Unit (2 of 2)', 'failure');
  addJob(13, 'Check [web] / Unit (2 of 2) slow', 'failure');
  const settings = { autoRerun: { flakyJobs: ['Check [web]*Unit (* of 2)'] } };
  pull.head.ref = run.head_branch = 'gh-readonly-queue/main/pr-1-abc';
  run.event = 'push';
  await github({}, settings);
  assert.equal(posts.length, 0);
  pull.head.ref = run.head_branch = 'feature';
  await github({}, settings);
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
});

test('a cancelled job is retried only after a success from this repository\'s own runs on the current head', async t => {
  const { github, routes, addJob, posts } = retryFixture(t);
  const settings = { autoRerun: { cancelledDuplicates: true } };
  addJob(11, 'Unit Tests', 'cancelled');
  addJob(12, 'Unit Tests', 'success');
  const success = routes['commits/' + sha + '/check-runs'].find(run => run.conclusion === 'success');
  const { app } = success;
  success.app = { slug: 'another-app' };
  await github({}, settings);
  assert.deepEqual(posts, []);
  success.app = app;
  await github({}, settings);
  assert.deepEqual(posts, ['repos/example/app/actions/jobs/11/rerun']);
});

test('GitHub writes use the single job endpoint without pagination', () => {
  const calls = [];
  const gh = makeGh({}, (name, args) => calls.push([name, args]));
  gh.retryJob('repos/example/app/actions/jobs/11/rerun');
  assert.deepEqual(calls, [['gh', ['api', '--method', 'POST', '--silent', 'repos/example/app/actions/jobs/11/rerun']]]);
});

test('two GitLab watchers reach the final head read before either reserves and only one submits the retry', async t => {
  const { gitlab, calls, routes, posts } = retryFixture(t);
  routes['merge_requests/1/pipelines'] = [{ id: 10, sha, ref: 'feature', status: 'failed' }];
  routes['pipelines/10/jobs'] = [{ id: 11, name: 'Unit Tests', status: 'failed' }];
  const results = await Promise.all([gitlab(undefined, { autoRerun }), gitlab(undefined, { autoRerun })]);
  assert.deepEqual(calls.filter(call => call === 'merge_requests/1' || call === 'POST'), ['merge_requests/1', 'merge_requests/1', 'POST']);
  assert.equal(posts.length, 1);
  assert.equal(results.filter(result => result.events.some(event => event.detail.startsWith('requested rerun'))).length, 1);
});

test('GitLab reports a running sibling and retries only after it succeeds', async t => {
  const { gitlab, routes, posts } = retryFixture(t);
  const pipeline = { id: 10, sha, ref: 'feature', status: 'running' };
  const sibling = { id: 12, name: 'Unit Tests', status: 'running' };
  routes['merge_requests/1/pipelines'] = [pipeline];
  routes['pipelines/10/jobs'] = [{ id: 11, name: 'Unit Tests', status: 'canceled' }, sibling];
  const first = await gitlab(undefined, { autoRerun });
  assert.match(gitlabWake(first.events), /cancelled duplicate: Unit Tests/);
  assert.deepEqual(posts, []);
  pipeline.status = 'success';
  sibling.status = 'success';
  const next = await gitlab(first.state, { autoRerun });
  assert.match(gitlabWake(next.events), /requested rerun of Unit Tests/);
  assert.deepEqual(posts, ['https://gitlab.com/api/v4/projects/example%2Fapp/jobs/11/retry']);
});

test('GitLab retries eligible jobs on the head, excludes merge trains, and never writes during a dry run', async t => {
  const { routes, lookup, posts, post, calls, mr } = retryFixture(t);
  const pipeline = { id: 10, sha, ref: 'refs/merge-requests/1/head', status: 'failed' };
  routes['merge_requests/1/pipelines'] = [pipeline];
  routes['pipelines/10/jobs'] = [
    { id: 11, name: 'Unit Tests', status: 'failed' }, { id: 12, name: 'Docs', status: 'failed' },
    { id: 13, name: 'Build', status: 'canceled' }, { id: 14, name: 'Build', status: 'success' },
  ];
  const config = { projects: [project], events: { pipeline: true }, autoRerun };
  const options = {
    config, now, tokenFor: () => 'test',
    fetchImpl: async (url, init) => {
      if (init.method === 'POST') {
        post(url);
        return Response.json({ id: posts.length + 20 });
      }
      return Response.json(url.endsWith('/user') ? { username: me } : lookup(url));
    },
  };
  const state = { ['gitlab.com/' + repo]: { since: now } };
  await dryRun(options);
  await gitlabCheck(options);
  pipeline.ref = 'refs/merge-requests/1/train';
  await gitlabCheck({ ...options, state });
  pipeline.ref = 'feature';
  routes['merge_requests/1'] = { ...mr, sha: 'moved' };
  await gitlabCheck({ ...options, state });
  assert.deepEqual(posts, []);
  routes['merge_requests/1'] = mr;
  const result = await gitlabCheck({ ...options, state });
  assert.deepEqual(posts, [11, 13].map(id => `https://gitlab.com/api/v4/projects/example%2Fapp/jobs/${id}/retry`));
  assert.equal(calls[calls.lastIndexOf('POST') - 1], 'merge_requests/1');
  assert.match(gitlabWake(result.events), /requested rerun of Unit Tests .*https:\/\/gitlab.com\/example\/app\/-\/jobs\/21/);
  await gitlabCheck({ ...options, state: JSON.parse(JSON.stringify(result.state)) });
  assert.equal(posts.length, 2);
});

test('GitLab assignment alone cannot authorize a retry, and a comment must belong to the current version', async t => {
  const { routes, mr, gitlab, posts } = retryFixture(t);
  mr.author.username = 'other';
  routes['merge_requests/1/pipelines'] = [{ id: 10, sha, ref: 'feature', status: 'failed' }];
  routes['pipelines/10/jobs'] = [{ id: 11, name: 'Unit Tests', status: 'failed' }];
  await gitlab(undefined, { autoRerun });
  routes['merge_requests/1/notes'] = [{ author: { username: me }, created_at: now }];
  const version = { created_at: now, head_commit_sha: 'old' };
  routes['merge_requests/1/versions'] = [version];
  await gitlab(undefined, { autoRerun });
  assert.deepEqual(posts, []);
  version.head_commit_sha = sha;
  await gitlab(undefined, { autoRerun });
  assert.equal(posts.length, 1);
});

for (const retryCommands of [undefined, 'agent', 'user']) {
  test(`GitHub and GitLab show retry commands with the ${retryCommands ?? 'default'} policy`, async () => {
    const { github, gitlab, pull, routes } = fixture();
    pull.user.login = me;
    routes['commits/' + sha + '/check-runs'] = [
      { name: 'Unit', conclusion: 'cancelled', details_url: 'https://github.com/example/app/actions/runs/123/job/999' },
      { name: 'Unit', conclusion: 'success' },
    ];
    routes['merge_requests/1/pipelines'] = [{ id: 1, sha, status: 'success' }];
    routes['pipelines/1/jobs'] = [
      { name: 'Test', id: 7, status: 'canceled' },
      { name: 'Test', id: 8, status: 'success' },
    ];
    const config = { retryCommands };
    const gh = await github({}, config);
    const gl = await gitlab(undefined, config);
    const pullMessage = githubWake(gh, config);
    const mergeMessage = gitlabWake(gl.events);
    assert.ok(pullMessage.includes('gh run rerun 123 -R example/app'));
    assert.ok(mergeMessage.includes('glab ci retry 7 -R example/app'));
    for (const message of [pullMessage, mergeMessage]) {
      if (retryCommands === 'user') assert.ok(message.includes(restriction));
      else assert.doesNotMatch(message, /user only|never rerun automatically/i);
    }
    const changed = { retryCommands: retryCommands === 'user' ? 'agent' : 'user' };
    assert.deepEqual((await github(gh.state, changed)).attention, []);
    assert.deepEqual((await gitlab(gl.state, changed)).events, []);
  });
}

for (const own of [true, false]) {
  test('GitHub cancellation detection for ' + (own ? 'author' : 'reviewer'), async () => {
    const { github, routes, pull } = fixture();
    if (own) pull.user.login = me;
    else routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
    const runs = [
      { name: 'Unit', conclusion: 'cancelled', head_sha: sha, details_url: 'https://github.com/example/app/actions/runs/123/job/999' },
    ];
    routes['commits/' + sha + '/check-runs'] = [{ check_runs: runs }];
    const reasons = async () => (await github()).attention.flatMap((row) => row.reasons);
    assert.deepEqual(await reasons(), ['cancelled: Unit']);
    runs.push({ name: 'Unit', status: 'queued', head_sha: 'older' });
    assert.deepEqual(await reasons(), ['cancelled: Unit']);
    runs.push({ name: 'Unit', conclusion: 'skipped', head_sha: sha });
    assert.deepEqual(await reasons(), ['cancelled: Unit']);
    runs.push({ name: 'Unit', conclusion: 'success', head_sha: sha });
    const first = await github();
    assert.deepEqual(first.attention[0].reasons, ['cancelled duplicate: Unit, run 123, rerun with: gh run rerun 123 -R example/app']);
    assert.deepEqual((await github(first.state)).attention, []);
    runs.splice(0, runs.length, { name: 'Unit', conclusion: 'success' });
    assert.deepEqual(await reasons(), []);
  });
  test('GitLab retry detection and superseded pipeline for ' + (own ? 'author' : 'reviewer'), async () => {
    const { gitlab, routes, mr } = fixture();
    if (own) mr.author.username = me;
    const pipeline = { id: 1, sha, status: 'success' };
    routes['merge_requests/1/pipelines'] = [pipeline];
    const jobs = [{ name: 'Test', id: 7, status: 'canceled' }];
    routes['pipelines/1/jobs'] = jobs;
    const alerts = async () => (await gitlab()).events.filter((event) => event.kind === 'pipeline');
    assert.match((await alerts())[0].detail, /cancelled: Test/);
    jobs.push({ name: 'Test', id: 8, status: 'success' });
    assert.match((await alerts())[0].detail, /cancelled duplicate: Test, job 7, retry with: glab ci retry 7 -R example\/app/);
    pipeline.status = 'canceled';
    routes['merge_requests/1/pipelines'].unshift({ id: 2, sha, status: 'running' });
    routes['pipelines/2/jobs'] = [{ name: 'Test', id: 9, status: 'running' }];
    assert.deepEqual(await alerts(), []);
  });
}

test('GitHub caches claims per head and skips drafts and ignored authors', async () => {
  const { github, pull, calls } = fixture();
  const reactions = () => calls.filter((call) => call.endsWith('/reactions')).length;
  pull.draft = true;
  await github();
  pull.draft = false;
  await github({}, { ignoreAuthors: ['author'] });
  assert.equal(reactions(), 0);
  const first = await github();
  const second = await github(first.state);
  assert.equal(reactions(), 1);
  pull.head.sha = 'updated';
  await github(second.state);
  assert.equal(reactions(), 2);
});

test('GitHub includes pending checks and requests only the latest attempts', async () => {
  const { lookup, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  const urls = [];
  for (const status of ['waiting', 'pending', 'requested']) {
    routes['commits/' + sha + '/check-runs'] = [
      { name: 'Unit', conclusion: 'cancelled', details_url: 'https://github.com/example/app/actions/runs/10/job/12' },
      { name: 'Unit', status },
    ];
    const result = await check({
      state: {},
      me,
      config: { repos: [repo], watchReviewQueue: true, flagCancelledRuns: true, ignoreAuthors: [] },
      gh: (url) => {
        if (url.includes('/check-runs')) urls.push(url);
        return lookup(url);
      },
      now: () => now,
    });
    assert.match(result.attention[0].reasons[0], /cancelled duplicate/);
  }
  assert.equal(urls.length, 3);
  for (const url of urls) assert.match(url, /filter=latest/);
});

test('GitLab polls only tracked MRs until the pipeline finishes', async () => {
  const { gitlab, routes, lookup, mr } = fixture();
  mr.state = 'opened';
  const pipeline = { id: 1, status: 'running', sha };
  routes['merge_requests/1/pipelines'] = [pipeline];
  const first = await gitlab();
  const urls = [];
  const get = (url) => {
    urls.push(url);
    return url.includes('/merge_requests?') ? [] : lookup(url);
  };
  pipeline.status = 'success';
  const last = await gitlab(first.state, { get });
  assert.ok(urls.some((url) => url.endsWith('/merge_requests/1')));
  urls.length = 0;
  await gitlab(last.state, { get });
  assert.equal(urls.length, 2);
  assert.ok(urls.some((url) => url.includes('/merge_requests?') && url.includes('updated_after=')));
});

test('GitHub checks only claimed or reviewed teammate heads', async () => {
  const { github, calls, routes } = fixture();
  await github();
  const reads = () => calls.filter((url) => url.endsWith('/check-runs')).length;
  assert.equal(reads(), 0);
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  await github();
  assert.equal(reads(), 1);
});

test('manual GitLab pipelines stop tracking and the jobs query excludes retried attempts', async () => {
  const { gitlab, routes, lookup } = fixture();
  routes['merge_requests/1/pipelines'] = [{ id: 1, sha, status: 'manual' }];
  const urls = [];
  const result = await gitlab(undefined, {
    get: (url) => {
      urls.push(url);
      return lookup(url);
    },
  });
  assert.equal(result.state.requests[1].trackRuns, false);
  assert.ok(urls.some((url) => url.includes('/jobs?')));
  assert.ok(urls.every((url) => !url.includes('include_retried')));
});

test('GitLab checks older jobs on the head but skips superseded canceled pipelines', async () => {
  const { gitlab, routes, calls } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 7, author: { username: me } }];
  routes['merge_requests/1/pipelines'] = [
    { id: 5, sha: 'old', status: 'running' },
    { id: 4, sha, status: 'success' },
    { id: 3, sha, status: 'canceled' },
    { id: 2, sha, status: 'failed' },
  ];
  routes['pipelines/4/jobs'] = [{ id: 41, name: 'Test', status: 'success' }];
  routes['pipelines/2/jobs'] = [{ id: 21, name: 'Test', status: 'canceled' }];
  const pending = { since: now, requests: { 1: { pendingHead: sha, waitingCI: true } } };
  const result = await gitlab(pending, { watchReviewCI: true, retryCommands: 'user' });
  assert.deepEqual(calls, [
    'merge_requests', 'issues', 'merge_requests/1/notes', 'merge_requests/1/pipelines',
    'merge_requests/1', 'merge_requests/1', 'pipelines/4/jobs', 'pipelines/2/jobs',
  ]);
  assert.deepEqual(result.events.map(event => [event.kind, event.detail]), [
    ['pipeline', 'cancelled duplicate: Test, job 21, retry with: glab ci retry 21 -R example/app. Retry commands are for the user only. Never rerun automatically.'],
    ['review', 'checks finished on !1 at abcdef12: green'],
  ]);
  assert.equal(result.state.requests[1].trackRuns, false);
  assert.deepEqual((await gitlab(JSON.parse(JSON.stringify(result.state)), { watchReviewCI: true })).events, []);
});

test('a claimed GitHub cancellation uses one check read and deduplicates across restarts per head', async () => {
  const { github, routes, calls, pull } = fixture();
  const options = { watchReviewQueue: false };
  routes['issues/1/reactions'] = [{ user: { login: me }, content: 'eyes', created_at: now }];
  const runs = [{ name: 'Build', conclusion: 'cancelled' }];
  routes['commits/' + sha + '/check-runs'] = runs;
  const first = await github({}, options);
  assert.deepEqual(first.attention, [{ repo, pull, reasons: ['cancelled: Build'] }]);
  assert.deepEqual(calls, ['pulls', 'pulls/1/reviews', 'issues/1/reactions', 'commits/' + sha + '/check-runs']);
  calls.length = 0;
  const repeat = await github(JSON.parse(JSON.stringify(first.state)), options);
  assert.deepEqual(repeat.attention, []);
  assert.deepEqual(calls, ['pulls', 'pulls/1/reviews', 'commits/' + sha + '/check-runs']);
  pull.head.sha = 'next';
  routes['commits/next/check-runs'] = runs;
  assert.deepEqual((await github(repeat.state, options)).attention, first.attention);
});

test('GitHub cancellation eligibility includes approval on this head but excludes an older review', async () => {
  const { github, calls, routes } = fixture();
  const review = { user: { login: me }, state: 'APPROVED', commit_id: 'previous' };
  routes['pulls/1/reviews'] = [review];
  routes['commits/' + sha + '/check-runs'] = [{ name: 'Test', conclusion: 'cancelled' }];
  const options = { watchReviewQueue: false, watchReviewCI: true };
  assert.deepEqual((await github({}, options)).attention, []);
  assert.deepEqual(calls, ['pulls', 'pulls/1/reviews', 'issues/1/reactions']);
  review.commit_id = sha;
  assert.deepEqual((await github({}, options)).attention[0].reasons, ['cancelled: Test']);
});

test('GitLab baselines cancellations and keeps the notice signature across a failed jobs read', async () => {
  const { gitlab, routes, lookup } = fixture();
  routes['merge_requests/1/pipelines'] = [{ id: 2, sha, status: 'failed' }];
  routes['pipelines/2/jobs'] = [{ id: 1, name: 'Unit', status: 'canceled' }];
  const first = await gitlab(null);
  assert.deepEqual(first.events, []);
  const errors = [];
  const failed = await gitlab(first.state, {
    get(url) {
      if (url.includes('/jobs?')) throw new Error('unavailable');
      return lookup(url);
    },
    onError: (error, project, key) => errors.push([key, error.message]),
  });
  assert.deepEqual(errors, [['cancelled:1@' + sha, 'unavailable']]);
  assert.deepEqual((await gitlab(failed.state)).events, []);
});

test('approval waits have a check link and never count as failures, active siblings or retry candidates', async t => {
  const { github, posts, addJob, checks } = retryFixture(t);
  addJob(11, 'Unit Tests', 'action_required');
  addJob(12, 'Unit Tests', 'cancelled');
  const blocked = await github({}, { autoRerun });
  const text = githubWake(blocked, {});
  assert.match(text, /waiting for maintainer approval.*Unit Tests.*https:\/\/github.com\/example\/app\/actions\/runs\/10\/job\/11/);
  assert.doesNotMatch(text, /failing checks|cancelled duplicate|requested rerun|all checks passed/);
  assert.deepEqual(posts, []);
  assert.deepEqual((await github(blocked.state, { autoRerun })).attention, []);
  checks[0].conclusion = 'success';
  checks.pop();
  const done = await github(blocked.state, { flagCancelledRuns: false });
  assert.match(githubWake(done, {}), /all checks passed/);
});

test('a reviewer watching cancellations gets one approval link even with review CI switched off', async () => {
  const { github, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: sha }];
  routes['commits/' + sha + '/check-runs'] = [
    { name: 'Tests', conclusion: 'action_required', details_url: 'https://example.org/job/4' },
    { name: 'Tests', conclusion: 'cancelled' },
  ];
  const first = await github();
  assert.match(githubWake(first), /waiting for maintainer approval.*Tests.*https:\/\/example.org\/job\/4/);
  assert.doesNotMatch(githubWake(first), /cancelled duplicate|rerun with|failing checks/);
  assert.deepEqual((await github(first.state)).attention, []);
  const both = await github({}, { watchReviewCI: true });
  assert.equal(githubWake(both).match(/waiting for maintainer approval/g)?.length, 1);
});
