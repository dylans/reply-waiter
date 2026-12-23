import '../scripts/isolate-credentials.mjs';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { amadanActivity, amadanEvents } from '../amadan-source.mjs';
import { confluenceReplies, forgetConfluencePeople } from '../atlassian.mjs';
import { discordReplies, forgetDiscordCaches } from '../discord-source.mjs';
import { check as checkGranola } from '../granola-watcher.mjs';
import { saveKeychainItem } from '../keychain-save.mjs';
import { sharepointAccessNotice, sharepointReplies, teamsReplies } from '../microsoft-graph.mjs';
import { countFailure } from '../poll-failures.mjs';
import { forward } from '../proxy-providers.mjs';
import { firstReply, gmailReplies, runThreadHook, slackReplies } from '../reply-waiter.mjs';
import { check as checkSentry, issueEvents } from '../sentry-watcher.mjs';
import { startWatch, threadStore } from '../thread-routing.mjs';

const root = path.resolve(import.meta.dirname, '..');
const temporary = t => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-services-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
};
const start = Date.parse('2026-12-20T10:00:00Z');
const minutes = count => count * 60 * 1000;
const at = count => new Date(start + minutes(count)).toISOString();
const seconds = count => (start + minutes(count)) / 1000;

beforeEach(t => {
  forgetConfluencePeople();
  forgetDiscordCaches();
  process.env.REPLY_WAITER_STATE_DIR = temporary(t);
});

const hookFor = (t, options) => {
  const store = threadStore(temporary(t));
  let time = start + minutes(1);
  let polls = 0;
  let limit = Infinity;
  const run = ({ maxPolls = Infinity, ...more } = {}) => {
    limit = polls + maxPolls;
    return runThreadHook({
      session: 'a', store, now: () => time, credentialFor: () => 'key', agentCommentIds: () => [],
      pause: async ms => {
        polls += 1;
        if (polls >= limit) throw new Error('still waiting');
        time += ms;
      },
      ...options, ...more,
    });
  };
  return { store, run, waits: () => store.json.filesOf('watch').length };
};

const slackThread = { service: 'slack', commentId: '1', threadId: '1.0', channel: 'C1', postedAt: at(0), where: 'https://acme.slack.com/x' };
const slackAnswer = error => async () => Response.json(error ? { ok: false, error } : {
  ok: true, messages: [{ ts: `${seconds(2)}.000100`, text: 'Go ahead', user: 'U2' }],
});
const google = JSON.stringify({ client_id: 'i', client_secret: 's', refresh_token: 'r' });

