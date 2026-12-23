import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { alertMessage, check, deliver, readConfig } from '../github-watcher.mjs';
import { emptyShare, recordToolUse, routingStore } from '../github-routing.mjs';
import { quietReport } from '../github-quiet.mjs';

const repo = 'example/app';
const me = 'reader';
const time = Date.parse('2026-12-16T10:00:00Z');
const at = minute => new Date(time + minute * 60000).toISOString();
const pull = (number = 1, sha = 'abcdef12') => ({
  number,
  head: { sha, ref: 'topic' },
  base: { ref: 'main', sha: 'base' },
  updated_at: at(0),
  user: { login: 'writer' },
  title: 'Example',
  body: 'Updated description',
});
const entry = (fields = {}) => ({ repo, pull: pull(), viewer: me, ...fields });
const share = fields => ({ ...emptyShare(), ...fields });
const review = (number, sha) => entry({ pull: pull(number, sha), reason: 'new' });
const comment = (login, id = 1, body = 'Note') => ({ user: { login }, id, body, created_at: at(0) });

function setup(t, quiet = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'github.json');
  fs.writeFileSync(file, JSON.stringify({ repos: [repo], quiet, reviewBots: ['review-service'], scope: false }));
  const config = readConfig(file);
  const store = routingStore(dir);
  const send = (fields, minute = 0, session = 's') =>
    alertMessage(share(fields), { config, store: routingStore(dir), session, now: time + minute * 60000 });
  const post = (command, actor = me, response = {}) =>
    recordToolUse(
      {
        session_id: 's',
        tool_input: { command },
        tool_response: response,
      },
      {
        store,
        actor,
        branchOf: () => 'topic',
        repoOf: () => repo,
        now: () => at(0),
        git: { remote: () => ({ host: 'github.com', path: repo }), revParse: () => 'abcdef12', branch: () => 'topic' },
      }
    );
  const routes = { pulls: [pull()] };
  const gh = url => routes[url.split(repo + '/')[1].split('?')[0]] ?? [];
  let state = { started: at(-60) };
  const poll = async minute => {
    const result = await check({ config, gh, me, state, now: () => at(minute) });
    state = structuredClone(result.state);
    return deliver({ result, store, session: 's', scope: false, now: at(minute) });
  };
  return { dir, config, send, post, routes, poll, store };
}

test('1. my own description edit is quiet only for its actor and session and exact change', async t => {
  const f = setup(t);
  const pr = f.routes.pulls[0];
  pr.user.login = me;
  pr.body = 'Original';
  await f.poll(-1);
  f.post('gh pr edit 1 -R example/app --body "Updated description"');
  pr.body = 'Updated description';
  const update = await f.poll(1);
  assert.equal(update.updates.length, 1);
  assert.equal(f.send(update, 1), null);
  assert.match(f.send(update, 1, 'another'), /description changed/);
  assert.doesNotMatch(JSON.stringify(f.store.sessions()), /Updated description/);
  for (const change of ['different actor', 'disabled', 'expired', 'different edit', 'failed edit']) {
    const g = setup(t, { selfCaused: change !== 'disabled' });
    g.post('gh pr edit 1 --body "Updated description"', change === 'different actor' ? 'someone' : me, {
      exit_code: Number(change === 'failed edit'),
    });
    const copy = structuredClone(update);
    if (change === 'expired') copy.updates[0].observed = time + 360000;
    if (change === 'different edit') copy.updates[0].pull.body = 'Another person';
    assert.match(g.send(copy, change === 'expired' ? 6 : 1), /description changed/);
  }
});

