import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { check } from '../github-watcher.mjs';
import { projectEvents } from '../gitlab-watcher.mjs';

const now = '2026-12-14T12:00:00Z';
const sha = 'abcdef123456';
const me = 'reader';
const repo = 'example/app';
const project = { host: 'gitlab.com', project: repo };
function fixture() {
  const pull = { updated_at: now, number: 1, user: { login: 'author' }, head: { sha }, base: { ref: 'main' }, title: 'Change' };
  const mr = { iid: 1, sha, author: { username: 'author' }, reviewers: [{ username: me }], title: 'Change', created_at: now };
  const routes = { 'pulls/1': [pull], 'merge_requests/1': mr };
  const calls = [];
  const lookup = (url) => {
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
        showCommitSubjects: true,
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
      showCommitSubjects: true,
      events: { review: true, opened: true, ready: true, pipeline: true },
      ...options,
    });
  return { pull, mr, routes, calls, github, gitlab, lookup };
}

for (const host of ['github', 'gitlab']) {
  async function summary(commits, old = 'old', status = 'ahead') {
    const { github, gitlab, routes, calls, mr } = fixture();
    mr.target_branch = 'main';
    routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: old }];
    routes['compare/' + old + '...' + sha] = [
      {
        status,
        files: [{}, {}],
        commits: commits.map(([id, parents, title]) => ({ sha: id, parents: parents.map((sha) => ({ sha })), commit: { message: title } })),
      },
    ];
    const own = commits.filter(([id]) => id !== 'side');
    routes['compare/main...' + sha] = [{ commits: own.map(([sha]) => ({ sha })) }];
    routes['merge_requests/1/notes'] = [{ id: 4, author: { username: me }, created_at: '2026-12-14T11:30:00Z' }];
    routes['merge_requests/1/versions'] = [
      { id: 2, head_commit_sha: sha, created_at: now },
      { id: 1, head_commit_sha: old, created_at: '2026-12-14T11:00:00Z' },
    ];
    routes['merge_requests/1/versions/2'] = {
      head_commit_sha: sha,
      commits: own.map(([id, parent_ids, title]) => ({ id, parent_ids, title })),
    };
    routes['repository/compare'] = { diffs: [{}, {}] };
    const run = host === 'github' ? github : gitlab;
    const result = await run();
    await run(result.state);
    assert.equal(
      calls.filter((route) => route.includes('compare')).length,
      host === 'github' && commits.some((item) => item[1].length > 1) ? 2 : 1,
    );
    return host === 'github' ? result.toReview[0].reason : result.events.find((item) => item.kind === 'review').detail;
  }
  test(host + ' subjects omit commit bodies and collapse merged history', async () => {
    const plain = await summary([[sha, ['old'], 'Title\nbody']]);
    assert.match(plain, /1 new commit since your review\n  Title\n  files changed: 2/);
    const merged = await summary([
      ['a', ['old'], 'first'],
      ['side', ['base'], 'unrelated'],
      ['merge', ['a', 'side'], 'Merge commit abc into topic'],
      [sha, ['merge'], 'last'],
    ]);
    assert.match(merged, /2 new commits since your review\n  first\n  last\n  merged main/);
    assert.doesNotMatch(merged, /unrelated/);
    const branch = await summary([
      ['topic', ['old'], 'feature'],
      [sha, ['old', 'topic'], 'merge into main'],
    ]);
    assert.match(branch, /feature/);
    assert.doesNotMatch(branch, /merged main/);
    const basedOnMain = await summary([
      ['side', ['old'], 'base only'],
      ['topic', ['side'], 'own work'],
      [sha, ['old', 'topic'], 'merge teammate branch'],
    ]);
    assert.match(basedOnMain, /1 new commit since your review\n  own work\n  files changed: 2/);
    const dirty = await summary([[sha, ['old'], '<em>Title</em>  \u202e\u0003  safe ' + 'x'.repeat(120)]]);
    assert.match(dirty, /Title safe x/);
    assert.doesNotMatch(dirty, /<em>|\u202e|\u0003|x{100}/);
    if (host === 'github') assert.equal(await summary([[sha, ['old'], 'title']], 'old', 'diverged'), 'head rewritten since your review');
  });
  test(host + ' limits subjects and detects rewrites', async () => {
    const many = Array.from({ length: 9 }, (_, i) => [i === 8 ? sha : String(i), [i === 0 ? 'old' : String(i - 1)], 'change ' + i]);
    const result = await summary(many);
    assert.match(result, /change 7\n  \+1 more/);
    assert.doesNotMatch(result, /change 8/);
    assert.equal(await summary([[sha, ['replacement'], 'rebased']]), 'head rewritten since your review');
  });
}

