import fs from 'node:fs';
import path from 'node:path';

export const claimIdleMs = 24 * 60 * 60 * 1000;
export const unreadAfterMs = 30 * 60 * 1000;

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const readJson = (file, fallback) => (fs.existsSync(file) ? parsed(fs.readFileSync(file, 'utf8')) : null) ?? fallback;

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const draft = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(draft, JSON.stringify(value, null, 2));
  fs.renameSync(draft, file);
};

const fileKey = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-');

export const pullKey = (repo, number) => `${repo}#${number}`;

export const emptyShare = () => ({ feedback: [], toReview: [], attention: [], closed: [], updates: [], notices: [] });

const shareFields = ['feedback', 'toReview', 'attention', 'closed', 'updates', 'notices'];

export const isEmptyShare = share => shareFields.every(field => (share[field] ?? []).length === 0);

const partition = (share, keep) => {
  const kept = emptyShare();
  const taken = emptyShare();
  for (const field of shareFields) {
    for (const entry of share[field] ?? []) {
      (keep(entry) ? kept : taken)[field].push(entry);
    }
  }
  return { kept, taken };
};

const stamped = (share, at) =>
  Object.fromEntries(shareFields.map(field => [field, (share[field] ?? []).map(entry => ({ ...entry, queuedAt: entry.queuedAt ?? at }))]));

export const mergeShares = (...shares) =>
  shares.reduce(
    (all, share) => ({
      feedback: [...all.feedback, ...(share?.feedback ?? [])],
      toReview: [...all.toReview, ...(share?.toReview ?? [])],
      attention: [...all.attention, ...(share?.attention ?? [])],
      closed: [...all.closed, ...(share?.closed ?? [])],
      updates: [...all.updates, ...(share?.updates ?? [])],
      notices: [...all.notices, ...(share?.notices ?? [])],
    }),
    emptyShare(),
  );

export function routingStore(dir) {
  const claimsFile = path.join(dir, 'github-claims.json');
  const boundFile = path.join(dir, 'github-bound.json');
  const sessionsFile = path.join(dir, 'github-sessions.json');
  const shareFile = (kind, session) => path.join(dir, `github-${kind}-${fileKey(session)}.json`);
  const take = kind => session => {
    const file = shareFile(kind, session);
    const share = readJson(file, null);
    fs.rmSync(file, { force: true });
    return share && !isEmptyShare(share) ? mergeShares(share) : null;
  };
  const add = kind => (session, share, at = new Date().toISOString()) => {
    if (isEmptyShare(share)) {
      return;
    }
    const file = shareFile(kind, session);
    writeJson(file, { ...mergeShares(readJson(file, emptyShare()), stamped(share, at)), session });
  };
  const takeFrom = (file, keep) => {
    const stored = readJson(file, null);
    if (!stored) {
      return emptyShare();
    }
    const { kept, taken } = partition(stored, entry => keep(stored.session, entry));
    if (isEmptyShare(kept)) {
      fs.rmSync(file, { force: true });
    } else if (!isEmptyShare(taken)) {
      writeJson(file, { ...kept, session: stored.session });
    }
    return taken;
  };
  const storedFiles = kind =>
    fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter(name => name.startsWith(`github-${kind}-`) && name.endsWith('.json'))
          .map(name => path.join(dir, name))
      : [];
  const unread = ({ except, now, sessions, waitMs }) => (session, entry) =>
    session === except || (isLive(sessions, session, now) && Date.parse(now) - Date.parse(entry.queuedAt ?? 0) <= waitMs);
  return {
    dir,
    claims: () => readJson(claimsFile, {}),
    saveClaims: claims => writeJson(claimsFile, claims),
    bound: () => readJson(boundFile, {}),
    saveBound: bound => writeJson(boundFile, bound),
    sessions: () => readJson(sessionsFile, {}),
    saveSessions: sessions => writeJson(sessionsFile, sessions),
    takePending: take('pending'),
    addPending: add('pending'),
    takeBatch: take('batch'),
    addBatch: add('batch'),
    takeUnread: context =>
      mergeShares(...['pending', 'batch'].flatMap(kind => storedFiles(kind).map(file => takeFrom(file, unread(context))))),
    takeDueBatch: (session, { now, waitMs }) =>
      takeFrom(shareFile('batch', session), (_, entry) => Date.parse(now) - Date.parse(entry.queuedAt ?? 0) <= waitMs),
  };
}

