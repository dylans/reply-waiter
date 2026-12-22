import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './wake-engine/index.mjs';

export const proxyDir = () => path.join(os.homedir(), '.config', 'reply-waiter', 'proxy');
export const proxyEnabled = (env = process.env) => env.REPLY_WAITER_PROXY === '1';

export function configuredOrigin(value, allowHost = false) {
  if (typeof value !== 'string') return;
  const address = allowHost && !value.includes('://') ? 'https://' + value : value;
  if (!/^https?:\/\/[^\s\\/?#*@%]+\/?$/i.test(address)) return;
  const url = URL.parse(address);
  if (!url || url.hostname.includes('*')) return;
  if (url.protocol === 'https:' || url.hostname === 'localhost') return url.origin;
}

const services = new Map(
  Object.entries({
    github: 'github',
    gitlab: 'gitlab',
    slack: 'slack',
    linear: 'linear',
    notion: 'notion',
    figma: 'figma',
    jira: 'atlassian',
    confluence: 'atlassian',
    gmail: 'google',
    drive: 'google',
    calendar: 'google',
    teams: 'microsoft',
    outlook: 'microsoft',
    sharepoint: 'microsoft',
    granola: 'granola',
    sentry: 'sentry',
  })
);

export function proxyCredential(service, env = process.env, account) {
  const provider = services.get(service);
  return provider && proxyEnabled(env) ? { provider, account } : undefined;
}

export function checkDirectory(dir) {
  const folder = fs.lstatSync(dir);
  if (!folder.isDirectory() || folder.mode & 0o077 || folder.uid !== process.getuid?.()) throw new Error('Unsafe proxy directory');
}

export function readSecret(dir) {
  checkDirectory(dir);
  const name = path.join(dir, 'secret');
  const stat = fs.lstatSync(name);
  if (!stat.isFile() || stat.mode & 0o077 || stat.uid !== process.getuid?.()) throw new Error('Unsafe proxy secret permissions');
  const secret = fs.readFileSync(name, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('Invalid proxy secret');
  return secret;
}

export const signature = (secret, body) => createHmac('sha256', secret).update(body).digest('hex');

export function responseSignature(secret, requestId, status, headers, data) {
  const fields = ['content-type', 'link', 'x-next-page', 'retry-after'].map(name => headers.get(name));
  return createHmac('sha256', secret)
    .update(JSON.stringify(['response', requestId, status, fields]))
    .update(data)
    .digest('hex');
}

export async function proxyRequest(request, signal, dir = proxyDir()) {
  const port = Number(fs.readFileSync(path.join(dir, 'port'), 'utf8'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid proxy port');
  const body = JSON.stringify({ request, at: Date.now(), nonce: randomBytes(16).toString('hex') });
  const secret = readSecret(dir);
  const requestId = signature(secret, body);
  const response = await fetch('http://127.0.0.1:' + port + '/request', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', 'x-reply-signature': requestId },
    body,
    signal: signal ?? AbortSignal.timeout(30000),
  });
  const data = Buffer.from(await response.arrayBuffer());
  const proof = response.headers.get('x-reply-proof');
  const expected = responseSignature(secret, requestId, response.status, response.headers, data);
  if (!/^[a-f0-9]{64}$/.test(proof) || !timingSafeEqual(Buffer.from(proof), Buffer.from(expected))) {
    throw new Error('Cannot verify the credential proxy response.');
  }
  return new Response(data.length ? data : null, { status: response.status, headers: response.headers });
}

export function providerFetch(credential, direct) {
  if (!credential?.provider) return direct;
  return (url, init = {}) => {
    const headers = new Headers(init.headers);
    const forwarded = {};
    for (const name of ['accept', 'notion-version', 'content-type', 'x-github-api-version']) {
      if (headers.has(name)) forwarded[name] = headers.get(name);
    }
    return proxyRequest(
      {
        provider: credential.provider,
        account: credential.account,
        url: String(url),
        headers: forwarded,
        method: init.method ?? 'GET',
        body: init.body,
      },
      credential.signal ? AbortSignal.any([credential.signal, init.signal].filter(Boolean)) : init.signal
    );
  };
}

async function githubRequest({ account, endpoint, method, body, paginate }) {
  const call = providerFetch({ provider: 'github', account });
  const results = [];
  const seen = new Set();
  const first = new URL('https://api.github.com/' + endpoint.replace(/^\//, ''));
  let url = first.href;
  do {
    if (seen.has(url)) throw new Error('Repeated GitHub page');
    seen.add(url);
    const response = await call(url, {
      method,
      body,
      headers: { accept: 'application/vnd.github+json', ...(body && { 'content-type': 'application/json' }) },
    });
    if (!response.ok) return { status: response.status };
    const data = await response.text();
    const item = data ? JSON.parse(data) : null;
    if (endpoint === 'graphql' && item?.errors?.length) return { status: 502 };
    if (!paginate) return { data: item };
    results.push(item);
    const next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link'))?.[1];
    url = next && first.origin + first.pathname + new URL(next).search;
  } while (url);
  return { data: results.flat() };
}

export function proxyGithub(account) {
  const request = (endpoint, params = {}) => {
    const { data, status } = JSON.parse(
      execFileSync(process.execPath, [fileURLToPath(import.meta.url), 'github'], {
        input: JSON.stringify({ account, endpoint, ...params }),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { HOME: os.homedir() },
        timeout: 60000,
        maxBuffer: 64 * 1024 * 1024,
      })
    );
    if (status) throw Object.assign(new Error('GitHub proxy answered ' + status), { status: 1, stderr: String(status) });
    return data;
  };
  const gh = endpoint => request(endpoint, { paginate: true });
  gh.page = endpoint => request(endpoint);
  gh.graphql = (query, variables) => request('graphql', { method: 'POST', body: JSON.stringify({ query, variables }) });
  gh.retryJob = endpoint => request(endpoint, { method: 'POST' });
  return gh;
}

if (isMainModule(import.meta.url) && process.argv[2] === 'github') {
  try {
    process.stdout.write(JSON.stringify(await githubRequest(JSON.parse(fs.readFileSync(0, 'utf8')))));
  } catch {
    process.stdout.write('{"status":503}');
  }
}
