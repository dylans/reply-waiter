import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { amadanActivity } from '../amadan-source.mjs';
import { check } from '../github-watcher.mjs';
import { projectEvents } from '../gitlab-watcher.mjs';
import { reviewFeatures } from '../review-features.mjs';

const repo = 'example/app';
const me = 'reader';
const now = '2026-12-14T12:00:00Z';
const since = '2026-12-14T11:00:00Z';
const restart = state => JSON.parse(JSON.stringify(state));

test('GitHub polls the timeline before checks and threads, enriching each removal only once', async () => {
  const calls = [];
  const own = { number: 1, user: { login: me }, head: { sha: 'abc' }, title: 'Change' };
  const peer = { ...own, number: 2, user: { login: 'author' }, requested_reviewers: [{ login: me }], updated_at: now };
  let resolved = false;
  const gh = url => {
    const path = url.split('?')[0].slice(`repos/${repo}/`.length);
    calls.push(path);
    if (path === 'pulls') return [own, peer];
    if (path === 'pulls/1') return [own];
    if (path.endsWith('/timeline')) return [{ created_at: since, event: 'removed_from_merge_queue', node_id: 'event' }];
    return [];
  };
  gh.graphql = (_, { id }) => {
    calls.push(id ?? 'threads');
    if (id) return { data: { node: { reason: 'manual' } } };
    const nodes = [{ id: 'thread', isResolved: resolved, path: 'sample' }];
    return { data: { repository: { pullRequest: { reviewThreads: { nodes } } } } };
  };
  const config = {
    repos: [repo], watchOwnPullRequests: true, watchReviewThreads: true, watchReviewQueue: true,
    ignoreAuthors: [], ignoreCommenters: [],
  };
  const poll = state => check({
    config, me, gh, state: restart(state), now: () => now, reporter: { reportOnce: assert.fail },
    notifyReview: ({ claims }) => {
      calls.push('notify');
      claims();
    },
  });
  const first = await poll({});
  const trace = ['pulls', 'pulls/1/reviews', 'issues/1/comments', 'pulls/1/comments', 'issues/1/timeline',
    'event', 'pulls/1', 'commits/abc/check-runs', 'commits/abc/status', 'threads', 'pulls/2/reviews', 'notify', 'issues/2/reactions'];
  assert.deepEqual(calls, trace);
  assert.deepEqual(first.attention[0].reasons, ['removed from the merge queue']);
  assert.deepEqual(first.updates, []);
  resolved = true;
  calls.length = 0;
  const second = await poll(first.state);
  assert.deepEqual(calls, trace.filter(call => call !== 'event'));
  assert.deepEqual(second.attention, []);
  assert.deepEqual(second.updates.map(update => update.text), ['a review thread on sample was resolved']);
});

test('GitLab advances the issue cursor even when issue notifications are disabled', async () => {
  const project = { host: 'gitlab.com', project: repo, mineOnly: true };
  const calls = [];
  const get = async url => {
    const kind = url.split('?')[0].split('/').at(-1);
    calls.push(kind);
    return kind === 'issues' ? [{ iid: 1, created_at: now, assignees: [{ username: me }] }] : [];
  };
  const poll = (state, issue) => projectEvents({ project, get, me, state, now, events: { issue } });
  const first = await poll({ since }, false);
  assert.deepEqual(first.events, []);
  assert.deepEqual(first.state.issues, ['1']);
  assert.deepEqual((await poll({ ...restart(first.state), since }, true)).events, []);
  assert.deepEqual(calls, ['merge_requests', 'issues', 'merge_requests', 'issues']);
});

test('Amadan carries the handoff revision across a failed read and a restart', async () => {
  const thread = { hub: 'https://example.org', repo, branch: 'topic', postedAt: since };
  const calls = [];
  let next = 'review';
  const cli = async args => {
    const method = args.slice(0, 2).join(' ');
    calls.push(method);
    if (method === 'branch handoff') return next ? { code: 0, stdout: JSON.stringify({ next }) } : { code: 1, stderr: 'offline' };
    if (method === 'ci status') return { code: 0, stdout: 'example/app @ abc (branch topic): passed' };
    return { code: 0, stdout: '[]' };
  };
  const poll = previous => amadanActivity(thread, cli, { previous, handoffs: true, dependencies: false });
  const first = await poll();
  assert.deepEqual(calls, ['discuss list', 'branch handoff', 'ci status']);
  next = null;
  const missed = await poll(restart(first.snapshot));
  assert.deepEqual(missed.snapshot.handoff, first.snapshot.handoff);
  assert.equal(missed.snapshot.handoffRevision, 0);
  next = 'check';
  const changed = await poll(restart(missed.snapshot));
  assert.equal(changed.snapshot.handoffRevision, 1);
  assert.deepEqual(changed.events.map(event => event.text), ['handoff changed: next = check']);
  assert.deepEqual((await poll(restart(changed.snapshot))).events, []);
});

test('the registry keeps host-specific features separate and checks their capabilities', () => {
  const capabilities = new Set(['timeline', 'reactions', 'threads', 'issues', 'handoff', 'checks', 'discussions', 'identity']);
  const enabled = { watchReviewThreads: true, handoffs: true };
  const names = (provider, settings = enabled) => Object.keys(reviewFeatures({ capabilities }, settings, provider));
  assert.deepEqual(names('github'), ['timeline', 'threads', 'tabs']);
  assert.deepEqual(names('github', {}), ['timeline', 'tabs']);
  assert.deepEqual(names('gitlab'), ['issues']);
  assert.deepEqual(names('amadan'), ['landing', 'handoff', 'assignments', 'dependencies']);
  assert.deepEqual(names('amadan', {}), ['landing', 'assignments', 'dependencies']);
  capabilities.clear();
  for (const provider of ['github', 'gitlab', 'amadan']) assert.deepEqual(names(provider), []);
});