export function touchSession(sessions, session, { at, repo, branch }) {
  const before = sessions[session] ?? { commented: [] };
  return {
    ...sessions,
    [session]: {
      ...before,
      seenAt: at,
      repo: repo ?? before.repo ?? null,
      branch: branch ?? before.branch ?? null,
      commented: before.commented ?? [],
    },
  };
}

export const isLive = (sessions, session, now, since) =>
  Date.parse(now) - Date.parse(sessions[session]?.seenAt ?? since ?? 0) <= claimIdleMs;

export function applyClaim(claims, { key, session, branch, at }) {
  const previous = claims[key]?.session ?? null;
  return {
    claims: { ...claims, [key]: { session, branch: branch ?? claims[key]?.branch ?? null, at } },
    displaced: previous && previous !== session ? previous : null,
  };
}

export function moveClaimsOnPush(claims, { repo, branch, session, at }) {
  const moved = [];
  const next = { ...claims };
  for (const [key, claim] of Object.entries(claims)) {
    if (claim.session !== session && claim.branch && claim.branch === branch && key.startsWith(`${repo}#`)) {
      next[key] = { ...claim, session, at };
      moved.push({ key, from: claim.session });
    }
  }
  return { claims: next, moved };
}

export function expireClaims(claims, { closedKeys = [], sessions, now }) {
  const closed = new Set(closedKeys);
  return Object.fromEntries(
    Object.entries(claims).filter(([key, claim]) => !closed.has(key) && isLive(sessions, claim.session, now, claim.at)),
  );
}

export function routeTarget({ key, repo, branch }, { claims, sessions, starter, now, scope }) {
  const claim = claims[key];
  if (claim && isLive(sessions, claim.session, now, claim.at)) {
    return claim.session;
  }
  if (!scope) {
    return starter;
  }
  const live = Object.entries(sessions).filter(([session]) => isLive(sessions, session, now));
  const onBranch = live.find(([, entry]) => branch && entry.branch === branch && entry.repo?.toLowerCase() === repo.toLowerCase());
  if (onBranch) {
    return onBranch[0];
  }
  const commented = live.find(([, entry]) => (entry.commented ?? []).includes(key));
  return commented ? commented[0] : starter;
}

const keyOf = ({ repo, pull }) => pullKey(repo, pull.number);

export function routeResult(result, context) {
  const shares = new Map();
  const shareFor = session => {
    if (!shares.has(session)) {
      shares.set(session, emptyShare());
    }
    return shares.get(session);
  };
  const target = entry =>
    routeTarget({ key: keyOf(entry), repo: entry.repo, branch: entry.pull.head?.ref ?? null }, context);
  for (const field of ['feedback', 'attention', 'closed', 'updates']) {
    for (const entry of result[field] ?? []) {
      shareFor(target(entry))[field].push(entry);
    }
  }
  for (const entry of result.toReview ?? []) {
    shareFor(context.starter).toReview.push(entry);
  }
  return shares;
}

export const activeBound = (bound, now) =>
  Object.fromEntries(Object.entries(bound).filter(([, until]) => Date.parse(until) > Date.parse(now)));

export function holdBound(result, bound) {
  const kept = { ...result };
  const held = new Map();
  for (const field of ['feedback', 'toReview', 'attention', 'closed', 'updates']) {
    kept[field] = (result[field] ?? []).filter(entry => {
      const key = pullKey(entry.repo, entry.pull.number);
      if (!(key in bound)) {
        return true;
      }
      held.set(key, (held.get(key) ?? 0) + 1);
      return false;
    });
  }
  return { kept, held };
}

export function bindPull(store, key, until) {
  store.saveBound({ ...store.bound(), [key]: until });
  return `bound ${key} until ${until}`;
}

