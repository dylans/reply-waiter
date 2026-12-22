import { execFileSync } from 'node:child_process';
import { providerFetch, proxyCredential, proxyEnabled } from './proxy-client.mjs';
import { readJsonFile } from './wake-engine/index.mjs';
import { configPath } from './watcher-runtime.mjs';

const gitlabCom = 'https://gitlab.com';
const maxRedirects = 5;
const signedInOrigins = new Set();

const parseOrigin = value => {
  if (typeof value !== 'string' || !value) return null;
  const url = URL.parse(/^[a-z][a-z\d+.-]*:\/\//i.test(value) ? value : `https://${value}`);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url : null;
};

function configuredOrigins(env) {
  const projects = readJsonFile(configPath('gitlab'), null)?.projects;
  const targets = readJsonFile(configPath('deploy'), null)?.targets;
  const hosts = [
    env.GITLAB_HOST,
    ...(Array.isArray(projects) ? projects : []).map(project => project?.host),
    ...(Array.isArray(targets) ? targets : []).filter(target => target?.provider === 'gitlab').map(target => target.host),
  ];
  return new Set(hosts.map(parseOrigin).filter(Boolean).flatMap(url => [url.origin, `https://${url.host}`]));
}

export function glabToken(host = 'gitlab.com', run = execFileSync) {
  if (proxyEnabled()) return;
  const { GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN, ...env } = process.env;
  try {
    return run('glab', ['config', 'get', 'token', '--host', host], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function gitlabCredential(host, { env = process.env, readKeychain, readGlab = glabToken }) {
  const url = parseOrigin(host);
  if (!url) return undefined;
  const hosted = url.origin === gitlabCom;
  const configured = hosted || configuredOrigins(env).has(url.origin);
  if (proxyEnabled(env)) return configured ? proxyCredential('gitlab', env) : undefined;
  const shared = () => env.GITLAB_TOKEN || readKeychain('reply-waiter-gitlab');
  if (hosted) return shared() || readGlab(url.host) || undefined;
  if (!configured && url.protocol !== 'https:') return undefined;
  const own = (configured && readKeychain(`reply-waiter-gitlab:${url.origin}`)) || readGlab(url.host);
  return own || (configured ? shared() : undefined) || undefined;
}

export function trustsGitlab(address, { env = process.env, readGlab = glabToken } = {}) {
  const url = parseOrigin(address);
  if (!url) return false;
  if (url.origin === gitlabCom || configuredOrigins(env).has(url.origin) || signedInOrigins.has(url.origin)) return true;
  if (url.protocol !== 'https:' || !readGlab(url.host)) return false;
  signedInOrigins.add(url.origin);
  return true;
}

const redirectTarget = (response, url) => {
  const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : null;
  const next = location ? URL.parse(location, url) : null;
  return next?.origin === new URL(url).origin && !next.username && !next.password ? next.href : null;
};

export async function gitlabFetch(url, token, fetchImpl = fetch, init = {}) {
  if (!trustsGitlab(url)) {
    throw new Error('This GitLab host is not one you set up or signed in to, so treat it as 403');
  }
  if (token?.provider) return providerFetch(token, fetchImpl)(url, { ...init, signal: AbortSignal.timeout(30000) });
  const send = async auth => {
    const request = address =>
      fetchImpl(address, { redirect: 'manual', ...init, headers: { ...init.headers, ...auth }, signal: AbortSignal.timeout(30 * 1000) });
    let address = url;
    let response = await request(address);
    for (let hops = 0; hops < maxRedirects && (init.method ?? 'GET') === 'GET'; hops += 1) {
      const next = redirectTarget(response, address);
      if (!next) break;
      address = next;
      response = await request(address);
    }
    return response;
  };
  const bearer = await send({ authorization: `Bearer ${token}` });
  return bearer.status === 401 ? send({ 'private-token': token }) : bearer;
}
