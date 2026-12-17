import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { listen, loginItem } from '../credential-proxy.mjs';
import { proxyRequest, readSecret, signature } from '../proxy-client.mjs';
import { serviceCredential, linearReplies } from '../reply-waiter.mjs';
import { forward, storedCredential } from '../proxy-providers.mjs';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'cli.mjs');
const run = promisify(execFile);
function homeFor(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-proxy-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return {
    home,
    dir: path.join(home, '.config', 'reply-waiter', 'proxy'),
    env: { HOME: home, PATH: path.dirname(process.execPath), REPLY_WAITER_PROXY: '1' },
  };
}
async function local(t, options) {
  const fixture = homeFor(t);
  const server = await listen(fixture.dir, options);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { address, port } = server.address();
  assert.equal(address, '127.0.0.1');
  return { ...fixture, url: 'http://127.0.0.1:' + port + '/request' };
}

test('only a signed loopback request works, once, within its time window', async t => {
  let reads = 0;
  const { url, dir } = await local(t, {
    read: () => {
      reads++;
      return 'held-only-here';
    },
    transport: async () => Response.json({ ok: true }),
  });
  assert.equal(fs.statSync(path.join(dir, 'secret')).mode & 0o777, 0o600);
  const request = { provider: 'slack', url: 'https://slack.com/api/auth.test' };
  const post = (body, key) => fetch(url, { method: 'POST', body, headers: key ? { 'x-reply-signature': signature(key, body) } : {} });
  const secret = readSecret(dir);
  fs.chmodSync(path.join(dir, 'secret'), 0o644);
  assert.throws(() => readSecret(dir), /permissions/);
  fs.chmodSync(path.join(dir, 'secret'), 0o600);
  const body = JSON.stringify({ request, nonce: 'a', at: Date.now() });
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, 'wrong')).status, 401);
  assert.equal((await post(JSON.stringify({ request, nonce: 'old', at: Date.now() - 60000 }), secret)).status, 401);
  assert.equal(reads, 0);
  assert.equal((await post(body, secret)).status, 200);
  assert.equal((await post(body, secret)).status, 401);
  assert.equal(reads, 1);
  fs.unlinkSync(path.join(dir, 'secret'));
  await assert.rejects(proxyRequest(request, undefined, dir), /ENOENT/);
});

test('provider and host must match before a credential lookup, redirects and headers cannot override the destination', async t => {
  let reads = 0;
  let calls = 0;
  let observed;
  const { dir } = await local(t, {
    read: () => {
      reads++;
      return 'kept-inside';
    },
    transport: async (url, init) => {
      calls++;
      observed = init;
      return Response.redirect('https://elsewhere.invalid');
    },
  });
  const invoke = address =>
    proxyRequest(
      { provider: 'slack', url: address, headers: { authorization: 'injected', host: 'fake', cookie: 'bad' } },
      undefined,
      dir
    );
  for (const address of [
    'https://slack.com.invalid/api/auth.test',
    'https://slack.com@evil.test/api/auth.test',
    'https://x@slack.com/api/auth.test',
    'http://slack.com/api/auth.test',
    'https://slack.com:8443/api/auth.test',
    'https://api.github.com/user',
    'https://slack.com/api/chat.postMessage',
    'http://127.0.0.1/',
  ])
    assert.equal((await invoke(address)).status, 403, address);
  assert.equal(reads, 0);
  assert.equal((await invoke('https://slack.com/api/auth.test')).status, 502);
  assert.equal(calls, 1);
  assert.equal(observed.headers.authorization, 'Bearer kept-inside');
  assert.equal(observed.headers.cookie, undefined);
  assert.equal(observed.headers.host, undefined);
  assert.equal(observed.redirect, 'error');
});

