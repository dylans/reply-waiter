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

export async function allPages(get, url) {
  const items = [];
  for (let page = 1; ; page++) {
    const rows = await get(`${url}${url.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    items.push(...rows);
    if (rows.length < 100) return items;
  }
}

export function followingClaim(claim, sha, now, approvedSince) {
  if (claim?.sha !== sha) return false;
  if (claim.active) return !approvedSince(claim.started ?? claim.checked);
  return Boolean(claim.inferred && Date.parse(now) - claim.inferred < 21600000 && !approvedSince(claim.started ?? claim.inferred));
}

export async function claimGate({ sha, reactions }, previous, { me, now, claimHours = defaultClaimHours, releasedAt, cacheMiss = true }) {
  if (previous?.sha === sha && (previous.active || cacheMiss) && previous.releasedAt === releasedAt && Date.parse(now) - previous.checked < 600000) return previous;
  const eyes = await reactions();
  const claim = othersClaims(eyes, { now, hours: claimHours }).find(item => item.login === me);
  const present = eyes.some(eye => eye.login === me);
  const prior = previous?.sha === sha ? previous : null;
  const checked = Date.parse(now);
  const inferred = present || releasedAt ? undefined : prior?.active ? prior.checked : prior?.inferred;
  return { sha, releasedAt, checked, active: Boolean(claim), inferred, started: inferred ? prior.started : claim && Date.parse(claim.at) };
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
