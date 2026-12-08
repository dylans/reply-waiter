export function claimItem(claims, key, { session, at, ...details }) {
  const before = claims[key];
  const previous = before?.session ?? null;
  const carried = Object.fromEntries(Object.entries(details).map(([name, value]) => [name, value ?? before?.[name] ?? null]));
  return {
    claims: { ...claims, [key]: { session, ...carried, at } },
    displaced: previous && previous !== session ? previous : null,
  };
}

export function handOff(claims, { session, at, matches }) {
  const moved = [];
  const next = { ...claims };
  for (const [key, claim] of Object.entries(claims)) {
    if (claim.session !== session && matches(key, claim)) {
      next[key] = { ...claim, session, at };
      moved.push({ key, from: claim.session });
    }
  }
  return { claims: next, moved };
}

export function expireClaims(claims, { closedKeys = [], isLive }) {
  const closed = new Set(closedKeys);
  return Object.fromEntries(Object.entries(claims).filter(([key, claim]) => !closed.has(key) && isLive(claim)));
}

export const claimDecision = (files, id, kind = 'decider') => files.claimOnce(kind, id);
