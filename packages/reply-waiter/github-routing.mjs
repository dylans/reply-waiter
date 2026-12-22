import path from 'node:path';
import { toolEffects } from './github-quiet.mjs';
import { commandOf, stringsIn } from './hook-input.mjs';
import {
  claimItem, expireClaims as expireEngineClaims, handOff, isLive, mailbox, readJsonFile, shareShape,
  stateFiles, touchSession as touchEngineSession, unreadAfterMs, withFileLock, writeJsonFile,
} from './wake-engine/index.mjs';
import { acceptsPush } from './watcher-ownership.mjs';
import { agent } from './watcher-runtime.mjs';
import { claimLine } from './review-claims.mjs';

export { unreadAfterMs };

const fileKey = value => String(value).toLowerCase().replace(/[^a-z0-9]+/g, '-');

export const pullKey = (repo, number) => `${repo}#${number}`;

export const anyCase = key => key.toLowerCase();

const newest = (a, b) => ((a.at ?? a) > (b.at ?? b) ? a : b);

const byAnyCase = entries => {
  const found = {};
  for (const [key, value] of Object.entries(entries)) {
    const name = anyCase(key);
    found[name] = found[name] ? newest(found[name], value) : value;
  }
  return found;
};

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
    dir, sessionsFile, claimsFile,
    claims: () => byAnyCase(readJsonFile(claimsFile, {})),
    saveClaims: claims => writeJsonFile(claimsFile, claims),
    bound: () => byAnyCase(readJsonFile(boundFile, {})),
    saveBound: bound => writeJsonFile(boundFile, bound),
    sessions: () => readJsonFile(sessionsFile, {}),
    saveSessions: sessions => writeJsonFile(sessionsFile, sessions),
    takePending: session => box.take('pending', session),
    addPending: (session, share, at) => box.add('pending', session, share, at),
    takeBatch: session => box.take('batch', session),
    addBatch: (session, share, at) => box.add('batch', session, share, at),
    takeUnread: ({ except, now, sessions, waitMs }) =>
      box.takeUnread({ kinds: ['pending', 'batch'], except, now, waitMs, isLive: session => isLive(sessions, session, now),
        accepts: (_, target) => (sessions[target]?.agent ?? 'claude') === (sessions[except]?.agent ?? 'claude') }),
    takeDueBatch: (session, { now, waitMs }) => box.takeDue('batch', session, { now, waitMs }),
  };
}

export function touchSession(sessions, session, fields) {
  const touched = touchEngineSession(sessions, session, fields);
  return { ...touched, [session]: { ...touched[session], commented: touched[session].commented ?? [] } };
}

export const applyClaim = (claims, { key, session, branch, at, agent }) =>
  claimItem(claims, key, { session, branch, at, ...(agent && { agent }) });

const moveClaimsOnPush = (claims, { repo, branch, session, sessions, at }) =>
  handOff(claims, { session, at, matches: (key, claim) =>
    claim.branch === branch && key.startsWith(anyCase(`${repo}#`)) && acceptsPush(claim, agent, sessions, at) });

export const expireClaims = (claims, { closedKeys = [], sessions, now }) =>
  expireEngineClaims(claims, { closedKeys: closedKeys.map(anyCase), isLive: claim => isLive(sessions, claim.session, now, claim.at) });