test('1. push, title, review, comment and rerun match specific actions and preserve independent failures', t => {
  const { post, send } = setup(t);
  post('git push origin topic');
  post('gh pr edit 1 -t Example');
  post('gh pr review 1 --comment');
  post('gh pr comment 1 -b note');
  post('gh run rerun 123 -R example/app');
  const fields = {
    updates: [entry({ kind: 'edited', text: 'the title changed without a new commit' })],
    feedback: [entry({ items: [comment(me), { ...comment(me, 2), submitted_at: at(0) }] })],
    attention: [entry({ reasons: ['requested rerun of Build (https://github.com/example/app/actions/runs/123)'] })],
    toReview: [review(1)],
  };
  assert.equal(send(fields), null);
  assert.match(send({ toReview: [review(1, 'next')] }), /new/);
  fields.feedback[0].items.push(comment('other', 3));
  fields.attention[0].reasons.push('failing checks: test');
  const mixed = send(fields);
  assert.match(mixed, /other: 1 comment/);
  assert.match(mixed, /failing checks: test/);
  assert.doesNotMatch(mixed, /rerun|reader|title changed/);
});

test('2. merge main only requires unchanged PR patches, complete comparison and base parentage', async t => {
  for (const mode of ['same', 'different', 'missing', 'incomplete', 'side', 'disabled']) {
    const f = setup(t, { mergeOnly: mode !== 'disabled' });
    const merge = { sha: 'abcdef12', parents: [{ sha: 'prev' }, { sha: 'main1' }] };
    const files = [{ filename: 'a.js', status: 'modified', patch: '+value', sha: 'blob' }];
    const range = {
      commits: [{ sha: 'prev', parents: [{ sha: 'first' }] }, merge],
      merge_base_commit: { sha: 'main1' },
      total_commits: 2,
      files,
    };
    f.routes['pulls/1/reviews'] = [{ state: 'APPROVED', commit_id: 'prev', user: { login: me } }];
    f.routes['compare/prev...abcdef12'] = [{ ...range, commits: [merge] }];
    f.routes['compare/main...abcdef12'] = [range];
    f.routes['compare/base...abcdef12'] = [{ ...range, total_commits: mode === 'incomplete' ? 3 : 2 }];
    f.routes['compare/base...prev'] = [
      { ...range, files: mode === 'missing' ? undefined : mode === 'different' ? [{ ...files[0], patch: '+other' }] : files },
    ];
    if (mode === 'side') {
      f.routes['compare/base...abcdef12'] = [
        { ...range, commits: [...range.commits, { sha: 'main1', parents: [] }], total_commits: 3 },
      ];
    }
    const result = await f.poll(0);
    assert.equal(result.toReview.length, 1);
    assert.equal(Boolean(f.send(result)), mode !== 'same', mode);
    if (mode === 'same') assert.equal(f.send(await f.poll(31), 31), null);
  }
});

test('3. Linear bot link and coverage stay quiet, configured findings, questions, decisions and humans survive', t => {
  const f = setup(t);
  const bots = [
    comment('linear[bot]'),
    { ...comment('coverage', 2), user: { type: 'Bot', login: 'coverage' } },
    comment('review-service', 3, '0 blocking, 0 questions'),
  ];
  const notice = items => ({ feedback: [entry({ items })] });
  assert.equal(f.send(notice(bots)), null);
  assert.match(setup(t, { botComments: false }).send(notice(bots)), /linear/);
  for (const item of [
    comment('review-service', 4, '1 blocking'),
    comment('review-service', 5, 'Why?'),
    { ...comment('review-service', 6), state: 'APPROVED' },
    comment('human', 7),
  ]) {
    const message = f.send(notice([...bots, item]));
    assert.match(message, new RegExp(item.user.login));
    assert.doesNotMatch(message, /linear|coverage/);
  }
});

test('4. holding comment then same head, changed head and direct re-request', async t => {
  for (const enabled of [true, false]) {
    const f = setup(t, { respectStance: enabled, digest: false, repeatCap: false });
    assert.match(f.send(await f.poll(0)), /new/);
    f.routes['issues/1/comments'] = [{ ...comment(me, 1, 'Holding for checks'), created_at: at(4) }];
    assert.equal(Boolean(f.send(await f.poll(31), 31)), !enabled);
    f.routes.pulls[0].requested_reviewers = [{ login: me }];
    f.routes['issues/1/timeline'] = [{ event: 'review_requested', created_at: at(32), requested_reviewer: { login: me } }];
    if (enabled) assert.match(f.send(await f.poll(32), 32), /review requested again/);
    f.routes.pulls[0] = pull(1, 'newsha');
    assert.match(f.send(await f.poll(33), 33), /new/);
  }
});

