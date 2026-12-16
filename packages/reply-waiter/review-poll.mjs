import { defaultClaimHours, othersClaims } from './review-claims.mjs';

export function pollReader(read) {
  const cache = new Map();
  return (url, { fresh = false } = {}) => {
    if (fresh) cache.delete(url);
    if (cache.has(url)) return cache.get(url);
    const result = read(url);
    cache.set(url, result);
    if (result instanceof Promise) {
      result.catch(() => {
        if (cache.get(url) === result) cache.delete(url);
      });
    }
    return result;
  };
}

export function activeClaim(eyes, me, now, hours = defaultClaimHours) {
  const active = othersClaims(eyes, { now, hours }).find(claim => claim.login === me);
  return { active: Boolean(active), started: active && Date.parse(active.at), present: eyes.some(eye => eye.login === me) };
}

export async function allPages(get, url) {
  const items = [];
  for (let page = 1; ; page++) {
    const rows = await get(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    items.push(...rows);
    if (rows.length < 100) return items;
  }
}

export function checkRunsFor(gh, repo, sha) {
  let runs;
  return () => runs ??= gh(`repos/${repo}/commits/${sha}/check-runs?filter=latest&per_page=100`).flatMap(page => page.check_runs ?? [page]);
}

export function followingClaim(claim, sha, now, approvedSince) {
  if (claim?.sha !== sha) return false;
  if (claim.active) return !approvedSince(claim.started ?? claim.checked);
  return Boolean(claim.inferred && Date.parse(now) - claim.inferred < 21600000 && !approvedSince(claim.started ?? claim.inferred));
}

export function reviewCandidate(author, me, draft, ignored) {
  return Boolean(author && author !== me && !draft && !ignored);
}

export async function cachedClaim(previous, sha, now, read, releasedAt, { cacheMiss = true } = {}) {
  if (previous?.sha === sha && (previous.active || cacheMiss) && previous.releasedAt === releasedAt && Date.parse(now) - previous.checked < 600000) return previous;
  const { active, present, started } = await read();
  const prior = previous?.sha === sha ? previous : null;
  const checked = Date.parse(now);
  const inferred = present || releasedAt ? undefined : prior?.active ? prior.checked : prior?.inferred;
  return { sha, releasedAt, checked, active, inferred, started: inferred ? prior.started : started };
}

export async function trackedRequests(requests, known, tracked, get, base, onError, project) {
  const listed = new Set(requests.map(request => String(request.iid)));
  for (const [id, saved] of Object.entries(known)) {
    if (!tracked(saved) || listed.has(id)) continue;
    try {
      const request = await get(`${base}/merge_requests/${id}`);
      if (request.state === 'opened') requests.push(request);
      else delete known[id];
    } catch (error) {
      await onError(error, project, `tracked:${id}`);
    }
  }
}