test('GitHub hides base history brought in through a teammate branch', async () => {
  const { github, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: 'old' }];
  const commits = [
    ['base', ['ancestor'], 'unrelated base work'],
    ['topic', ['old'], 'topic work'],
    ['nested', ['topic', 'base'], 'Merge commit abc into topic'],
    [sha, ['old', 'nested'], 'Merge topic into main'],
  ].map(([id, parents, message]) => ({ sha: id, parents: parents.map((sha) => ({ sha })), commit: { message } }));
  routes['compare/old...' + sha] = [{ commits, files: [] }];
  routes['compare/main...' + sha] = [{ commits: commits.slice(1) }];
  const result = await github();
  assert.match(result.toReview[0].reason, /1 new commit since your review\n  topic work\n  merged main/);
  assert.doesNotMatch(result.toReview[0].reason, /unrelated base work/);
});

test('GitHub mergeOnly rules use ancestry with or without subject display', async () => {
  const { github, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: 'old' }];
  const side = { sha: 'side', parents: [{ sha: 'old' }], commit: { message: 'side work' } };
  const merge = { sha, parents: [{ sha: 'old' }, { sha: 'side' }], commit: { message: 'Merge commit abc into topic' } };
  routes['compare/old...' + sha] = [{ commits: [side, merge], files: [] }];
  for (const showCommitSubjects of [false, true]) {
    const options = { showCommitSubjects, reviewRules: [{ name: 'skip', when: { mergeOnly: true }, action: 'ignore' }] };
    routes['compare/main...' + sha] = [{ commits: [merge] }];
    assert.deepEqual((await github({}, options)).toReview, []);
    routes['compare/main...' + sha] = [{ commits: [side, merge] }];
    assert.equal((await github({}, options)).toReview.length, 1);
  }
});

test('GitLab includes an explicit re-request alongside the new subjects', async () => {
  const { gitlab, routes } = fixture();
  routes['merge_requests/1/notes'] = [
    { id: 1, author: { username: me }, created_at: '2026-12-14T11:30:00Z' },
    { id: 2, author: { username: 'author' }, system: true, body: 'requested review from @reader', created_at: now },
  ];
  routes['merge_requests/1/versions'] = [
    { id: 2, head_commit_sha: sha, created_at: now },
    { id: 1, head_commit_sha: 'old', created_at: '2026-12-14T11:00:00Z' },
  ];
  routes['merge_requests/1/versions/2'] = { head_commit_sha: sha, commits: [{ id: sha, parent_ids: ['old'], title: 'new work' }] };
  routes['repository/compare'] = { diffs: [{}] };
  const result = await gitlab(undefined, { rules: [{ name: 'direct', when: { requested: 'direct' }, action: 'review' }] });
  assert.match(result.events[0].detail, /author asked you to review\n  1 new commit since your review\n  new work/);
});

test('GitLab finds an older review beyond 100 notes and keeps it across head changes', async () => {
  const { gitlab, routes, lookup, mr } = fixture();
  const recent = Array.from({ length: 100 }, (_, i) => ({ id: 110 - i, system: true, created_at: now }));
  const pages = [];
  const get = (url) => {
    if (!url.includes('/notes?')) return lookup(url);
    const params = new URL(url).searchParams;
    pages.push([params.get('sort'), params.get('page') ?? '1']);
    return params.get('page') === '2' ? [{ id: 1, author: { username: me }, created_at: '2026-12-14T11:30:00Z' }] : recent;
  };
  routes['merge_requests/1/versions'] = [
    { id: 2, head_commit_sha: sha, created_at: now },
    { id: 1, head_commit_sha: 'old', created_at: '2026-12-14T11:00:00Z' },
  ];
  routes['merge_requests/1/versions/2'] = { head_commit_sha: sha, commits: [{ id: sha, parent_ids: ['old'], title: 'first <unfinished' }] };
  routes['repository/compare'] = { diffs: [{}] };
  const first = await gitlab(undefined, { get });
  assert.match(first.events.find((event) => event.kind === 'review')?.detail ?? '', /first unfinished/);
  mr.sha = 'next';
  routes['merge_requests/1/versions'].unshift({ id: 3, head_commit_sha: mr.sha, created_at: now });
  routes['merge_requests/1/versions/3'] = {
    head_commit_sha: mr.sha,
    commits: [{ id: mr.sha, parent_ids: ['old'], title: 'second > change' }],
  };
  const next = await gitlab(JSON.parse(JSON.stringify(first.state)), { get });
  assert.match(next.events.find((event) => event.kind === 'review').detail, /second change/);
  assert.deepEqual(pages, [
    ['desc', '1'],
    ['desc', '2'],
    ['desc', '1'],
  ]);
});

