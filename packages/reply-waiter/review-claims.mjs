import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJsonFile, writeJsonFile } from './wake-engine/index.mjs';
import { execFileSync } from 'node:child_process';
import { gitlabFetch } from './gitlab-fetch.mjs';

export const defaultClaimHours = 4;

const githubPull = /^https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/;
const gitlabRequest = /^(https?:\/\/[^\s/]+)\/(.+?)\/-\/merge_requests\/(\d+)/;

export function parseTarget(url) {
  const text = String(url ?? '').trim();
  const github = githubPull.exec(text);
  if (github) {
    return { service: 'github', repo: github[1], number: Number(github[2]) };
  }
  const gitlab = gitlabRequest.exec(text);
  if (gitlab) {
    return { service: 'gitlab', host: gitlab[1], project: gitlab[2], iid: Number(gitlab[3]) };
  }
  return null;
}

const githubBot = user => user?.type === 'Bot' || /\[bot\]$/.test(user?.login ?? '');

export const githubEyes = reactions =>
  (reactions ?? [])
    .filter(reaction => reaction.content === 'eyes')
    .map(reaction => ({ id: reaction.id, login: reaction.user?.login ?? '', at: reaction.created_at, bot: githubBot(reaction.user) }));

export const gitlabEyes = awards =>
  (awards ?? [])
    .filter(award => award.name === 'eyes')
    .map(award => ({ id: award.id, login: award.user?.username ?? '', at: award.created_at, bot: award.user?.bot === true }));

export function othersClaims(eyes, { me, author = null, now, hours = defaultClaimHours }) {
  const since = Date.parse(now) - hours * 60 * 60 * 1000;
  const freshest = new Map();
  for (const eye of eyes) {
    if (!eye.login || eye.bot || eye.login === me || eye.login === author || !(Date.parse(eye.at) >= since)) {
      continue;
    }
    if (!freshest.has(eye.login) || eye.at > freshest.get(eye.login)) {
      freshest.set(eye.login, eye.at);
    }
  }
  return [...freshest].map(([login, at]) => ({ login, at })).sort((a, b) => a.at.localeCompare(b.at));
}

export function sinceText(at, now) {
  const minutes = Math.max(0, Math.round((Date.parse(now) - Date.parse(at)) / 60000));
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} ago`;
  }
  const hours = Math.round(minutes / 60);
  return `about ${hours} ${hours === 1 ? 'hour' : 'hours'} ago`;
}

export const claimLine = (claims, now) =>
  claims.map(({ login, at }) => `${login} started reviewing ${sinceText(at, now)}`).join(', ');

const send = async (fetchImpl, url, { method = 'GET', headers, body }) => {
  const response = await fetchImpl(url, {
    method,
    headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw new Error(`${url.startsWith('https://api.github.com') ? 'GitHub' : 'GitLab'} answered ${response.status}`);
  }
  return response.status === 204 ? null : response.json();
};

const githubClient = (target, token, fetchImpl) => {
  const headers = { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' };
  const base = `https://api.github.com/repos/${target.repo}/issues/${target.number}/reactions`;
  return {
    me: async () => (await send(fetchImpl, 'https://api.github.com/user', { headers })).login,
    eyes: async () => {
      const all = [];
      for (let page = 1; ; page += 1) {
        const batch = await send(fetchImpl, `${base}?content=eyes&per_page=100&page=${page}`, { headers });
        all.push(...batch);
        if (batch.length < 100) {
          return githubEyes(all);
        }
      }
    },
    add: () => send(fetchImpl, base, { method: 'POST', headers, body: { content: 'eyes' } }),
    remove: id => send(fetchImpl, `${base}/${id}`, { method: 'DELETE', headers }),
  };
};

const gitlabClient = (target, token, fetchImpl) => {
  const call = (url, init) => gitlabFetch(url, token, fetchImpl, init);
  const headers = {};
  const base = `${target.host}/api/v4/projects/${encodeURIComponent(target.project)}/merge_requests/${target.iid}/award_emoji`;
  return {
    me: async () => (await send(call, `${target.host}/api/v4/user`, { headers })).username,
    eyes: async () => {
      const all = [];
      for (let page = 1; ; page += 1) {
        const batch = await send(call, `${base}?per_page=100&page=${page}`, { headers });
        all.push(...batch);
        if (batch.length < 100) {
          return gitlabEyes(all);
        }
      }
    },
    add: () => send(call, base, { method: 'POST', headers, body: { name: 'eyes' } }),
    remove: id => send(call, `${base}/${id}`, { method: 'DELETE', headers }),
  };
};

const clientFor = (target, token, fetchImpl) =>
  (target.service === 'github' ? githubClient : gitlabClient)(target, token, fetchImpl);

export async function readClaims(target, { token, fetchImpl = fetch, now = new Date().toISOString(), hours = defaultClaimHours, author = null }) {
  const client = clientFor(target, token, fetchImpl);
  const me = await client.me();
  return { me, claims: othersClaims(await client.eyes(), { me, author, now, hours }) };
}

export async function claimReview(target, { token, fetchImpl = fetch }) {
  const client = clientFor(target, token, fetchImpl);
  const me = await client.me();
  if ((await client.eyes()).some(eye => eye.login === me)) {
    return 'already claimed by you';
  }
  await client.add();
  return 'claimed';
}

