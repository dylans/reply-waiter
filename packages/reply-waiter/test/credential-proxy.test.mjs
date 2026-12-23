import '../scripts/isolate-credentials.mjs';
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
const runHook = (env, code) => run(process.execPath, ['--input-type=module', '-e', code], { cwd: root, env });
const configure = (dir, name, config) => fs.writeFileSync(path.join(dir, '..', name + '.json'), JSON.stringify(config));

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
  fs.chmodSync(dir, 0o750);
  assert.throws(() => readSecret(dir), /Unsafe proxy directory/);
  fs.chmodSync(dir, 0o700);
  const body = JSON.stringify({ request, nonce: 'a', at: Date.now() });
  assert.equal((await post(body)).status, 401);
  assert.equal((await post(body, 'wrong')).status, 401);
  assert.equal((await post(JSON.stringify({ request, nonce: 'old', at: Date.now() - 60000 }), secret)).status, 401);
  assert.equal(reads, 0);
  const fromPage = await fetch(url, { method: 'POST', body, headers: { origin: 'https://example.com', 'x-reply-signature': signature(secret, body) } });
  assert.equal(fromPage.status, 403);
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
  const pages = [];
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
        if (url.pathname.endsWith('/actions/runs'))
          return Response.json({ workflow_runs: [{ id: 7, workflow_id: 3, name: 'Deploy', status: 'completed', conclusion: 'success', created_at: 'c', run_started_at: 's', updated_at: 'u', html_url: 'h' }] });
        if (url.pathname.endsWith('/pulls/9'))
          return Response.json({ state: 'closed', merged_at: 'm', merge_commit_sha: 'abc', base: { ref: 'main' } });
        if (url.pathname.endsWith('/pulls')) pages.push(url.pathname + url.search);
        if (url.pathname.endsWith('/pulls'))
          return url.searchParams.has('page')
            ? Response.json([{ number: 2 }])
            : Response.json([{ number: 1 }], {
                headers: { link: '<https://api.github.com/repositories/42/pulls?state=open&page=2>; rel="next"' },
              });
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
 const gh=makeGh({ghUser:'reviewer'});
 assert.equal(gh('user')[0].login,'reviewer');
 assert.deepEqual(gh('repos/org/app/pulls?state=open').map(p=>p.number),[1,2]);
 assert.equal(gh.graphql('query { viewer { login } }',{}).data.ok,true);
 gh.retryJob('repos/org/app/actions/jobs/7/rerun');
 assert.equal(makeGhJson()(['api','user']).login,'reviewer');
 const [run]=makeGhJson()(['run','list','--repo','org/app','--commit','abc']);
 assert.deepEqual([run.databaseId,run.workflowDatabaseId,run.workflowName,run.createdAt,run.startedAt,run.updatedAt,run.url],[7,3,'Deploy','c','s','u','h']);
 assert.equal(makeGhJson()(['pr','view','9','--repo','org/app']).mergedAt,'m');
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
  assert.deepEqual(pages, ['/repos/org/app/pulls?state=open', '/repos/org/app/pulls?state=open&page=2']);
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
  const { env, home, dir } = homeFor(t);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  configure(dir, 'sentry', { instances: { errors: { url: 'https://startup.example.test' } } });
  execFileSync(process.execPath, [cli, 'install'], { env });
  const copied = path.join(home, '.claude', 'hooks', 'cli.mjs');
  const proxy = action => execFileSync(process.execPath, [copied, 'proxy', action], { env, encoding: 'utf8', timeout: 10000 });
  assert.match(proxy('status'), /stopped/);
  try {
    assert.match(proxy('start'), /running/);
    assert.match(proxy('start'), /running/);
    assert.match(proxy('status'), /running/);
    assert.ok(proxy('status').includes('https://startup.example.test'));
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
    ...['mutation Change { createIssue }', 'subscription { issueUpdated }'].flatMap(second => [
      ['github', 'https://api.github.com/graphql'],
      ['linear', 'https://api.linear.app/graphql'],
    ].map(([provider, url]) => ({ provider, url, method: 'POST', body: JSON.stringify({ query: `query Read { viewer { id } } ${second}` }) }))),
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
  assert.equal(storedCredential('reply-waiter-gitlab:https://code.test:8443', undefined, run), undefined);
  assert.equal(commands.at(-1)[0], 'security');
  assert.equal(storedCredential('reply-waiter-gitlab:http://localhost:8080', undefined, run), undefined);
  assert.equal(commands.at(-1)[0], 'security');
});

