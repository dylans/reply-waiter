import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { keychainItem, parseDsn, readJsonFile } from './wake-engine/index.mjs';
import { microsoftAccessToken, sharepointScope } from './microsoft-graph.mjs';
import { driveAccessToken } from './drive-comments.mjs';
import { signInRefused } from './poll-failures.mjs';
import { configuredOrigin, proxyDir } from './proxy-client.mjs';

const origins = new Map(
  Object.entries({
    github: ['api.github.com'],
    gitlab: ['gitlab.com'],
    slack: ['slack.com'],
    linear: ['api.linear.app'],
    notion: ['api.notion.com'],
    figma: ['api.figma.com'],
    atlassian: ['api.atlassian.com'],
    google: ['gmail.googleapis.com', 'www.googleapis.com'],
    microsoft: ['graph.microsoft.com'],
    sentry: ['sentry.io', 'app.glitchtip.com'],
    granola: ['public-api.granola.ai'],
  })
);

const site = (provider, host) =>
  (provider === 'atlassian' && /^[a-z0-9-]+\.atlassian\.net$/.test(host)) ||
  (provider === 'microsoft' && /^[a-z0-9-]+\.sharepoint\.com$/.test(host));

function allowed(provider, url, method, body) {
  if (url.username || url.password || url.hash) return false;
  if (provider !== 'sentry' && provider !== 'gitlab') {
    if (url.protocol !== 'https:' || url.port) return false;
    if (!origins.get(provider)?.includes(url.hostname) && !site(provider, url.hostname)) return false;
  }
  const route = url.pathname;
  if (method === 'GET' && body === undefined) {
    switch (provider) {
      case 'github':
        return /^\/(user$|repos\/[^/]+\/[^/]+\/(pulls|issues|commits|actions|deployments|compare)(\/|$))/.test(route);
      case 'gitlab':
        return /^\/api\/v4\/(user$|projects\/)/.test(route);
      case 'slack':
        return /^\/api\/(auth\.test|conversations\.(replies|history|list))$/.test(route);
      case 'notion':
        return route === '/v1/comments';
      case 'figma':
        return /^\/v1\/files\/[^/]+\/comments$/.test(route);
      case 'atlassian':
        return /\/(rest\/api\/3\/issue\/[^/]+\/comment|wiki\/api\/v2\/(inline|footer)-comments\/[^/]+\/(children|versions\/1))$/.test(route);
      case 'google':
        return url.hostname === 'gmail.googleapis.com'
          ? route.startsWith('/gmail/v1/users/me/threads/')
          : /^\/(drive\/v3\/files\/[^/]+\/comments\/|calendar\/v3\/calendars\/)/.test(route);
      case 'microsoft':
        return site(provider, url.hostname) ? route.includes('/_api/web/') : route.startsWith('/v1.0/');
      case 'sentry':
        return /^\/api\/0\/projects\/[^/]+\/[^/]+\/issues\/$/.test(route);
      case 'granola':
        return /^\/v1\/notes(\/[^/]+)?$/.test(route);
      default:
        return false;
    }
  }
  if (method === 'POST' && (provider === 'github' || provider === 'linear') && route === '/graphql') {
    const { query } = JSON.parse(body);
    return typeof query === 'string' && /^\s*query\b/.test(query) && !/\b(mutation|subscription)\b/i.test(query);
  }
  if (method === 'POST' && provider === 'atlassian') return route.endsWith('/wiki/api/v2/users-bulk');
  const github = provider === 'github';
  if (!github && provider !== 'gitlab') return false;
  if (method === 'POST' && !body)
    return (github ? /^\/repos\/[^/]+\/[^/]+\/actions\/jobs\/\d+\/rerun$/ : /^\/api\/v4\/projects\/[^/]+\/jobs\/\d+\/retry$/).test(
      route
    );
  const reaction = github
    ? /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/reactions(\/\d+)?$/
    : /^\/api\/v4\/projects\/[^/]+\/merge_requests\/\d+\/award_emoji(\/\d+)?$/;
  const match = reaction.exec(route);
  if (!match) return false;
  if (method === 'DELETE') return !!match[1] && !body;
  return method === 'POST' && !match[1] && body === (github ? '{"content":"eyes"}' : '{"name":"eyes"}');
}

const reserved = new Set([...origins.keys(), 'sentry-dsn', 'discord', 'vercel', 'netlify', 'render', 'fly', 'railway', 'cloudflare']);
reserved.delete('sentry');

function originBindings([sentry, gitlab, deploy]) {
  const instances = new Map();
  const names = new Map();
  for (const [name, instance] of Object.entries(sentry?.instances ?? {})) {
    const key = name.toLowerCase();
    if (!/^[a-z0-9_-]+$/.test(key) || reserved.has(key) || key.startsWith('github-')) continue;
    if (names.has(key)) {
      instances.delete(names.get(key));
      continue;
    }
    names.set(key, name);
    const origin = configuredOrigin(instance?.url);
    if (origin) instances.set(name, origin);
  }
  const reports = new Set(instances.values());
  const projects = Array.isArray(gitlab?.projects) ? gitlab.projects : [];
  const targets = Array.isArray(deploy?.targets) ? deploy.targets.filter(t => t?.provider === 'gitlab') : [];
  const hosts = new Set([...projects, ...targets].map(entry => configuredOrigin(entry?.host, true)).filter(Boolean));
  const custom = new Set();
  for (const [provider, urls] of [
    ['sentry', reports],
    ['gitlab', hosts],
  ]) {
    for (const url of urls) {
      if (!origins.get(provider).some(host => 'https://' + host === url)) custom.add(url);
    }
  }
  return { instances, reports, hosts, custom: [...custom].sort() };
}

