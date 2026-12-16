export function reviewCandidate(author, me, draft, ignored) {
  return Boolean(author && author !== me && !draft && !ignored);
}

export async function cachedClaim(previous, sha, now, read, releasedAt) {
  if (previous?.sha === sha && previous.releasedAt === releasedAt && Date.parse(now) - previous.checked < 600000) return previous;
  return { sha, releasedAt, checked: Date.parse(now), active: await read() };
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