const issues = (origin, account = 'errors') => ({ provider: 'sentry', account, url: origin + '/api/0/projects/org/app/issues/' });
const user = origin => ({ provider: 'gitlab', url: origin + '/api/v4/user' });

test('the running proxy binds each issue tracker to its configured origin and reloads edits and removals', async t => {
  const reads = [];
  const sent = [];
  const { dir, env } = await local(t, {
    read: item => {
      reads.push(item);
      return item + '-fixture';
    },
    transport: async (url, init) => {
      sent.push([url, init.headers.authorization, init.redirect]);
      return Response.json([]);
    },
  });
  const first = 'https://errors.example.test:8443';
  const second = 'https://other.example.test';
  const invoke = request => proxyRequest(request, undefined, dir).then(response => response.status);
  const status = async () => (await run(process.execPath, [cli, 'proxy', 'status'], { env })).stdout;
  assert.equal(await invoke(issues(first)), 403);
  configure(dir, 'sentry', { instances: { errors: { url: first + '/' }, other: { url: second } } });
  assert.equal(await invoke(issues(first)), 200);
  assert.equal(await invoke(issues(second, 'other')), 200);
  assert.deepEqual(sent, [
    [issues(first).url, 'Bearer reply-waiter-errors-fixture', 'error'],
    [issues(second).url, 'Bearer reply-waiter-other-fixture', 'error'],
  ]);
  const listed = await status();
  assert.ok(listed.includes(first) && listed.includes(second));
  assert.doesNotMatch(listed, /fixture/);
  for (const request of [
    issues(second),
    issues(first, 'other'),
    issues('https://errors.example.test'),
    issues('https://errors.example.test:8444'),
    issues('https://errors.example.test.evil.test:8443'),
    issues('https://person@errors.example.test:8443'),
    { ...issues(first), url: first + '/api/0/organizations/' },
    user(first),
  ])
    assert.equal(await invoke(request), 403, request.url);
  assert.deepEqual(reads, ['reply-waiter-errors', 'reply-waiter-other']);
  configure(dir, 'sentry', {
    instances: { errors: { url: first, org: 'org' } },
    projects: [{ instance: 'errors', project: 'app' }],
  });
  await runHook(
    env,
    `
    import { check, readConfig } from './sentry-watcher.mjs';
    await check({ config: readConfig(), onError: error => { throw error; } });
  `
  );
  assert.equal(sent.length, 3);
  assert.equal(sent.at(-1)[0].split('?')[0], issues(first).url);
  assert.equal(sent.at(-1)[1], 'Bearer reply-waiter-errors-fixture');
  const replacement = path.join(dir, '..', 'replacement.json');
  fs.writeFileSync(replacement, JSON.stringify({ instances: { errors: { url: 'https://new.example.test' } } }));
  fs.renameSync(replacement, path.join(dir, '..', 'sentry.json'));
  assert.equal(await invoke(issues(first)), 403);
  assert.equal(await invoke(issues('https://new.example.test')), 200);
  const changed = await status();
  assert.ok(changed.includes('https://new.example.test') && !changed.includes(first) && !changed.includes(second));
  fs.writeFileSync(path.join(dir, '..', 'sentry.json'), '{');
  assert.equal(await invoke(issues('https://new.example.test')), 403);
  configure(dir, 'sentry', { instances: { errors: { url: first } } });
  assert.equal(await invoke(issues(first)), 200);
  fs.unlinkSync(path.join(dir, '..', 'sentry.json'));
  assert.equal(await invoke(issues(first)), 403);
});

