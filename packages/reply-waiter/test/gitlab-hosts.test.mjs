import '../scripts/isolate-credentials.mjs';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitlabCredential, gitlabFetch, glabToken, trustsGitlab } from '../gitlab-fetch.mjs';
import { deployCredential, resolveGitlabMerge } from '../deploy-watcher.mjs';
import { hostToken } from '../gitlab-watcher.mjs';
import { postedComment, runThreadHook, serviceCredential } from '../reply-waiter.mjs';
import { nextReply } from '../codex-reply-waiter.mjs';
import { parseTarget, runReview } from '../review-claims.mjs';
import { letGo, startWatch, threadStore } from '../thread-routing.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-hosts-'));
const gitlabConfig = path.join(root, 'gitlab.json');
const deployConfig = path.join(root, 'deploy.json');
const hookPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../reply-waiter.mjs');
process.env.REPLY_WAITER_GITLAB_CONFIG = gitlabConfig;
process.env.REPLY_WAITER_DEPLOY_CONFIG = deployConfig;
process.env.PATH = path.join(root, 'bin');
delete process.env.GITLAB_HOST;

const configure = (projects = [], targets = []) => {
  fs.writeFileSync(gitlabConfig, JSON.stringify({ projects }));
  fs.writeFileSync(deployConfig, JSON.stringify({ targets }));
};
const none = () => undefined;
const signedIn = host => (host === 'git.example.com' ? 'glab-example' : undefined);
const answer = (status, body = [], headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), json: async () => body });
const neverFetch = async () => assert.fail('sent a request');
const refused = { message: /not one you set up or signed in to, so treat it as 403$/ };

const glabNote = (stdout, command = 'glab mr note 12 -m "Which branch?"') => ({
  session_id: 'a',
  hook_event_name: 'PostToolUse',
  tool_name: 'Bash',
  tool_input: { command },
  tool_response: { stdout, stderr: '' },
});

beforeEach(() => configure());

test('GitLab hosts are trusted when hosted, configured or signed in with glab, and only over https by default', () => {
  const trusts = address => trustsGitlab(address, { env: {}, readGlab: signedIn });
  assert.equal(trusts('https://gitlab.com/api/v4/user'), true);
  assert.equal(trusts('https://git.example.com/api/v4/user'), true);
  for (const address of [
    'http://gitlab.com/api', 'http://git.example.com/api', 'https://gitlab.com:8443/api', 'https://gitlab.com.example.org/api',
    'https://other.example.org/api', 'https://alex@gitlab.com/api', 'https://alex:pw@gitlab.com/api', 'https://gitlab.com@example.org/api',
    'ftp://gitlab.com/api', 'null/api', '', null,
  ]) {
    assert.equal(trusts(address), false, String(address));
  }
  configure([{ host: 'code.example.org' }, { host: 'http://plain.example.org:8080/' }], [{ provider: 'gitlab', host: 'https://deploys.example.org' }, { provider: 'vercel', host: 'https://not-gitlab.example.org' }]);
  assert.equal(trusts('https://code.example.org/api'), true);
  assert.equal(trusts('http://code.example.org/api'), false);
  assert.equal(trusts('http://plain.example.org:8080/api'), true);
  assert.equal(trusts('http://plain.example.org/api'), false);
  assert.equal(trusts('https://deploys.example.org/api'), true);
  assert.equal(trusts('https://not-gitlab.example.org/api'), false);
  assert.equal(trustsGitlab('https://env.example.org/api', { env: { GITLAB_HOST: 'env.example.org' }, readGlab: none }), true);
});

test('each GitLab host gets its own token, and shared tokens stay with gitlab.com and configured hosts', () => {
  const env = { GITLAB_TOKEN: 'shared' };
  const readKeychain = item => ({ 'reply-waiter-gitlab': 'keychain', 'reply-waiter-gitlab:https://code.example.org': 'own' })[item];
  const token = (host, options = {}) => gitlabCredential(host, { env, readKeychain, readGlab: signedIn, ...options });
  assert.equal(token('https://gitlab.com'), 'shared');
  assert.equal(token('https://gitlab.com', { env: {} }), 'keychain');
  assert.equal(token('https://git.example.com'), 'glab-example');
  assert.equal(token('http://git.example.com'), undefined);
  assert.equal(token('https://code.example.org'), undefined);
  assert.equal(token(null), undefined);
  configure([{ host: 'code.example.org' }, { host: 'git.example.com' }, { host: 'other.example.org' }]);
  assert.equal(token('https://code.example.org'), 'own');
  assert.equal(token('https://git.example.com'), 'glab-example');
  assert.equal(token('https://other.example.org'), 'shared');
  assert.equal(token('http://other.example.org'), undefined);
});

