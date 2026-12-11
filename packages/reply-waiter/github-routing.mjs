import path from 'node:path';
import {
  claimIdleMs,
  claimItem,
  expireClaims as expireEngineClaims,
  handOff,
  isLive as isLiveSession,
  mailbox,
  readJsonFile,
  shareShape,
  stateFiles,
  touchSession as touchEngineSession,
  unreadAfterMs,
  writeJsonFile,
} from './wake-engine/index.mjs';
import { claimLine } from './review-claims.mjs';

export { claimIdleMs, unreadAfterMs };

const fileKey = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-');

export const pullKey = (repo, number) => `${repo}#${number}`;

const shareFields = ['feedback', 'toReview', 'attention', 'closed', 'updates', 'notices'];

const shares = shareShape(shareFields);

export const emptyShare = shares.empty;

export const isEmptyShare = shares.isEmpty;

export const mergeShares = shares.merge;

export function routingStore(dir) {
  const claimsFile = path.join(dir, 'github-claims.json');
  const boundFile = path.join(dir, 'github-bound.json');
  const sessionsFile = path.join(dir, 'github-sessions.json');
  const box = mailbox({ files: stateFiles({ dir, pattern: 'github-{kind}-{id}.json', idName: fileKey }), fields: shareFields });
  return {
    dir,
    claims: () => readJsonFile(claimsFile, {}),
    saveClaims: claims => writeJsonFile(claimsFile, claims),
    bound: () => readJsonFile(boundFile, {}),
    saveBound: bound => writeJsonFile(boundFile, bound),
    sessions: () => readJsonFile(sessionsFile, {}),
    saveSessions: sessions => writeJsonFile(sessionsFile, sessions),
    takePending: session => box.take('pending', session),
    addPending: (session, share, at) => box.add('pending', session, share, at),
    takeBatch: session => box.take('batch', session),
    addBatch: (session, share, at) => box.add('batch', session, share, at),
    takeUnread: ({ except, now, sessions, waitMs }) =>
      box.takeUnread({ kinds: ['pending', 'batch'], except, now, waitMs, isLive: session => isLive(sessions, session, now) }),
    takeDueBatch: (session, { now, waitMs }) => box.takeDue('batch', session, { now, waitMs }),
  };
}

export function touchSession(sessions, session, { at, repo, branch }) {
  const touched = touchEngineSession(sessions, session, { at, repo, branch });
  return { ...touched, [session]: { ...touched[session], commented: touched[session].commented ?? [] } };
}

export const isLive = (sessions, session, now, since) => isLiveSession(sessions, session, now, since);

export const applyClaim = (claims, { key, session, branch, at }) => claimItem(claims, key, { session, branch, at });

export const moveClaimsOnPush = (claims, { repo, branch, session, at }) =>
  handOff(claims, { session, at, matches: (key, claim) => Boolean(claim.branch) && claim.branch === branch && key.startsWith(`${repo}#`) });

export const expireClaims = (claims, { closedKeys = [], sessions, now }) =>
  expireEngineClaims(claims, { closedKeys, isLive: claim => isLive(sessions, claim.session, now, claim.at) });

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

export function holdClaimed(result, now) {
  const claimed = [];
  const toReview = (result.toReview ?? []).filter(entry => {
    if (!entry.claimedBy?.length) {
      return true;
    }
    claimed.push({ kind: 'review', key: pullKey(entry.repo, entry.pull.number), summary: claimLine(entry.claimedBy, now) });
    return false;
  });
  return { kept: { ...result, toReview }, claimed };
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

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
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