test('an installed hook process polls every supported provider without seeing provider credentials', async t => {
  const secret = randomBytes(26).toString('hex');
  const requested = [];
  const outgoing = [];
  const failures = [];
  const { home, env } = await local(t, {
    read: item => {
      requested.push(item);
      if (item === 'reply-waiter-sentry-dsn') return 'https://' + secret + '@o123.ingest.sentry.io/1';
      if (['reply-waiter-google', 'reply-waiter-microsoft'].includes(item))
        return JSON.stringify({ client_id: 'test', client_secret: secret, refresh_token: secret });
      if (item === 'reply-waiter-atlassian') return 'user:' + secret;
      return secret;
    },
    transport: async (address, init) => {
      const url = new URL(address);
      outgoing.push(url.host);
      if (url.pathname.endsWith('/token')) {
        if (init.body.get('refresh_token') !== secret) failures.push('missing refresh');
        return Response.json({ access_token: secret });
      }
      const expected =
        url.host === 'api.linear.app'
          ? secret
          : url.host.endsWith('.atlassian.net')
          ? 'Basic ' + Buffer.from('user:' + secret).toString('base64')
          : 'Bearer ' + secret;
      if (
        url.host === 'api.figma.com'
          ? init.headers['x-figma-token'] !== secret
          : url.host.endsWith('.sentry.io')
          ? !init.headers['x-sentry-auth']?.includes(secret)
          : init.headers.authorization !== expected
      )
        failures.push(url.host);
      if (init.redirect !== 'error') failures.push('redirect');
      if (url.host === 'api.github.com') {
        if (url.pathname === '/user') return Response.json({ login: 'reviewer' });
        if (url.pathname === '/graphql') return Response.json({ data: { ok: true } });
        if (url.pathname.endsWith('/rerun')) return new Response(null, { status: 201 });
        if (url.pathname.endsWith('/reactions')) return Response.json([]);
        if (url.pathname.endsWith('/pulls'))
          return url.searchParams.has('page')
            ? Response.json([{ number: 2 }])
            : Response.json([{ number: 1 }], { headers: { link: '<' + address + '?page=2>; rel="next"' } });
      }
      if (url.host === 'gitlab.com' || url.host === 'sentry.io') return Response.json([]);
      if (url.host === 'api.linear.app')
        return Response.json({ data: { comment: { id: 'c', body: 'answer', children: { nodes: [] } } } });
      return Response.json({ ok: true, notes: [], messages: [], value: [], comments: [], results: [] });
    },
  });
  const cwd = path.join(home, 'hooks');
  fs.writeFileSync(
    path.join(home, '.config', 'reply-waiter', 'sentry.json'),
    JSON.stringify({
      instances: { sentry: { url: 'https://sentry.io', org: 'org' } },
      projects: [{ instance: 'sentry', project: 'app' }],
    })
  );
  execFileSync(process.execPath, [cli, 'install', '--codex', '--dir', cwd], { env });
  const source = `
 import assert from 'node:assert/strict';
 import {serviceCredential,repliesFor} from './reply-waiter.mjs';
 import {makeGh} from './github-watcher.mjs';
 import {makeGhJson} from './deploy-providers.mjs';
 import {hostToken} from './gitlab-watcher.mjs';
 import {slackApi,slackToken} from './slack-watcher.mjs';
 import {check as issues,readConfig} from './sentry-watcher.mjs';
 import {check as notes} from './granola-watcher.mjs';
 import {runReview} from './review-claims.mjs';
 import {errorReporter,reportingDsn} from './error-report.mjs';
 import {deployCredential} from './deploy-watcher.mjs';
 const no=()=>assert.fail('direct access');
 const credential=service=>serviceCredential(service,process.env,no,no);
 assert.equal(reportingDsn(process.env,no),undefined);
 assert.equal(credential('discord'),undefined);
 assert.equal(deployCredential('vercel',{},{readKeychain:no}),undefined);
 const gh=makeGh({ghUser:'reviewer'},no);
 assert.equal(gh('user')[0].login,'reviewer');
 assert.deepEqual(gh('repos/org/app/pulls').map(p=>p.number),[1,2]);
 assert.equal(gh.graphql('query { viewer { login } }',{}).data.ok,true);
 gh.retryJob('repos/org/app/actions/jobs/7/rerun');
 assert.equal(makeGhJson(no)(['api','user']).login,'reviewer');
 assert.equal(await runReview(['check','https://github.com/org/app/pull/1'],{fetchImpl:no}),'nobody else is reviewing');
 assert.equal(hostToken('gitlab.com',process.env,no,no).provider,'gitlab');
 assert.equal((await slackApi(slackToken(process.env,no),{},no)('auth.test')).ok,true);
 for(const service of ['slack','gitlab','linear','notion','figma','jira','gmail','calendar','drive','teams','sharepoint']){
   const thread={service,site:'https://team.atlassian.net',siteUrl:'https://team.sharepoint.com',host:service==='gitlab'?'https://gitlab.com':'team.sharepoint.com',issue:'ABC-1',project:'org/app',kind:'merge_requests',iid:1,fileKey:'file',fileId:'doc',channel:'c',threadId:'t',listPath:'lists',itemId:1};
   const data=await repliesFor(thread,credential(service),no);
   if(service==='linear')assert.equal(data[0].body,'answer');
 }
 await issues({config:readConfig(),fetchImpl:no,onError:error=>{throw error}});
 await notes({config:{},key:credential('granola'),state:{},fetchImpl:no});
 assert.ok(await errorReporter({hook:'probe'}).report(new Error('test')));
 console.log(JSON.stringify([process.env,process.argv]));
 `;
  const { stdout, stderr } = await run(process.execPath, ['--input-type=module', '-e', source], { cwd, env, timeout: 20000 });
  assert.equal((stdout + stderr).includes(secret), false);
  assert.deepEqual(failures, []);
  for (const provider of [
    'github-reviewer',
    'github',
    'gitlab',
    'slack',
    'linear',
    'notion',
    'figma',
    'atlassian',
    'google',
    'microsoft',
    'sentry',
    'granola',
    'sentry-dsn',
  ])
    assert.ok(requested.includes('reply-waiter-' + provider), provider);
  assert.ok(outgoing.includes('oauth2.googleapis.com'));
  assert.ok(outgoing.includes('login.microsoftonline.com'));
});