test('GitHub shares the comparison between a merge rule and the subject alert', async () => {
  const { github, calls, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: 'old' }];
  routes['compare/old...' + sha] = [{
    files: [{}], commits: [{ sha, parents: [{ sha: 'old' }], commit: { message: 'One change' } }],
  }];
  const options = { reviewRules: [{ name: 'skip', when: { mergeOnly: true }, action: 'ignore' }] };
  const first = await github({}, options);
  assert.deepEqual(calls, ['pulls', 'pulls/1/reviews', 'compare/old...' + sha, 'issues/1/reactions']);
  assert.equal(first.toReview[0].reason, '1 new commit since your review\n  One change\n  files changed: 1');
  calls.length = 0;
  const repeat = await github(JSON.parse(JSON.stringify(first.state)), options);
  assert.deepEqual(repeat.toReview, []);
  assert.deepEqual(calls, ['pulls', 'pulls/1/reviews']);
});

test('GitLab shares the comment version across holds and summaries, then retries a failed comparison', async () => {
  const { gitlab, routes, calls, lookup } = fixture();
  routes['merge_requests/1/notes'] = [{ id: 4, author: { username: me }, created_at: '2026-12-14T11:30:00Z' }];
  routes['merge_requests/1/versions'] = [
    { id: 1, head_commit_sha: 'old', created_at: '2026-12-14T11:00:00Z' },
    { id: 2, head_commit_sha: sha, created_at: now },
  ];
  routes['merge_requests/1/versions/2'] = { head_commit_sha: sha, commits: [{ id: sha, parent_ids: ['old'], title: 'One change' }] };
  routes['repository/compare'] = { diffs: [{}] };
  const errors = [];
  const first = await gitlab(undefined, {
    holdReviewRequests: true,
    get(url) {
      const data = lookup(url);
      if (url.includes('/repository/compare?')) throw new Error('denied');
      return data;
    },
    onError: (error, project, key) => errors.push([key, error.message]),
  });
  assert.deepEqual(errors, [['compare:1@' + sha, 'denied']]);
  const reads = ['merge_requests', 'issues', 'merge_requests/1/notes', 'merge_requests/1/versions', 'merge_requests/1/versions/2', 'repository/compare'];
  assert.deepEqual(calls, reads);
  calls.length = 0;
  const retry = await gitlab(JSON.parse(JSON.stringify(first.state)), { holdReviewRequests: true });
  assert.deepEqual(calls, reads);
  assert.deepEqual(retry.events.map(event => event.detail), ['1 new commit since your review\n  One change\n  files changed: 1']);
  calls.length = 0;
  assert.deepEqual((await gitlab(retry.state, { holdReviewRequests: true })).events, []);
  assert.deepEqual(calls, reads.slice(0, 3));
});

test('a failed GitLab version lookup preserves the hold while recording the newer comment', async () => {
  const { gitlab, routes, calls, lookup } = fixture();
  const before = { since: now, requests: { 1: {
    comment: { id: 1, created_at: '2026-12-14T11:10:00Z' }, commentHead: sha, reviewHold: 'other', notes: [1],
  } } };
  routes['merge_requests/1/notes'] = [{ id: 2, author: { username: me }, created_at: now }];
  routes['merge_requests/1/reviewers'] = [{ state: 'requested_changes', user: { username: 'other' } }];
  const errors = [];
  const held = await gitlab(before, {
    holdReviewRequests: true,
    get(url) {
      if (url.includes('/versions?')) throw new Error('unavailable');
      return lookup(url);
    },
    onError: (error, project, key) => errors.push([key, error.message]),
  });
  assert.deepEqual(errors, [['comment-version:1', 'unavailable']]);
  assert.equal(held.state.requests[1].reviewHold, 'other');
  assert.equal(held.state.requests[1].commentHead, sha);
  assert.deepEqual(held.state.requests[1].comment, { id: 2, created_at: now });
  assert.deepEqual(held.events, []);
  assert.deepEqual(calls, ['merge_requests', 'issues', 'merge_requests/1/notes', 'merge_requests/1/reviewers']);
});

test('GitHub distinguishes missing, rewritten and incomplete history', async () => {
  const { lookup, routes } = fixture();
  routes['pulls/1/reviews'] = [{ user: { login: me }, state: 'COMMENTED', commit_id: 'old' }];
  const errors = [];
  const run = async page => {
    lookup.page = () => {
      if (page instanceof Error) throw page;
      return page;
    };
    const result = await check({
      config: { repos: [repo], watchReviewQueue: true, ignoreAuthors: [], showCommitSubjects: true },
      me, state: {}, gh: lookup, now: () => now, reporter: { reportOnce: (key, error) => errors.push([key, error.message]) },
    });
    return result.toReview[0].reason;
  };
  assert.equal(await run(Object.assign(new Error('gone'), { status: 1, stderr: '404' })), 'head rewritten since your review');
  assert.equal(await run({ commits: [], files: [], total_commits: 4 }), 'new commits since your review (incomplete comparison)');
  assert.deepEqual(errors, []);
  assert.equal(await run(undefined), 'new commits since your review');
  assert.deepEqual(errors, [['compare:example/app#1@' + sha, 'Missing comparison']]);
});