test('only literal trusted origins reach the transport, with HTTP limited to localhost and no redirects', async t => {
  const calls = [];
  const { dir } = await local(t, {
    read: () => 'fixture',
    transport: async (url, init) => {
      calls.push([url, init.redirect]);
      return Response.redirect('https://unconfigured.test/');
    },
  });
  for (const url of [
    'http://other.test',
    'http://localhost.other.test',
    'https://*.example.test',
    'https://%2A.example.test',
    'https://user@errors.test',
    'https://errors.test?token=private',
    'https://errors.test#private',
    'ftp://errors.test',
    'https://errors.test/path',
  ]) {
    configure(dir, 'sentry', { instances: { errors: { url } } });
    const request = issues(new URL(url).origin);
    assert.equal((await proxyRequest(request, undefined, dir)).status, 403, url);
  }
  configure(dir, 'sentry', {
    instances: {
      errors: { url: 'https://one.test' },
      Errors: { url: 'https://two.test' },
      GitHub: { url: 'https://github.test' },
    },
  });
  for (const request of [
    issues('https://one.test'),
    issues('https://two.test', 'Errors'),
    issues('https://github.test', 'GitHub'),
  ]) {
    assert.equal((await proxyRequest(request, undefined, dir)).status, 403);
  }
  assert.equal(calls.length, 0);
  const localhost = 'http://localhost:8100';
  configure(dir, 'sentry', { instances: { errors: { url: localhost } } });
  assert.equal((await proxyRequest(issues('https://localhost:8100'), undefined, dir)).status, 403);
  assert.equal((await proxyRequest(issues(localhost), undefined, dir)).status, 502);
  assert.deepEqual(calls, [[issues(localhost).url, 'error']]);
});

test('GitLab projects and deploys use only the credential for the destination host', async t => {
  const sent = [];
  const { dir, env } = await local(t, {
    read: item => (item === 'reply-waiter-gitlab:https://missing.test' ? undefined : 'test-' + item),
    transport: async (url, init) => {
      sent.push([new URL(url).origin, init.headers.authorization]);
      return Response.json([]);
    },
  });
  configure(dir, 'gitlab', {
    projects: [{ host: 'code.test:8443' }, { host: 'https://missing.test' }, { host: 'http://unsafe.test' }],
  });
  configure(dir, 'deploy', {
    targets: [
      { provider: 'gitlab', host: 'https://ci.test/' },
      { provider: 'other', host: 'https://not-gitlab.test' },
    ],
  });
  const invoke = async origin => (await proxyRequest({ ...user(origin), account: 'injected' }, undefined, dir)).status;
  assert.equal(await invoke('https://code.test:8443'), 200);
  assert.equal(await invoke('https://ci.test'), 200);
  assert.equal(await invoke('https://gitlab.com'), 200);
  assert.equal(await invoke('https://missing.test'), 503);
  assert.deepEqual(sent, [
    ['https://code.test:8443', 'Bearer test-reply-waiter-gitlab:https://code.test:8443'],
    ['https://ci.test', 'Bearer test-reply-waiter-gitlab:https://ci.test'],
    ['https://gitlab.com', 'Bearer test-reply-waiter-gitlab'],
  ]);
  const { stdout } = await run(process.execPath, [cli, 'proxy', 'status'], { env });
  assert.ok(stdout.includes('https://code.test:8443') && stdout.includes('https://ci.test'));
  for (const origin of ['https://not-gitlab.test', 'https://code.test', 'http://unsafe.test', 'https://unsafe.test'])
    assert.equal(await invoke(origin), 403);
  configure(dir, 'deploy', { targets: [{ provider: 'gitlab', host: 'ci.test' }] });
  await runHook(
    env,
    `
    import assert from 'node:assert/strict';
    import { checkDeploy, gitlabBase } from './deploy-providers.mjs';
    import { proxyCredential } from './proxy-client.mjs';
    assert.throws(() => gitlabBase({ host: 'http://ci.test' }), /Invalid GitLab deploy host/);
    const target = { repo: 'test/app', host: 'ci.test' };
    await checkDeploy({ provider: 'gitlab', target }, { credentialFor: provider => proxyCredential(provider) });
  `
  );
  assert.equal(sent.length, 4);
  assert.deepEqual(sent.at(-1), ['https://ci.test', 'Bearer test-reply-waiter-gitlab:https://ci.test']);
  configure(dir, 'gitlab', { projects: [] });
  configure(dir, 'deploy', { targets: [] });
  assert.equal(await invoke('https://code.test:8443'), 403);
  assert.equal(await invoke('https://ci.test'), 403);
});