test('an expired Slack, Google or Microsoft sign-in is named once a day and the wait resumes when it works', async t => {
  const microsoft = JSON.stringify({ client_id: 'app', tenant: 'acme', refresh_token: 'expired' });
  const refusal = body => async () => Response.json(body, { status: 400 });
  const cases = [
    ['slack', () => slackReplies(slackThread, 'token', slackAnswer('token_revoked')), /Slack replies keep failing \(Slack answered token_revoked\)\.\nThe saved sign-in was refused.*SLACK_TOKEN/],
    ['gmail', () => gmailReplies({ threadId: 't' }, google, refusal({ error: 'invalid_grant' })), /Gmail replies keep failing \(Google sign-in answered 400\)\.\nThe saved sign-in was refused.*google-sign-in\.mjs/],
    ['teams', () => teamsReplies({ chatId: 'c', postedAt: at(0) }, microsoft, refusal({ error: 'invalid_grant', error_codes: [700082] })), /Teams replies keep failing \(.*invalid_grant\)\)\.\nThe saved sign-in was refused, so it needs renewing: run `node microsoft-sign-in\.mjs/],
  ];
  for (const [service, refused, expected] of cases) {
    let works = false;
    const fetchActivity = async () => ({ replies: works ? [{ id: 'yes', body: 'Go ahead', createdAt: at(2), author: 'Sam' }] : await refused() });
    const hook = hookFor(t, { fetchActivity });
    const thread = { ...slackThread, service };
    assert.match((await hook.run({ thread, maxPolls: 6 })).message, expected);
    await assert.rejects(hook.run({ maxPolls: 200 }), /still waiting/);
    assert.equal(hook.waits(), 1, service);
    works = true;
    assert.match((await hook.run()).message, /Go ahead/);
  }
});

test('a wait that keeps running picks up a renewed sign-in without a new turn', async t => {
  let saved = 'expired';
  let reads = 0;
  const hook = hookFor(t, {
    credentialFor: () => {
      reads += 1;
      return saved;
    },
    fetchActivity: async (thread, credential) => {
      if (credential === 'renewed') return { replies: [{ id: 'yes', body: 'Go ahead', createdAt: at(2), author: 'Sam' }] };
      if (reads === 3) saved = undefined;
      if (reads === 4) saved = 'renewed';
      assert.equal(credential, 'expired');
      throw new Error('Linear answered 401');
    },
  });
  assert.match((await hook.run({ thread: { ...slackThread, service: 'linear' }, maxPolls: 10 })).message, /Go ahead/);
});

test('a refused thread still ends the wait, and refusals of the sign-in never count toward that', async t => {
  const hook = hookFor(t, { fetchActivity: () => slackReplies(slackThread, 'token', slackAnswer('channel_not_found')) });
  assert.match((await hook.run({ thread: slackThread, maxPolls: 6 })).message, /stopped watching .*channel_not_found/);
  assert.equal(hook.waits(), 0);
  const signIn = new Error('Google sign-in answered 400');
  const thread = new Error('Google answered 403');
  let state;
  for (const error of [signIn, signIn, signIn, signIn, thread]) state = countFailure(state, error);
  assert.deepEqual([state.lost, state.refusals], [false, 1]);
  for (const error of [thread, thread, thread, thread]) state = countFailure(state, error);
  assert.equal(state.lost, true);
});

const sharepoint = { service: 'sharepoint', siteUrl: 'https://acme.sharepoint.com/sites/launch', host: 'acme.sharepoint.com', listPath: 'lists(1)', itemId: '7', threadId: '12' };

test('an expired Microsoft sign-in on SharePoint is not mistaken for missing consent', async () => {
  const answer = body => async () => Response.json(body, { status: 400 });
  const credential = name => JSON.stringify({ client_id: 'app', tenant: 'acme', refresh_token: name });
  const expired = answer({ error: 'invalid_grant', error_codes: [700082] });
  assert.equal(await sharepointAccessNotice(sharepoint, credential('sp1'), expired), null);
  await assert.rejects(sharepointReplies(sharepoint, credential('sp2'), expired), /sign-in answered 400 \(invalid_grant\)$/);
  for (const body of [{ error: 'invalid_grant', error_codes: [65001] }, { error: 'invalid_grant', suberror: 'consent_required' }, { error: 'consent_required' }]) {
    assert.match(await sharepointAccessNotice(sharepoint, credential('sp3'), answer(body)), /AllSites\.Read/);
  }
});

test('the credential proxy answers 401 for an expired sign-in, 403 for missing consent and still fails on an outage', async () => {
  const credential = JSON.stringify({ client_id: 'app', client_secret: 's', tenant: 'acme', refresh_token: 'proxy' });
  const send = (provider, url, status, body) =>
    forward({ provider, url }, { read: () => credential, transport: async () => Response.json(body, { status }) });
  const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me/threads/1';
  assert.equal((await send('google', gmail, 400, { error: 'invalid_grant' })).status, 401);
  assert.equal((await send('microsoft', 'https://graph.microsoft.com/v1.0/me', 400, { error: 'invalid_grant', error_codes: [700082] })).status, 401);
  assert.equal((await send('microsoft', 'https://acme.sharepoint.com/_api/web/x', 400, { error: 'invalid_grant', error_codes: [65001] })).status, 403);
  await assert.rejects(send('google', gmail, 503, {}), /503/);
});

test('the credential proxy lets through the first version of a Confluence reply and no other', async () => {
  const send = version =>
    forward({ provider: 'atlassian', url: `https://acme.atlassian.net/wiki/api/v2/footer-comments/1/versions/${version}` }, { read: () => 'alex@example.com:token', transport: async () => Response.json({ number: 1 }) });
  assert.equal((await send('1')).status, 200);
  assert.equal((await send('2')).status, 403);
});

const runWatcher = (t, script, { config, fetchBody, security = 'exit 1', env = {}, home = temporary(t) }) => {
  const name = script.split('-')[0];
  fs.writeFileSync(path.join(home, `${name}.json`), JSON.stringify(config));
  fs.writeFileSync(path.join(home, 'security'), `#!/bin/sh\n${security}\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, 'fake.mjs'), [
    "import fs from 'node:fs';",
    "import timers from 'node:timers/promises';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const realNow = Date.now;',
    'let skipped = 0;',
    'let polls = 0;',
    'Date.now = () => realNow() + skipped;',
    "timers.setTimeout = async ms => { skipped += ms; polls += 1; if (polls > 40) { fs.writeSync(1, 'still waiting'); process.exit(0); } };",
    'syncBuiltinESMExports();',
    `globalThis.fetch = async (url, init) => { const token = init.headers.authorization.slice(7); url = String(url); ${fetchBody} };`,
  ].join('\n'));
  const run = (session = 's') => new Promise(resolve => {
    const child = execFile(process.execPath, [script], {
      cwd: root, timeout: 30000,
      env: {
        HOME: home, PATH: home, REPLY_WAITER_STATE_DIR: home, [`REPLY_WAITER_${name.toUpperCase()}_CONFIG`]: path.join(home, `${name}.json`),
        NODE_OPTIONS: `--import=${JSON.stringify(path.join(home, 'fake.mjs'))}`, ...env,
      },
    }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
    child.stdin.end(JSON.stringify({ session_id: session, cwd: home }));
  });
  return { home, run };
};

const sentryConfig = { instances: { errors: { url: 'https://errors.example.com', org: 'acme' }, other: { url: 'https://other.example.com', org: 'acme' } }, projects: [{ instance: 'errors', project: 'web' }, { instance: 'errors', project: 'api' }, { instance: 'other', project: 'web' }] };
const slackConfig = home => ({ ownerUserId: 'U1', channels: ['C1'], folder: home });
const watchers = [
  ['sentry-watcher.mjs', () => sentryConfig, "return url.includes('errors.') ? new Response('', { status: 401 }) : Response.json([]);", { REPLY_WAITER_ERRORS_TOKEN: 'x', REPLY_WAITER_OTHER_TOKEN: 'x' }, /^Error reports from errors \(web, api\): every check since .* has failed \(errors answered 401\)\.\nThe saved sign-in was refused.*REPLY_WAITER_ERRORS_TOKEN.*reply-waiter-errors/],
  ['granola-watcher.mjs', () => ({ titles: ['acme'] }), "return new Response('', { status: 401 });", { GRANOLA_API_KEY: 'x' }, /^Granola: every check since .* has failed \(Granola answered 401\)\.\nThe saved sign-in was refused.*GRANOLA_API_KEY/],
  ['slack-watcher.mjs', slackConfig, "return Response.json({ ok: false, error: 'token_revoked' });", { SLACK_TOKEN: 'x' }, /^Slack requests: every check since .* has failed \(Slack auth\.test failed \(token_revoked\)\)\.\nThe saved sign-in was refused.*SLACK_TOKEN/],
];

for (const [script, config, fetchBody, env, expected] of watchers) {
  test(`${script} tells each session about an expired sign-in once a day and keeps running`, async t => {
    const home = temporary(t);
    const { run } = runWatcher(t, script, { home, config: config(home), fetchBody, env });
    const first = await run();
    assert.equal(first.code, 2, first.stdout);
    assert.match(first.stderr, expected);
    assert.deepEqual(await run(), { code: 0, stdout: 'still waiting', stderr: '' });
    assert.match((await run('other')).stderr, expected);
    const told = fs.readdirSync(home).filter(name => name.startsWith('told-s-'));
    assert.equal(told.length, 1);
    fs.writeFileSync(path.join(home, told[0]), JSON.stringify({ at: new Date(Date.now() - minutes(60 * 25)).toISOString() }));
    assert.match((await run()).stderr, expected);
  });
}

const renewing = "if (token === 'old') { fs.writeFileSync(process.env.HOME + '/token', 'new'); return REFUSED; }";
const readToken = 'while read -r line; do echo "$line"; done < "$HOME/token"';

test('Granola and Slack read a renewed sign-in without a new turn', async t => {
  const cases = [
    ['granola-watcher.mjs', () => ({ titles: ['acme'] }), `${renewing.replace('REFUSED', "new Response('', { status: 401 })")} return Response.json(url.includes('?') ? { notes: [{ id: 'n1' }] } : { id: 'n1', title: 'Acme kickoff' });`, /Acme kickoff/],
    ['slack-watcher.mjs', slackConfig, `${renewing.replace('REFUSED', "Response.json({ ok: false, error: 'token_expired' })")} if (url.includes('auth.test')) return Response.json({ ok: true, user_id: 'U1', team_id: 'T1' }); globalThis.reads = (globalThis.reads ?? 0) + 1; return Response.json({ ok: true, messages: globalThis.reads < 2 ? [] : [{ ts: Math.floor(Date.now() / 1000 + 5) + '.000100', user: 'U1', text: 'ship it' }] });`, /ship it/],
  ];
  for (const [script, config, fetchBody, expected] of cases) {
    const home = temporary(t);
    fs.writeFileSync(path.join(home, 'token'), 'old\n');
    const body = fetchBody.replace("'/token', 'new'", "'/token', 'new\\n'");
    const { run } = runWatcher(t, script, { home, config: config(home), fetchBody: body, security: readToken });
    const result = await run();
    assert.match(result.stderr, expected, `${script} ${result.stdout}`);
  }
});

test('a brief failure of a watcher is not mentioned', async t => {
  const fetchBody = "globalThis.reads = (globalThis.reads ?? 0) + 1; return globalThis.reads % 3 ? new Response('', { status: 502 }) : Response.json({ notes: [] });";
  const { run } = runWatcher(t, 'granola-watcher.mjs', { config: { titles: ['acme'] }, fetchBody, env: { GRANOLA_API_KEY: 'x' } });
  assert.deepEqual(await run(), { code: 0, stdout: 'still waiting', stderr: '' });
});

const issue = (id, more = {}) => ({ id: String(id), title: `Error ${id}`, count: '1', firstSeen: at(-1000), ...more });
const issues = (from, to) => Array.from({ length: to - from + 1 }, (_, index) => issue(from + index));
const everything = { new: true, regression: true, spike: { events: 10, minutes: 60 }, assigned: true };
const sentry = { instances: { errors: { url: 'https://errors.example.com', org: 'acme' } }, projects: [{ instance: 'errors', project: 'web' }], events: everything, me: ['sam'] };
const pagedSentry = (list, { link = true, asked = [] } = {}) => async url => {
  const offset = Number(new URL(url).searchParams.get('cursor')?.split(':')[1] ?? 0);
  asked.push(url);
  const more = offset + 100 < list().length;
  const next = `<https://elsewhere.example.net/?cursor=0:${offset + 100}:0>; rel="next"; results="${more}"; cursor="0:${offset + 100}:0"`;
  return Response.json(list().slice(offset, offset + 100), { headers: link ? { link: `<https://errors.example.com/>; rel="previous"; results="false"; cursor="0:0:1", ${next}` } : {} });
};
const sentryRun = fetchImpl => {
  let state = {};
  let count = 0;
  return async () => {
    const result = await checkSentry({ config: sentry, state, tokenFor: () => 'token', fetchImpl, now: at((count += 2)) });
    assert.equal(result.failures?.size ?? 0, 0);
    state = result.state;
    return result.events.map(event => `${event.issue.id} ${event.detail}`);
  };
};

test('with more than 100 open Sentry issues, a change of order is not a regression, and a real one still is', async () => {
  let list = issues(1, 101);
  const asked = [];
  const poll = sentryRun(pagedSentry(() => list, { asked }));
  assert.deepEqual(await poll(), []);
  list = [list.at(-1), ...list.slice(0, -1)];
  assert.deepEqual(await poll(), []);
  list = issues(1, 101);
  assert.deepEqual(await poll(), []);
  list = issues(2, 102);
  await poll();
  list = issues(2, 102);
  await poll();
  list = issues(1, 102);
  assert.deepEqual(await poll(), ['1 came back after it was resolved']);
  assert.equal(asked.length, 12);
  assert.ok(asked.every(url => url.startsWith('https://errors.example.com/')));
});

test('an issue that slips between two Sentry pages during one read is not a regression', async () => {
  let list = issues(1, 150);
  const poll = sentryRun(pagedSentry(() => list));
  await poll();
  list = issues(1, 149);
  assert.deepEqual(await poll(), []);
  list = issues(1, 150);
  assert.deepEqual(await poll(), []);
});

test('a Sentry list too long to read whole, or without page links, closes nothing', async () => {
  let list = issues(1, 1200);
  const asked = [];
  const poll = sentryRun(pagedSentry(() => list, { asked }));
  await poll();
  assert.equal(asked.length, 10);
  for (const next of [[...issues(1101, 1200), ...issues(1, 1100)], issues(1, 1200)]) {
    list = next;
    assert.deepEqual(await poll(), []);
    assert.deepEqual(await poll(), []);
  }
  list = [issue(1250, { assignedTo: { name: 'sam' } }), ...issues(1, 1000)];
  assert.deepEqual(await poll(), []);
  let short = issues(1, 100);
  const unlinked = sentryRun(pagedSentry(() => short, { link: false }));
  await unlinked();
  short = issues(2, 101);
  await unlinked();
  await unlinked();
  short = issues(1, 100);
  assert.deepEqual(await unlinked(), []);
});

test('state saved before paging does not turn the later pages into regressions', () => {
  const saved = { since: at(-10), issues: { 1: { open: true, mine: false, samples: [] }, 101: { open: false, mine: false, samples: [] } } };
  const list = [...issues(1, 101), issue(102, { substatus: 'regressed', assignedTo: { name: 'sam' } })];
  const first = issueEvents({ project: sentry.projects[0], issues: list, state: saved, events: everything, me: ['sam'], now: at(0) });
  assert.deepEqual(first.events, []);
  assert.equal(first.state.issues['101'].open, true);
});

test('an issue missing from one whole read and then from a shortened one is not counted as closed', () => {
  const read = (list, state, complete) => issueEvents({ project: sentry.projects[0], issues: list, state, events: everything, now: at(0), complete });
  let { state } = read(issues(1, 150));
  for (const complete of [true, false]) state = read(issues(2, 150), state, complete).state;
  assert.deepEqual(read(issues(1, 150), state, true).events, []);
});

test('a new Sentry issue already assigned to you is one line', () => {
  const state = { since: at(-10), complete: true, issues: {} };
  const list = [issue(1, { firstSeen: at(-1), assignedTo: { name: 'sam' } })];
  const found = issueEvents({ project: sentry.projects[0], issues: list, state, events: everything, me: ['sam'], now: at(0) }).events;
  assert.deepEqual(found.map(event => [event.kind, event.detail]), [['new', 'new issue, assigned to you']]);
});

const granolaRun = answers => {
  let state = { since: at(0) };
  let count = 0;
  const errors = [];
  const poll = async (list, minute = (count += 5)) => {
    const asked = [];
    const fetchImpl = async url => {
      if (url.includes('?')) return Response.json({ notes: list });
      const id = url.split('/').at(-1);
      asked.push(id);
      const answer = answers[id];
      return typeof answer === 'number' ? new Response('', { status: answer }) : Response.json({ id, ...answer });
    };
    const result = await checkGranola({ config: { filters: [{ folder: null, titles: ['acme'], people: [], keywords: [] }] }, key: 'k', state, now: () => at(minute), fetchImpl, onError: error => errors.push(error.message) });
    state = result.state;
    return { found: result.matches.map(match => match.note.id), asked };
  };
  return { poll, errors, state: () => state };
};

test('an unreadable Granola note does not hold back the others, and a failing one is tried again', async () => {
  const answers = { gone: 404, broken: 500, good: { title: 'Acme kickoff' } };
  const { poll, errors, state } = granolaRun(answers);
  assert.deepEqual((await poll([{ id: 'gone' }, { id: 'broken' }, { id: 'good' }])).found, ['good']);
  assert.equal(state().since, at(5));
  assert.deepEqual(errors, ['Granola answered 500']);
  assert.deepEqual((await poll([])).asked, ['broken']);
  answers.broken = { title: 'Acme retro' };
  assert.deepEqual((await poll([])).found, ['broken']);
  assert.deepEqual((await poll([])).asked, []);
});

test('a Granola note is retried for a day, a rate limit stops the reads, a deleted note is dropped and a refused key fails the check', async () => {
  const answers = { broken: 500, limited: 429, waiting: { title: 'Acme plan' } };
  const { poll, state } = granolaRun(answers);
  await poll([{ id: 'broken' }]);
  await poll([], 60 * 25);
  assert.deepEqual(state().retry, []);
  assert.deepEqual((await poll([{ id: 'limited' }, { id: 'waiting' }], 60 * 26)).asked, ['limited']);
  assert.deepEqual((await poll([{ id: 'limited', deleted_at: at(0) }], 60 * 27)).found, ['waiting']);
  answers.refused = 401;
  await assert.rejects(poll([{ id: 'refused' }]), /answered 401/);
});

test('a Granola note that matches only after it is renamed is reported, once', async () => {
  const answers = { n1: { title: 'Untitled' } };
  const { poll } = granolaRun(answers);
  assert.deepEqual((await poll([{ id: 'n1' }])).found, []);
  answers.n1 = { title: 'Acme kickoff' };
  assert.deepEqual((await poll([{ id: 'n1' }])).found, ['n1']);
  assert.deepEqual((await poll([{ id: 'n1' }])).asked, []);
});

const hub = 'https://git.example.com';
const branchThread = { service: 'amadan', hub, repo: 'acme/widgets', branch: 'fix', threadId: 'acme/widgets@fix', postedAt: at(0), where: 'fix' };
const amadanFixture = discussions => {
  const shown = [];
  const cli = async args => {
    const ok = value => ({ code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
    if (args[1] === 'list') return ok(discussions.map(({ posts, ...item }) => ({ ...item, replies: posts.length, last_reply: posts.at(-1)?.created })));
    if (args[1] === 'show') {
      shown.push(args[3]);
      const { posts, ...discussion } = discussions.find(item => String(item.id) === args[3]);
      return ok({ discussion, posts });
    }
    return ok('acme/widgets @ 3f2a9c1 (branch fix): CI passed\n');
  };
  return { cli, shown };
};
const post = (id, minute) => ({ id, author: 'sam@example.com', body: `answer ${id}`, created: seconds(minute) });
const discussion = (id, posts) => ({ id, title: `Thread ${id}`, state: 'open', author: 'sam@example.com', branch: 'fix', created: seconds(-60), posts });

test('every Amadan discussion with a new reply is read, at most ten per check, oldest reply first', async t => {
  const discussions = Array.from({ length: 23 }, (_, index) => discussion(index + 1, [post(index + 1, 30 - index)]));
  const { cli, shown } = amadanFixture(discussions);
  const hook = hookFor(t, { fetchActivity: (thread, credential, previous) => amadanActivity(thread, cli, { previous }) });
  let messages = '';
  let before = 0;
  for (const expected of [10, 10, 3]) {
    messages += (await hook.run({ ...(before === 0 && { thread: branchThread }) })).message;
    assert.equal(shown.length - before, expected);
    before = shown.length;
  }
  for (const { id } of discussions) assert.match(messages, new RegExp(`answer ${id}\\b`));
  assert.equal(shown[0], '23');
  await assert.rejects(hook.run({ maxPolls: 3 }), /still waiting/);
  assert.equal(shown.length, 23);
  discussions[4].posts.push({ ...post(99, 26), created: discussions[4].posts[0].created });
  assert.match((await hook.run({ thread: { ...branchThread, postedAt: at(40) } })).message, /answer 99/);
  assert.deepEqual(shown.slice(23), ['5']);
});

test('Amadan discussions whose new posts are only the agent\'s own do not hide a later one', async t => {
  const own = id => ({ ...post(id, 5), agent: { session: 'a' } });
  const discussions = [...Array.from({ length: 12 }, (_, index) => discussion(index + 1, [own(index + 1)])), discussion(13, [post(13, 6)])];
  const { cli, shown } = amadanFixture(discussions);
  const hook = hookFor(t, { fetchActivity: (thread, credential, previous) => amadanActivity(thread, cli, { previous }) });
  assert.match((await hook.run({ thread: { ...branchThread, agentSession: 'a' }, maxPolls: 5 })).message, /answer 13/);
  assert.equal(shown.length, 13);
});

test('a restarted wait does not read the same Amadan discussions again', async t => {
  const { cli, shown } = amadanFixture([discussion(1, [{ ...post(1, 5), agent: { session: 'a' } }])]);
  const hook = hookFor(t, { fetchActivity: (thread, credential, previous) => amadanActivity(thread, cli, { previous }) });
  await assert.rejects(hook.run({ thread: { ...branchThread, agentSession: 'a' }, maxPolls: 2 }), /still waiting/);
  await assert.rejects(hook.run({ maxPolls: 2 }), /still waiting/);
  assert.deepEqual(shown, ['1']);
});

test('an Amadan review opened and decided between two checks is reported once, and an old verdict stays quiet', async t => {
  const review = (id, decidedAt) => ({ id: String(id), review: 'approved', reviewer: 'sam@example.com', at: seconds(decidedAt) });
  let reviews = [review(1, -30)];
  let polls = 0;
  const fetchActivity = async () => {
    polls += 1;
    if (polls === 3) reviews = [...reviews, review(2, 2)];
    return { replies: [], discussions: reviews, ci: null };
  };
  const hook = hookFor(t, { fetchActivity });
  const told = await hook.run({ thread: branchThread, maxPolls: 5 });
  assert.match(told.message, /review #2 was approved by sam@example\.com/);
  assert.doesNotMatch(told.message, /review #1/);
  await assert.rejects(hook.run({ maxPolls: 3 }), /still waiting/);
  await assert.rejects(hook.run({ thread: { ...branchThread, postedAt: at(3) }, maxPolls: 3 }), /still waiting/);
});

test('a verdict given while nothing was polling is still reported after the next post, but not the one the agent just gave', () => {
  const verdict = decidedAt => amadanEvents({ activity: { discussions: [{ id: '1', review: 'approved', reviewer: null, at: decidedAt }] }, seenDiscussions: undefined, since: at(0) }).events.length;
  assert.equal(verdict(seconds(0) + 60), 1);
  assert.equal(verdict(seconds(0) + 5), 0);
  assert.equal(verdict(seconds(0) - 60), 0);
});

test('Amadan branch state comes only from a checkout of the same hub and repo', async () => {
  const { cli } = amadanFixture([]);
  const thread = { ...branchThread, cwd: '/checkout' };
  const tip = 'a'.repeat(40);
  const stateFor = async origin => {
    const asked = [];
    const git = async (cwd, args) => {
      asked.push(args[0]);
      if (args[0] === 'remote') return origin;
      return args[0] === 'ls-remote' ? `ref: refs/heads/main\tHEAD\n${'b'.repeat(40)}\tHEAD\n${tip}\trefs/heads/fix` : '';
    };
    const activity = await amadanActivity(thread, cli, { git });
    return { asked, outcome: activity.snapshot.branch?.outcome };
  };
  assert.equal((await stateFor(`${hub}/acme/widgets.git`)).outcome, 'merged');
  for (const other of [`${hub}/acme/other`, 'https://elsewhere.example.net/acme/widgets', `${hub}/acme/widgets-old`]) {
    assert.deepEqual(await stateFor(other), { asked: ['remote'], outcome: undefined });
  }
});

const channel = '1200000000000000002';
const agentMessage = '1300000000000000003';
const discordThread = { service: 'discord', channel, commentId: agentMessage, threadId: agentMessage, postedAt: at(0) };
const snowflake = count => String(BigInt(agentMessage) + BigInt(count));
const busyDiscord = ({ total, answers, failAfter = Infinity }) => {
  let pages = 0;
  return async url => {
    const query = new URL(url).searchParams;
    if (url.endsWith('/users/@me')) return Response.json({ id: '1400000000000000004' });
    if (!query.has('after')) return Response.json({ type: 0 });
    pages += 1;
    if (pages > failAfter) throw new Error('aborted');
    const from = Number(BigInt(query.get('after')) - BigInt(agentMessage));
    const page = Array.from({ length: Math.min(100, Math.max(0, total - from)) }, (_, index) => from + index + 1);
    return Response.json(page.map(count => ({ id: snowflake(count), content: `message ${count}`, author: { id: '5', username: 'sam' }, timestamp: at(1), ...(answers.includes(count) && { message_reference: { message_id: agentMessage } }) })));
  };
};

test('a Discord reply past the first 2,000 messages is found by a new process, and an interrupted read keeps its place', async () => {
  const newProcess = (more, thread = discordThread) => {
    forgetDiscordCaches();
    return discordReplies(thread, 'token', busyDiscord({ total: 2450, answers: [50, 2400], ...more }));
  };
  await assert.rejects(newProcess({ failAfter: 3 }), /aborted/);
  assert.deepEqual((await newProcess({ failAfter: 20 })).map(reply => reply.id), [snowflake(50)]);
  assert.deepEqual((await newProcess({ failAfter: 5 })).map(reply => reply.id), [snowflake(50), snowflake(2400)]);
  assert.deepEqual((await newProcess({}, { ...discordThread, delivered: [snowflake(50)] })).map(reply => reply.id), [snowflake(2400)]);
});

test('old Discord positions are cleared when a new thread starts', async () => {
  const dir = process.env.REPLY_WAITER_STATE_DIR;
  const [old, recent] = ['old', 'recent'].map(name => path.join(dir, `discord-position-${name}.json`));
  for (const file of [old, recent]) fs.writeFileSync(file, '{}');
  const past = Date.now() / 1000 - 3 * 24 * 60 * 60;
  fs.utimesSync(old, past, past);
  await discordReplies(discordThread, 'token', busyDiscord({ total: 1, answers: [] }));
  assert.deepEqual([old, recent].map(file => fs.existsSync(file)), [false, true]);
});

test('Teams ignores your own messages and deleted ones, in chats and channels', async () => {
  const message = (id, user, more) => ({ id, messageType: 'message', createdDateTime: at(5), body: { content: id }, from: { user: { id: user, displayName: user } }, ...more });
  const value = [message('mine', 'me-id'), message('deleted', 'sam-id', { deletedDateTime: at(6) }), message('theirs', 'sam-id')];
  const fetchImpl = async url => {
    if (String(url).includes('login.microsoftonline.com')) return Response.json({ access_token: 'x', expires_in: 3600 });
    return Response.json(String(url).includes('/me?') ? { id: 'me-id' } : { value });
  };
  for (const [name, place] of [['chat', { chatId: 'c' }], ['channel', { teamId: 't', channelId: 'c', threadId: '1' }]]) {
    const thread = { service: 'teams', postedAt: at(0), ...place };
    const credential = JSON.stringify({ client_id: 'app', refresh_token: name });
    const replies = await teamsReplies(thread, credential, fetchImpl);
    assert.deepEqual(replies.filter(reply => !reply.byApp).map(reply => reply.id), ['theirs'], name);
  }
});

const page = { service: 'confluence', site: 'https://acme.atlassian.net', kind: 'footer', threadId: '3000', commentId: '3001', postedAt: at(0) };
const child = (id, number, minute, authorId = 'sam') => ({ id, version: { number, createdAt: at(minute), authorId }, body: { storage: { value: `<p>${id}</p>` } } });
const confluence = ({ children, first = {}, people = [] }) => {
  const asked = [];
  const fetchImpl = async url => {
    asked.push(url);
    if (url.endsWith('/users-bulk')) return people.length > 1 ? people.shift()() : people[0]?.() ?? Response.json({ results: [] });
    const version = /footer-comments\/(\w+)\/versions\/1$/.exec(url)?.[1];
    if (!version) return Response.json({ results: children, _links: {} });
    return typeof first[version] === 'number' ? new Response('', { status: first[version] }) : Response.json({ number: 1, authorId: 'sam', createdAt: at(first[version].minute) });
  };
  return { asked, read: async (thread = page) => firstReply(await confluenceReplies(thread, 'alex@example.com:token', fetchImpl), thread, ['3001']) };
};

test('an old Confluence reply that was edited is not new, but a new one edited before the check is', async () => {
  const { asked, read } = confluence({ children: [child('old', 2, 5), child('plain', 1, -5)], first: { old: { minute: -5 } } });
  assert.equal(await read(), null);
  assert.equal(await read(), null);
  assert.equal(asked.filter(url => url.includes('/versions/')).length, 1);
  const fresh = confluence({ children: [child('fresh', 3, 9)], first: { fresh: { minute: 5 } } });
  assert.equal((await fresh.read()).id, 'fresh');
  const handed = confluence({ children: [child('fresh', 3, 9)], first: { fresh: { minute: 5 } } });
  forgetConfluencePeople();
  assert.equal(await handed.read({ ...page, delivered: ['fresh'] }), null);
  assert.ok(handed.asked.every(url => !url.includes('/versions/')));
  const refused = confluence({ children: [child('hidden', 2, 5)], first: { hidden: 404 } });
  assert.equal((await refused.read()).id, 'hidden');
  await assert.rejects(confluence({ children: [child('later', 2, 5)], first: { later: 503 } }).read(), /answered 503/);
});

test('a failed Confluence people lookup is tried again, so a bot is not taken for a person', async () => {
  const bot = () => Response.json({ results: [{ accountId: 'bot', displayName: 'Bot', accountType: 'app' }] });
  const outage = confluence({ children: [child('3002', 1, 5, 'bot')], people: [() => new Response('', { status: 503 }), bot] });
  await assert.rejects(outage.read(), /answered 503/);
  assert.equal(await outage.read(), null);
  forgetConfluencePeople();
  const refused = confluence({ children: [child('3002', 1, 5, 'bot')], people: [() => new Response('', { status: 403 }), bot] });
  assert.equal((await refused.read()).author, 'Someone');
  assert.equal(await refused.read(), null);
});

test('a Keychain item is saved without its secret on the command line, and nothing unsafe is sent', () => {
  const runs = [];
  const save = (secret, run = (...args) => runs.push(args)) => saveKeychainItem({ service: 'reply-waiter-x', label: 'X', secret, account: 'octocat' }, run);
  save('{"token":"a\\\\b"}');
  const [command, args, options] = runs[0];
  assert.deepEqual([command, args], ['security', ['-i']]);
  assert.equal(options.input, 'add-generic-password -U -a "octocat" -s "reply-waiter-x" -l "X" -w "{\\"token\\":\\"a\\\\\\\\b\\"}"\n');
  assert.throws(() => save('one\ndelete-generic-password -s x'), /control characters/);
  assert.throws(() => save('x'.repeat(4000)), /too long/);
  assert.equal(runs.length, 1);
  assert.throws(() => save('hunter2', () => { throw new Error('hunter2'); }), error => !error.message.includes('hunter2'));
  for (const file of ['google-sign-in.mjs', 'microsoft-sign-in.mjs', 'microsoft-graph.mjs']) {
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'), /add-generic-password/);
  }
});

test('the wait keeps what it read across a new post in the same thread', t => {
  const store = threadStore(temporary(t));
  const first = startWatch(store, { session: 'a', thread: { ...branchThread, read: { 4: '1:1' } }, now: start });
  store.locks.releaseLock('wait', first.id);
  assert.deepEqual(startWatch(store, { session: 'a', thread: branchThread, now: start }).thread.read, { 4: '1:1' });
});