test('every GitLab token lookup refuses a host nobody set up', async () => {
  const env = { GITLAB_TOKEN: 'shared', REPLY_WAITER_GITLAB_TOKEN: 'watcher' };
  const host = 'https://other.example.org';
  const readKeychain = () => 'keychain';
  assert.equal(serviceCredential('gitlab', env, readKeychain, none, host), undefined);
  assert.equal(hostToken('other.example.org', env, readKeychain, none), undefined);
  assert.equal(hostToken('gitlab.com', env, readKeychain, none), 'watcher');
  assert.equal(deployCredential('gitlab', { host }, { env, readKeychain, readGlab: none }), undefined);
  await assert.rejects(runReview(['check', `${host}/acme/app/-/merge_requests/1`], { fetchImpl: neverFetch }), /No GitLab token/);
  assert.equal(serviceCredential('gitlab', { ...env, REPLY_WAITER_PROXY: '1' }, none, none, host), undefined);
  assert.equal(serviceCredential('gitlab', { ...env, REPLY_WAITER_PROXY: '1' }, none, none).provider, 'gitlab');
});

test('glab is asked about the host itself, without the shared tokens in the environment', () => {
  process.env.GITLAB_TOKEN = 'shared';
  process.env.OAUTH_TOKEN = 'shared';
  process.env.GITLAB_ACCESS_TOKEN = 'shared';
  try {
    const calls = [];
    glabToken('git.example.com', (command, args, options) => {
      calls.push([command, args, Object.values(options.env).includes('shared')]);
      return 'token\n';
    });
    assert.deepEqual(calls, [['glab', ['config', 'get', 'token', '--host', 'git.example.com'], false]]);
  } finally {
    delete process.env.GITLAB_TOKEN;
    delete process.env.OAUTH_TOKEN;
    delete process.env.GITLAB_ACCESS_TOKEN;
  }
});

test('the last step before every GitLab request checks the host again', async () => {
  for (const url of ['https://other.example.org/api/v4/user', 'http://gitlab.com/api/v4/user', 'https://alex@gitlab.com/api/v4/user']) {
    await assert.rejects(gitlabFetch(url, 'token', neverFetch), refused);
    await assert.rejects(gitlabFetch(url, { provider: 'gitlab' }, neverFetch), refused);
  }
  await assert.rejects(resolveGitlabMerge({ host: 'https://other.example.org', repo: 'acme/app', pull: '1' }, { fetchImpl: neverFetch, credentialFor: () => 'token' }), refused);
  await assert.rejects(runReview(['claim', 'https://other.example.org/acme/app/-/merge_requests/1'], { tokenOf: async () => 'token', fetchImpl: neverFetch }), refused);
  assert.equal(parseTarget('https://other.example.org/acme/app/-/merge_requests/1').host, 'https://other.example.org');
});

test('a redirect is followed on the same GitLab host only', async () => {
  const calls = [];
  const redirecting = location => async (url, init) => {
    calls.push([url, init.redirect]);
    return url.endsWith('/old') ? answer(301, null, { location }) : answer(200, { moved: true });
  };
  const moved = await gitlabFetch('https://gitlab.com/api/v4/old', 'token', redirecting('/api/v4/new'));
  assert.deepEqual(await moved.json(), { moved: true });
  assert.deepEqual(calls, [['https://gitlab.com/api/v4/old', 'manual'], ['https://gitlab.com/api/v4/new', 'manual']]);
  for (const location of ['https://other.example.org/new', '//other.example.org/new', 'http://gitlab.com/new', 'https://alex@gitlab.com/new']) {
    calls.length = 0;
    assert.equal((await gitlabFetch('https://gitlab.com/api/v4/old', 'token', redirecting(location))).status, 301);
    assert.equal(calls.length, 1);
  }
  calls.length = 0;
  assert.equal((await gitlabFetch('https://gitlab.com/api/v4/old', 'token', redirecting('/api/v4/new'), { method: 'POST' })).status, 301);
  assert.equal(calls.length, 1);
  calls.length = 0;
  const loop = async url => (calls.push(url), answer(302, null, { location: '/api/v4/old' }));
  assert.equal((await gitlabFetch('https://gitlab.com/api/v4/old', 'token', loop)).status, 302);
  assert.equal(calls.length, 6);
});