function releaseFile(target, me) {
  const key = target.service === 'github' ? `github/${target.repo}/${target.number}` : `${target.host}/${target.project}/${target.iid}`;
  const id = createHash('sha256').update(key + '/' + me).digest('hex');
  return path.join(process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter'), 'released-' + id + '.json');
}

export function releasedAt(target, me, sha, now) {
  const entry = readJsonFile(releaseFile(target, me));
  if (entry?.sha === sha && Date.parse(now) - Date.parse(entry.at) < 21600000) return entry.at;
}

export async function releaseReview(target, { token, fetchImpl = fetch, rememberAt }) {
  const client = clientFor(target, token, fetchImpl);
  const me = await client.me();
  const mine = (await client.eyes()).filter(eye => eye.login === me);
  let sha;
  if (mine.length && rememberAt) {
    const detail = target.service === 'github'
      ? await send(fetchImpl, `https://api.github.com/repos/${target.repo}/pulls/${target.number}`, {headers:{authorization:`Bearer ${token}`}})
      : await send((url, init) => gitlabFetch(url, token, fetchImpl, init), `${target.host}/api/v4/projects/${encodeURIComponent(target.project)}/merge_requests/${target.iid}`, {headers:{}});
    sha = detail.head?.sha ?? detail.sha;
  }
  for (const eye of mine) {
    await client.remove(eye.id);
  }
  if (sha) writeJsonFile(releaseFile(target, me), {sha, at: rememberAt});
  return mine.length > 0 ? 'released' : 'nothing to release';
}

export function ghToken(user = null, run = execFileSync) {
  try {
    return run('gh', ['auth', 'token', ...(user ? ['--user', user] : [])], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export async function tokenFor(target, { env = process.env, ghUser = null, readKeychain, readGlab, readGh = ghToken } = {}) {
  const helpers = readKeychain && readGlab ? null : await import('./reply-waiter.mjs');
  const keychain = readKeychain ?? helpers.keychainSecret;
  const glab = readGlab ?? helpers.glabToken;
  if (target.service === 'github') {
    return (ghUser ? readGh(ghUser) : undefined) || env.GITHUB_TOKEN || env.GH_TOKEN || keychain('reply-waiter-github') || readGh();
  }
  return env.GITLAB_TOKEN || keychain('reply-waiter-gitlab') || glab(new URL(target.host).hostname);
}

export const reviewUsage = 'usage: reply-waiter review check|claim|release <pull request or merge request URL> [--hours <n>]';

export async function runReview(args, { tokenOf = tokenFor, fetchImpl = fetch, now = () => new Date().toISOString(), ghUser = null } = {}) {
  const [action, url, flag, value] = args;
  const target = parseTarget(url);
  const hours = flag === '--hours' ? Number(value) : defaultClaimHours;
  if (!['check', 'claim', 'release'].includes(action) || !target || !(hours > 0)) {
    throw new Error(reviewUsage);
  }
  const token = await tokenOf(target, { ghUser });
  if (!token) {
    throw new Error(`No ${target.service === 'github' ? 'GitHub' : 'GitLab'} token: sign in with ${target.service === 'github' ? '`gh auth login`' : '`glab auth login`'} or set ${target.service === 'github' ? 'GITHUB_TOKEN' : 'GITLAB_TOKEN'}`);
  }
  if (action === 'claim') {
    return claimReview(target, { token, fetchImpl });
  }
  if (action === 'release') {
    return releaseReview(target, { token, fetchImpl, rememberAt: now() });
  }
  const at = now();
  const { claims } = await readClaims(target, { token, fetchImpl, now: at, hours });
  return claims.length > 0 ? claims.map(claim => claimLine([claim], at)).join('\n') : 'nobody else is reviewing';
}

export function activeClaim(eyes, me, now, hours = defaultClaimHours) {
  return othersClaims(eyes, { now, hours }).some(claim => claim.login === me);
}

export async function allPages(get, url) {
  const items = [];
  for (let page = 1; ; page++) {
    const rows = await get(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    items.push(...rows);
    if (rows.length < 100) return items;
  }
}

export function finishedChecks(ref, sha, names) {
  const result = names.length ? `red: ${[...new Set(names)].join(', ')}` : 'green';
  return `checks finished on ${ref} at ${sha.slice(0, 8)}: ${result}`;
}

export function cancellationNotices(jobs, host, repo) {
  const active = new Set(jobs.filter(job => ['success', 'running', 'in_progress', 'queued', 'pending', 'waiting', 'requested'].includes(job.result)).map(job => job.name));
  return jobs.filter(job => ['cancelled', 'canceled'].includes(job.result)).map(({name, id}) => {
    const duplicate = active.has(name);
    const message = duplicate ? `cancelled duplicate: ${name}` : `cancelled: ${name}`;
    if (!duplicate || !/^\d+$/.test(id)) return message;
    return host === 'github' ? `${message}, run ${id}, rerun with: gh run rerun ${id} -R ${repo}` : `${message}, job ${id}, retry with: glab ci retry ${id} -R ${repo}`;
  });
}