test('4. a fresh request after an approval or comment wakes once, even within reminder time', async t => {
  for (const state of ['COMMENTED', 'APPROVED']) {
    const f = setup(t);
    f.routes['pulls/1/reviews'] = [{ user: { login: me }, commit_id: 'abcdef12', state, submitted_at: at(-1) }];
    assert.equal(f.send(await f.poll(0)), null);
    f.routes.pulls[0].requested_reviewers = [{ login: me }];
    f.routes['issues/1/timeline'] = [{ event: 'review_requested', created_at: at(1), requested_reviewer: { login: me } }];
    assert.match(f.send(await f.poll(2), 2), /review requested again/);
    assert.equal(f.send(await f.poll(35), 35), null);
  }
});

test('5. digest groups by PR in each section, preserves human-only policy and collapses unchanged notices per day', t => {
  const fields = {
    feedback: [entry({ items: [comment('person')] })],
    attention: [entry({ reasons: ['failing checks: lint'] })],
    updates: [entry({ kind: 'green', text: 'all checks passed' })],
    closed: [entry({ pull: pull(2), merged: true })],
    toReview: [entry({ pull: pull(3), reason: 'two commits\nsubject', decision: { action: 'notify' } })],
  };
  const { send } = setup(t, { repeatCap: false });
  const first = send(fields);
  assert.match(
    first,
    /Needs action\n- #1 .*lint.*person.*\n- #3 .*two commits subject.*Do not review.*\nFYI\n- #1 .*\nClosed\n- #2 .*merged/
  );
  assert.equal(send(fields, 2), null);
  assert.equal(send(fields, 1440), first);
  assert.match(setup(t, { digest: false }).send(fields), /GitHub: new feedback/);
});

test('6. cap per head survives restart, never wakes alone and shows a repeat only as FYI', t => {
  const { send } = setup(t);
  assert.match(send({ toReview: [review(1)] }), /Needs action/);
  const repeat = { ...review(1), reason: 'new, still not reviewed' };
  assert.equal(send({ toReview: [repeat] }, 1440), null);
  assert.match(send({ toReview: [repeat, review(2)] }, 1441), /Needs action\n- #2 .*\nFYI\n- .*#1 .*already reported/);
  assert.match(send({ toReview: [review(1, 'other')] }, 1442), /Needs action/);
  const uncapped = setup(t, { repeatCap: false });
  for (const minute of [0, 1440]) assert.match(uncapped.send({ toReview: [review(1)] }, minute), /Needs action/);
});

test('7. synthetic December 16 replay and CLI count wakes, notices, batches and suppressions by rule', t => {
  const quiet = setup(t);
  const loud = setup(t, Object.fromEntries(Object.keys(quiet.config.quiet).map(key => [key, false])));
  const sample = [
    { toReview: [review(1), review(2)] },
    { feedback: [entry({ items: [comment('linear[bot]')] })] },
    { toReview: [review(1)] },
    { updates: [entry({ kind: 'edited', text: 'the description changed without a new commit' })] },
    { toReview: [entry({ reason: 'merge', mergeOnly: true })] },
    { toReview: [entry({ reason: 'held', stance: true })] },
    { attention: [entry({ reasons: ['failing checks: Lint'] })] },
  ];
  for (const [f, expected] of [
    [loud, 7],
    [quiet, 2],
  ]) {
    f.post('gh pr edit 1 --body "Updated description"');
    assert.equal(sample.filter((fields, i) => f.send(fields, i / 2)).length, expected);
  }
  const report = quietReport(quiet.dir, ['--since', '24h'], time + 3600000);
  assert.match(
    report,
    /sent: 3\nwakes: 2\nbatched: 1\nsuppressed: 5\nselfCaused: 1\nmergeOnly: 1\nbotComments: 1\nrespectStance: 1\ndigest: 1\nrepeatCap: 0/
  );
  assert.match(quietReport(quiet.dir, ['--since', '20m'], time + 3600000), /sent: 0/);
  assert.throws(() => quietReport(quiet.dir, ['--since', '0h']), /usage/);
  alertMessage(share({ toReview: [review(3)] }), { config: quiet.config, store: quiet.store, session: 's' });
  const cli = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../cli.mjs'), 'quiet-report'], {
    encoding: 'utf8',
    env: { ...process.env, REPLY_WAITER_STATE_DIR: quiet.dir },
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.stdout.trim(), quietReport(quiet.dir, []));
});