function routeTarget({ key, repo, branch, review }, { claims, sessions, starter, now, scope, ownerOf, unowned }) {
  const claim = claims[anyCase(key)];
  if (claim && isLive(sessions, claim.session, now, claim.at)) {
    return claim.session;
  }
  const pushed = ownerOf?.(repo, branch);
  if (pushed) return pushed;
  const fallback = () => unowned ? unowned(repo, review) : starter;
  if (!scope || review) return fallback();
  const live = Object.entries(sessions).filter(([session]) => isLive(sessions, session, now));
  const onBranch = live.find(([, entry]) => branch && entry.branch === branch && entry.repo?.toLowerCase() === repo.toLowerCase());
  if (onBranch) {
    return onBranch[0];
  }
  const commented = live.find(([, entry]) => (entry.commented ?? []).some(name => anyCase(name) === anyCase(key)));
  return commented ? commented[0] : fallback();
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
  const target = (entry, review = entry.kind === 'review') =>
    routeTarget({ key: keyOf(entry), repo: entry.repo, branch: entry.pull.head?.ref ?? null, review }, context);
  for (const field of ['feedback', 'attention', 'closed', 'updates']) {
    for (const entry of result[field] ?? []) {
      shareFor(target(entry))[field].push(entry);
    }
  }
  for (const entry of result.toReview ?? []) {
    shareFor(target(entry, true)).toReview.push(entry);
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
      if (!(anyCase(key) in bound)) {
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
  store.saveBound({ ...store.bound(), [anyCase(key)]: until });
  return `bound ${key} until ${until}`;
}

export function unbindPull(store, key) {
  store.saveBound(Object.fromEntries(Object.entries(store.bound()).filter(([bound]) => bound !== anyCase(key))));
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

const claimedLine = /^claimed ([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+)#(\d+)$/m;

const publishScript = new RegExp(
  '(?:^|[;&|(])\\s*(?:\\w+=\\S*\\s+)*(?:' + [
    '(?:npm|pnpm|yarn|bun)\\s+(?:run\\s+)?["\']?[\\w:.-]*publish',
    '(?:npx\\s+)?(?:node|bun|deno\\s+run|tsx|bash|zsh|sh|python3?|uv\\s+run|ruby|make)\\s+(?:-\\S+\\s+)*["\']?[^\\s"\';&|]*publish',
    '["\']?[\\w~.$/{}-]*publish',
  ].join('|') + ')[\\w:.-]*["\']?(?=[\\s;&|)]|$)', 'm');

export function toolActions(input) {
  const command = commandOf(input);
  const output = stringsIn(input.tool_response).join('\n');
  const claimed = claimedLine.exec(output);
  if (/github-watcher\.mjs\s+claim\b/.test(command)) {
    return claimed ? [{ kind: 'claim', repo: claimed[1], number: Number(claimed[2]) }] : [];
  }
  if (/\bgh\s+pr\s+create\b/.test(command) || publishScript.test(command)) {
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

export function followPull(store, target, { session, agent, at }) {
  return withFileLock(store.claimsFile, () => {
    const claims = store.claims();
    const key = anyCase(target);
    const result = applyClaim(claims, { key, session, branch: null, at, agent });
    store.saveClaims(result.claims);
    if (result.displaced) {
      store.addPending(result.displaced, { ...emptyShare(), notices: [movedNotice(target, session)] });
    }
    return claims[key]?.session;
  });
}

export function recordToolUse(input, { store, now, branchOf, repoOf, actor, git }) {
  const session = input.session_id ?? 'session';
  const cwd = input.cwd ?? process.cwd();
  const at = now();
  const branch = branchOf(cwd);
  const repo = repoOf(cwd);
  const effects = toolEffects(input, { repo, branch, at, actor, git });
  return withFileLock(store.claimsFile, () => withFileLock(store.sessionsFile, () =>
    recordActions(input, { store, session, at, repo, branch, effects }),
  ));
}

function recordActions(input, { store, session, at, repo, branch, effects }) {
  let sessions = touchSession(store.sessions(), session, { at, repo, branch, agent });
  const entry = sessions[session];
  if (entry.effects || effects.length) {
    entry.effects = [...(entry.effects ?? []), ...effects].filter(item => Date.parse(at) - item.at <= 300000).slice(-100);
  }
  let claims = store.claims();
  const recorded = [];
  for (const action of toolActions(input)) {
    if (action.kind === 'claim') {
      const key = pullKey(action.repo, action.number);
      const result = applyClaim(claims, { key: anyCase(key), session, branch: repo?.toLowerCase() === action.repo.toLowerCase() ? branch : null, at });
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
      const result = moveClaimsOnPush(claims, { repo, branch, session, sessions, at });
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