export function unbindPull(store, key) {
  store.saveBound(Object.fromEntries(Object.entries(store.bound()).filter(([bound]) => bound !== key)));
  return `unbound ${key}`;
}

export function splitBatched(share, scope) {
  if (!scope) {
    return { now: share, batched: emptyShare() };
  }
  const waits = entry => entry.kind === 'thread' || entry.kind === 'edited';
  const updates = share.updates ?? [];
  return {
    now: { ...share, closed: [], updates: updates.filter(entry => !waits(entry)) },
    batched: { ...emptyShare(), closed: share.closed, updates: updates.filter(waits) },
  };
}

const pullUrl = /https:\/\/github\.com\/([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)/g;

export function pullsIn(text) {
  const seen = new Map();
  for (const [, repo, number] of String(text ?? '').matchAll(pullUrl)) {
    seen.set(pullKey(repo, Number(number)), { repo, number: Number(number) });
  }
  return [...seen.values()];
}

const visitStrings = (value, visit) => {
  if (typeof value === 'string') {
    visit(value);
  } else if (Array.isArray(value)) {
    value.forEach(item => visitStrings(item, visit));
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach(item => visitStrings(item, visit));
  }
};

const outputOf = input => {
  const parts = [];
  visitStrings(input.tool_response, text => parts.push(text));
  return parts.join('\n');
};

const argsOf = input =>
  typeof input.tool_input === 'string' ? (parsed(input.tool_input) ?? {}) : (input.tool_input ?? {});

export const commandOf = input => {
  const command = argsOf(input).command ?? argsOf(input).cmd;
  return Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : '';
};

const claimedLine = /^claimed ([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#(\d+)$/m;

export function toolActions(input) {
  const command = commandOf(input);
  const output = outputOf(input);
  const claimed = claimedLine.exec(output);
  if (/github-watcher\.mjs\s+claim\b/.test(command)) {
    return claimed ? [{ kind: 'claim', repo: claimed[1], number: Number(claimed[2]) }] : [];
  }
  if (/\bgh\s+pr\s+create\b|\bpublish\b/.test(command)) {
    return pullsIn(output).map(pull => ({ kind: 'claim', ...pull }));
  }
  if (/\bgh\s+(pr\s+(comment|review)|api)\b/.test(command)) {
    return pullsIn(output).map(pull => ({ kind: 'comment', ...pull }));
  }
  if (/\bgit\s+push\b/.test(command)) {
    return [{ kind: 'push' }];
  }
  return [];
}

export const movedNotice = (key, to) => ({ key, text: `${key} moved to another session${to ? ` (${to})` : ''}; this session no longer hears about it.` });

export function recordToolUse(input, { store, now, branchOf, repoOf }) {
  const session = input.session_id ?? 'session';
  const cwd = input.cwd ?? process.cwd();
  const at = now();
  const branch = branchOf(cwd);
  const repo = repoOf(cwd);
  let sessions = touchSession(store.sessions(), session, { at, repo, branch });
  let claims = store.claims();
  const recorded = [];
  for (const action of toolActions(input)) {
    if (action.kind === 'claim') {
      const key = pullKey(action.repo, action.number);
      const result = applyClaim(claims, { key, session, branch: repo?.toLowerCase() === action.repo.toLowerCase() ? branch : null, at });
      claims = result.claims;
      recorded.push(key);
      if (result.displaced) {
        store.addPending(result.displaced, { ...emptyShare(), notices: [movedNotice(key, session)] });
      }
    } else if (action.kind === 'comment') {
      const key = pullKey(action.repo, action.number);
      const entry = sessions[session];
      sessions = { ...sessions, [session]: { ...entry, commented: [...new Set([...(entry.commented ?? []), key])] } };
    } else if (action.kind === 'push' && repo && branch) {
      const result = moveClaimsOnPush(claims, { repo, branch, session, at });
      claims = result.claims;
      for (const { key, from } of result.moved) {
        recorded.push(key);
        store.addPending(from, { ...emptyShare(), notices: [movedNotice(key, session)] });
      }
    }
  }
  store.saveSessions(sessions);
  store.saveClaims(claims);
  return recorded;
}