test('5. a Stop delivers pending, batched and newly polled notices together once', t => {
  const { store, dir } = setup(t);
  const now = new Date().toISOString();
  const config = path.join(dir, 'github.json');
  fs.writeFileSync(config, JSON.stringify({ repos: [repo], folders: { [dir]: repo } }));
  store.addBatch('s', share({ closed: [entry({ pull: pull(5), merged: true })] }), now);
  store.addPending('s', share({ updates: [entry({ kind: 'green', text: 'all checks passed' })] }), now);
  const fresh = { ...pull(7), updated_at: now };
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!/bin/sh
case "$4" in
  user) echo '[{"login":"reader"}]' ;;
  */pulls\\?*) echo '[[${JSON.stringify(fresh)}]]' ;;
  *) echo '[]' ;;
esac
`,
    { mode: 0o700 }
  );
  const run = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../github-watcher.mjs')], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 5000,
    input: JSON.stringify({ session_id: 's', cwd: dir }),
    env: { HOME: dir, PATH: dir + path.delimiter + process.env.PATH, REPLY_WAITER_GITHUB_CONFIG: config, REPLY_WAITER_STATE_DIR: dir },
  });
  assert.equal(run.status, 2, run.error?.message ?? run.stderr);
  assert.match(run.stderr, /Needs action\n- #7 .*\nFYI\n- #1 .*\nClosed\n- #5 /);
  assert.match(quietReport(dir, []), /sent: 3\nwakes: 1\nbatched: 2/);
  assert.equal(store.takePending('s'), null);
  assert.equal(store.takeBatch('s'), null);
});

test('a check that fails again after a rerun is reported, and one that only stays red is not', async t => {
  for (const quiet of [{}, { digest: false, repeatCap: false }]) {
    const f = setup(t, quiet);
    const own = { ...pull(), user: { login: me } };
    f.routes.pulls = [own];
    f.routes['pulls/1'] = { ...own, mergeable_state: 'clean' };
    const run = (id, name, conclusion) => ({ id, name, status: conclusion ? 'completed' : 'in_progress', conclusion });
    const checks = async (minute, ...runs) => {
      f.routes['commits/abcdef12/check-runs'] = runs;
      return f.send(await f.poll(minute), minute);
    };
    assert.match(await checks(1, run(1, 'unit', 'failure'), run(2, 'unit', 'failure')), /failing checks: unit/);
    assert.equal(await checks(2, run(1, 'unit', 'failure'), run(2, 'unit', 'failure')), null);
    assert.equal(await checks(3, run(1, 'unit', 'failure'), run(3, 'unit', null)), null);
    assert.match(await checks(4, run(1, 'unit', 'failure'), run(3, 'unit', 'failure')), /failing checks: unit/);
    assert.doesNotMatch((await checks(5, run(4, 'unit', 'success'))) ?? '', /failing checks/);
    assert.match(await checks(6, run(5, 'unit', 'failure')), /failing checks: unit/);
    assert.equal(await checks(7, run(5, 'unit', 'failure')), null);
  }
});

test('a commit status that fails again is reported too', async t => {
  const f = setup(t);
  const own = { ...pull(), user: { login: me } };
  f.routes.pulls = [own];
  f.routes['pulls/1'] = { ...own, mergeable_state: 'clean' };
  const status = async (minute, id, state) => {
    f.routes['commits/abcdef12/status'] = [{ id, context: 'build', state }];
    return f.send(await f.poll(minute), minute);
  };
  assert.match(await status(1, 1, 'failure'), /failing checks: build/);
  assert.equal(await status(2, 1, 'failure'), null);
  assert.equal(await status(3, 2, 'pending'), null);
  assert.match(await status(4, 3, 'failure'), /failing checks: build/);
});