test('a glab note is watched on a known host, and an unknown host is never saved', () => {
  const link = host => `https://${host}/acme/app/-/merge_requests/12#note_501`;
  assert.equal(postedComment(glabNote(link('other.example.org'))).host, null);
  assert.equal(postedComment(glabNote(`${link('other.example.org')}\n${link('gitlab.com')}`)).host, 'https://gitlab.com');
  configure([{ host: 'other.example.org' }]);
  assert.equal(postedComment(glabNote(link('other.example.org'))).host, 'https://other.example.org');
});

const savedThread = {
  service: 'gitlab', commentId: '501', threadId: '501', host: 'https://other.example.org', project: 'acme/app',
  kind: 'merge_requests', iid: '12', postedAt: '2026-12-20T10:00:00Z', where: 'https://other.example.org/acme/app/-/merge_requests/12',
};

test('a saved watch from an older version is not polled on an unknown host', async () => {
  const store = threadStore(fs.mkdtempSync(path.join(root, 'state-')));
  letGo(store, startWatch(store, { session: 'a', thread: savedThread, now: Date.now() }));
  let polls = 0;
  const stop = async () => { throw new Error('stop'); };
  const run = () => runThreadHook({ session: 'a', store, fetchActivity: async () => (polls += 1, { replies: [] }), pause: stop });
  process.env.GITLAB_TOKEN = 'shared';
  try {
    assert.equal(await run(), null);
    assert.equal(polls, 0);
    const codex = { threads: [savedThread], credentialFor: (service, thread) => serviceCredential(service, process.env, none, none, thread.host), agentCommentIds: () => [], deadline: Date.now() + 1000, fetchReplies: neverFetch };
    assert.equal(await nextReply(codex), null);
    configure([{ host: 'other.example.org' }]);
    await assert.rejects(run(), /stop/);
    assert.equal(polls, 1);
  } finally {
    delete process.env.GITLAB_TOKEN;
  }
});

const runHook = (input, env) =>
  new Promise(resolve => {
    const child = spawn(process.execPath, [hookPath], { env });
    let stderr = '';
    child.stderr.on('data', chunk => (stderr += chunk));
    const timer = setTimeout(() => child.kill(), 15000);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
    child.stdin.end(JSON.stringify(input));
  });

test('the installed hook sends nothing to a host nobody set up, and says so once', async () => {
  const seen = [];
  const server = http.createServer((request, response) => {
    seen.push(request.url);
    response.setHeader('content-type', 'application/json');
    const later = new Date(Date.now() + 60000).toISOString();
    response.end(request.url.includes('/discussions') ? JSON.stringify([{ id: 'd', notes: [{ id: 501 }, { id: 502, body: 'main', created_at: later, author: { name: 'Sam' } }] }]) : '{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const host = `http://127.0.0.1:${server.address().port}`;
    const env = {
      PATH: path.join(root, 'bin'), HOME: root, REPLY_WAITER_STATE_DIR: path.join(root, 'hook-state'), GITLAB_TOKEN: 'fake-token',
      REPLY_WAITER_GITLAB_CONFIG: gitlabConfig, REPLY_WAITER_DEPLOY_CONFIG: deployConfig,
    };
    const input = glabNote(`${host}/acme/app/-/merge_requests/12#note_501`);
    const first = await runHook(input, env);
    assert.match(first.stderr, /replies to your GitLab comments won't wake this session/);
    assert.equal(first.code, 2);
    assert.deepEqual(await runHook(input, env), { code: 0, stderr: '' });
    assert.deepEqual(seen, []);
    configure([{ host }]);
    assert.match((await runHook(input, env)).stderr, /Sam replied to your comment/);
    assert.ok(seen.length > 0);
  } finally {
    server.close();
  }
});