test('proxy errors and reflected credentials stay private and disabled mode still uses direct authentication', async t => {
  const secret = randomBytes(32).toString('hex');
  const { dir, env } = await local(t, {
    read: () => secret,
    transport: async url => {
      if (url.includes('slack')) throw new Error('Authorization: ' + secret);
      return new Response(secret, { headers: { authorization: secret } });
    },
  });
  for (const [provider, url] of [
    ['slack', 'https://slack.com/api/auth.test'],
    ['github', 'https://api.github.com/user'],
  ]) {
    const response = await proxyRequest({ provider, url }, undefined, dir);
    assert.equal(response.status, 502);
    assert.equal((await response.text()).includes(secret), false);
    assert.equal(response.headers.has('authorization'), false);
  }
  const token = serviceCredential('linear', {}, () => secret);
  await linearReplies({ threadId: '1' }, token, async (_, init) => {
    assert.equal(init.headers.authorization, secret);
    return Response.json({ data: { comment: null } });
  });
  const blocked = () => assert.fail('credential read');
  assert.equal(serviceCredential('linear', env, blocked, blocked).provider, 'linear');
  assert.equal((await forward({ provider: 'github', url: 'https://api.github.com/user' }, { read: () => undefined })).status, 503);
});

test('installed CLI starts, checks and stops a private proxy without registering a login item', async t => {
  const { env, home } = homeFor(t);
  execFileSync(process.execPath, [cli, 'install'], { env });
  const copied = path.join(home, '.claude', 'hooks', 'cli.mjs');
  const proxy = action => execFileSync(process.execPath, [copied, 'proxy', action], { env, encoding: 'utf8', timeout: 10000 });
  assert.match(proxy('status'), /stopped/);
  try {
    assert.match(proxy('start'), /running/);
    assert.match(proxy('start'), /running/);
    assert.match(proxy('status'), /running/);
    assert.equal(fs.existsSync(path.join(home, 'Library')), false);
  } finally {
    assert.match(proxy('stop'), /stopped/);
  }
  assert.match(proxy('status'), /stopped/);
  assert.throws(() => execFileSync(process.execPath, [copied, 'proxy', 'other'], { env, stdio: 'pipe' }));
});