test('hook reports go only to the configured GlitchTip DSN, with no issue token or caller-supplied destination', async t => {
  const sent = [];
  const dsn = 'https://reportkey@errors.example.test:8443/17';
  const { dir, env } = await local(t, {
    read: item => (item === 'reply-waiter-sentry-dsn' ? dsn : 'issue-token'),
    transport: async (url, init) => {
      sent.push([url, init]);
      return new Response(null, { status: 200 });
    },
  });
  const report = () =>
    runHook(
      env,
      `
    import { errorReporter } from './error-report.mjs';
    console.log(await errorReporter({ hook: 'probe' }).report(new Error('test')));
  `
    );
  assert.equal((await report()).stdout.trim(), 'false');
  configure(dir, 'sentry', { instances: { errors: { url: 'https://errors.example.test:8443' } } });
  const result = await report();
  assert.equal(result.stdout.trim(), 'true');
  assert.doesNotMatch(result.stdout + result.stderr, /reportkey|issue-token/);
  assert.equal(sent.length, 1);
  const [[url, init]] = sent;
  assert.equal(url, 'https://errors.example.test:8443/api/17/envelope/');
  assert.equal(init.redirect, 'error');
  assert.match(init.headers['x-sentry-auth'], /sentry_key=reportkey/);
  assert.equal(init.headers.authorization, undefined);
  assert.equal(JSON.parse(init.body.split('\n')[0]).dsn, dsn);
  configure(dir, 'sentry', { instances: { errors: { url: 'https://other.example.test:8443' } } });
  assert.equal((await report()).stdout.trim(), 'false');
  assert.equal(sent.length, 1);
});

test('a proxied GitLab poll preserves explicit localhost HTTP and keeps the HTTPS credential separate', async t => {
  const calls = [];
  const { dir, env } = await local(t, {
    read: item => 'test-' + item,
    transport: async (url, init) => {
      calls.push([new URL(url), init.headers.authorization]);
      return Response.json(url.endsWith('/user') ? { username: 'reviewer' } : []);
    },
  });
  const origins = ['http://localhost:8080', 'https://localhost:8080'];
  configure(dir, 'gitlab', { projects: origins.map(host => ({ host, project: 'group/app', folder: '~/app' })) });
  await runHook(
    env,
    `
    import { check, readConfig } from './gitlab-watcher.mjs';
    await check({ config: readConfig(), onError: error => { throw error; } });
  `
  );
  for (const origin of origins) {
    const requests = calls.filter(([url]) => url.origin === origin);
    assert.ok(
      requests.some(([url]) => url.pathname === '/api/v4/user'),
      origin
    );
    assert.ok(
      requests.some(([url]) => url.pathname.endsWith('/merge_requests')),
      origin
    );
    assert.ok(requests.every(([, auth]) => auth === 'Bearer test-reply-waiter-gitlab:' + origin));
  }
});