export function originPolicy(dir) {
  const files = ['sentry', 'gitlab', 'deploy'].map(name => path.join(dir, '..', name + '.json'));
  let last, bindings;
  const current = () => {
    const stamp = files
      .map(file => {
        const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
        return stat && [stat.ino, stat.ctimeNs, stat.mtimeNs].join(':');
      })
      .join('|');
    if (stamp !== last) {
      bindings = originBindings(files.map(file => readJsonFile(file)));
      last = stamp;
    }
    return bindings;
  };
  current();
  return current;
}

function itemFor(provider, account, url, policy) {
  if (provider === 'sentry') {
    if (policy().instances.get(account) !== url.origin) return;
    return 'reply-waiter-' + account;
  }
  if (provider === 'gitlab') {
    if (url.origin === 'https://gitlab.com') return 'reply-waiter-gitlab';
    if (!policy().hosts.has(url.origin)) return;
    return 'reply-waiter-gitlab:' + url.origin;
  }
  if (provider === 'github' && account) {
    if (typeof account !== 'string' || !/^[a-z0-9-]+$/i.test(account)) return;
    return 'reply-waiter-github-' + account;
  }
  return 'reply-waiter-' + provider;
}

export function storedCredential(item, account, run = execFileSync) {
  const read = (command, args) =>
    run(command, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
      env: { HOME: homedir(), PATH: '/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin' },
    }).trim();
  if (item === 'reply-waiter-github' || item.startsWith('reply-waiter-github-')) {
    if (!account) {
      const saved = keychainItem(item, run);
      if (saved) return saved;
    }
    return read('gh', ['auth', 'token', '--hostname', 'github.com', ...(account ? ['--user', account] : [])]);
  }
  return (
    keychainItem(item, run) ||
    (item === 'reply-waiter-gitlab' ? read('glab', ['config', 'get', 'token', '--host', 'gitlab.com']) : undefined)
  );
}

const failure = status => new Response(null, { status });
function authHeaders(provider, token) {
  if (provider === 'linear') return { authorization: token };
  if (provider === 'figma') return { 'x-figma-token': token };
  if (provider === 'atlassian') return { authorization: 'Basic ' + Buffer.from(token).toString('base64') };
  return { authorization: 'Bearer ' + token };
}
const outbound = (url, init, transport) => transport(url, { ...init, signal: AbortSignal.timeout(30000), redirect: 'error' });

async function report(body, read, transport, policy) {
  const dsn = parseDsn(read('reply-waiter-sentry-dsn'));
  if (!dsn) return failure(503);
  const url = new URL(dsn.endpoint);
  const hosted = url.protocol === 'https:' && !url.port && /^o\d+\.ingest(\.[a-z]+)?\.sentry\.io$/.test(url.hostname);
  if (!hosted && !policy().reports.has(url.origin)) return failure(403);
  const lines = body.split('\n');
  lines[0] = JSON.stringify({ ...JSON.parse(lines[0]), dsn: dsn.dsn });
  const response = await outbound(
    url.href,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-sentry-envelope',
        'x-sentry-auth': 'Sentry sentry_version=7, sentry_key=' + dsn.publicKey,
      },
      body: lines.join('\n'),
    },
    transport
  );
  return failure(response.ok ? 204 : 502);
}

export async function forward(
  { provider, account, url: address, method = 'GET', headers = {}, body },
  { read = storedCredential, transport = fetch, dir = proxyDir(), policy = originPolicy(dir) } = {}
) {
  if (provider === 'report') return report(body, read, transport, policy);
  const url = new URL(address);
  if (!allowed(provider, url, method, body)) return failure(403);
  const item = itemFor(provider, account, url, policy);
  if (!item) return failure(403);
  const credential = read(item, account);
  if (!credential) return failure(503);
  const safe = {};
  for (const key of ['accept', 'content-type', 'notion-version', 'x-github-api-version'])
    if (typeof headers[key] === 'string') safe[key] = headers[key];
  const refresh = (endpoint, init) => {
    const target = new URL(endpoint);
    if (target.origin !== 'https://oauth2.googleapis.com' && target.origin !== 'https://login.microsoftonline.com')
      throw new Error('Unknown sign-in host');
    return outbound(target.href, init, transport);
  };
  let token = credential;
  try {
    if (provider === 'google') token = await driveAccessToken(credential, refresh);
    if (provider === 'microsoft')
      token = await microsoftAccessToken(credential, {
        fetchImpl: refresh,
        ...(site(provider, url.hostname) && { scope: sharepointScope(url.hostname) }),
      });
  } catch (error) {
    if (error.consentMissing) return failure(403);
    if (signInRefused(error)) return failure(401);
    throw error;
  }
  if (!token) return failure(503);
  const auth = authHeaders(provider, token);
  const send = authorization => outbound(url.href, { method, body, headers: { ...safe, ...authorization } }, transport);
  let response = await send(auth);
  if (provider === 'gitlab' && response.status === 401) response = await send({ 'private-token': token });
  if (response.status >= 300 && response.status < 400) return failure(502);
  const sensitive = [token, credential, auth.authorization?.split(' ')[1]].filter(Boolean);
  const exposed = text => sensitive.some(value => text.includes(value));
  if (!response.ok) {
    const delay = response.headers.get('retry-after');
    return new Response(null, {
      status: response.status,
      headers: delay && /^\d+$/.test(delay) && !exposed(delay) ? { 'retry-after': delay } : {},
    });
  }
  const output = await response.text();
  if (exposed(output)) return failure(502);
  const returned = {};
  for (const key of ['content-type', 'link', 'x-next-page', 'retry-after']) {
    const field = response.headers.get(key);
    if (field && !exposed(field)) returned[key] = field;
  }
  return new Response(output || null, { status: response.status, headers: returned });
}