test('explicit login item points to installed code and has no secret, including in dry runs', t => {
  const { env, home } = homeFor(t);
  const dir = path.join(home, 'hooks & code');
  const file = path.join(home, 'Library', 'LaunchAgents', 'com.reply-waiter.credential-proxy.plist');
  if (process.platform === 'darwin') {
    const install = (...extra) =>
      execFileSync(process.execPath, [cli, 'install', '--dir', dir, '--proxy-login', ...extra], { env, encoding: 'utf8' });
    assert.match(install('--dry-run'), /Would register/);
    assert.equal(fs.existsSync(file), false);
    assert.match(install(), /Registered/);
    assert.match(install(), /Registered/);
    execFileSync('/usr/bin/plutil', ['-lint', file]);
  } else loginItem(home, dir, false);
  const plist = fs.readFileSync(file, 'utf8');
  assert.match(plist, /hooks &amp; code\/credential-proxy.mjs/);
  assert.doesNotMatch(plist, /secret|TOKEN/);
});

test('an unavailable proxy never falls back to direct access or logs raw hook input', async t => {
  const { home, env } = homeFor(t);
  const pathToLog = path.join(home, 'input.log');
  const settings = { ...env, REPLY_WAITER_LOG: pathToLog, REPLY_WAITER_STATE_DIR: home };
  for (const script of ['reply-waiter.mjs', 'codex-reply-waiter.mjs']) {
    execFileSync(process.execPath, [path.join(root, script), 'post'], {
      env: settings,
      input: JSON.stringify({ session_id: 'x', cwd: home, tool_name: 'Bash', tool_input: { command: 'echo private' } }),
    });
  }
  assert.equal(fs.existsSync(pathToLog), false);
  const code = `
 import assert from 'node:assert/strict';
 import {serviceCredential,linearReplies} from './reply-waiter.mjs';
 const deny=()=>assert.fail('unexpected token read or direct request');
 const credential=serviceCredential('linear',process.env,deny,deny);
 assert.equal(credential.provider,'linear');
 await assert.rejects(linearReplies({threadId:'test'},credential,deny),/ENOENT/);
 `;
  execFileSync(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env });
});

test('only allowed methods, instance bindings and provider paths reach Keychain', async t => {
  const { dir } = homeFor(t);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(dir, '..', 'sentry.json'),
    JSON.stringify({ instances: { sentry: { url: 'https://sentry.io' }, slack: { url: 'https://sentry.io' } } })
  );
  for (const request of [
    {
      provider: 'github',
      url: 'https://api.github.com/graphql',
      method: 'POST',
      body: JSON.stringify({ query: 'mutation { createIssue }' }),
    },
    { provider: 'github', url: 'https://api.github.com/repos/org/repo/issues/1', method: 'DELETE' },
    { provider: 'gitlab', url: 'https://elsewhere.test/api/v4/user' },
    { provider: 'sentry', account: 'slack', url: 'https://sentry.io/api/0/projects/org/app/issues/' },
    { provider: 'sentry', account: 'sentry', url: 'https://app.glitchtip.com/api/0/projects/org/app/issues/' },
    { provider: 'microsoft', url: 'https://tenant.sharepoint.com.evil.test/_api/web/test' },
    { provider: 'atlassian', url: 'https://other.net/rest/api/3/issue/TEST-1/comment' },
  ])
    assert.equal((await forward(request, { dir, read: () => assert.fail('unexpected lookup') })).status, 403);
});

test('a stale proxy port cannot issue an unsigned reply to a hook', async t => {
  const { dir } = homeFor(t);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'secret'), randomBytes(32).toString('hex'), { mode: 0o600 });
  const server = http.createServer((_, response) => response.end('untrusted'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  fs.writeFileSync(path.join(dir, 'port'), String(server.address().port));
  await assert.rejects(proxyRequest({ control: 'status' }, undefined, dir), /Cannot verify/);
});

test('proxy account lookups keep a named GitHub account separate and pin the GitLab host', () => {
  const commands = [];
  const run = (bin, args, options) => {
    commands.push([bin, ...args]);
    if (bin === 'security') throw new Error('no entry');
    assert.deepEqual(Object.keys(options.env).sort(), ['HOME', 'PATH']);
    return 'fixture';
  };
  assert.equal(storedCredential('reply-waiter-github-reviewer', 'reviewer', run), 'fixture');
  assert.deepEqual(commands[0], ['gh', 'auth', 'token', '--hostname', 'github.com', '--user', 'reviewer']);
  assert.equal(storedCredential('reply-waiter-gitlab', undefined, run), 'fixture');
  assert.deepEqual(commands.at(-1), ['glab', 'config', 'get', 'token', '--host', 'gitlab.com']);
});
