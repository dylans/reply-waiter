#!/usr/bin/env node
import { setTimeout as pauseFor } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hintFolder } from './agents.mjs';
import { proxyEnabled } from './proxy-client.mjs';
import { rememberPush } from './watcher-ownership.mjs';
import { registerSession } from './usage-routing.mjs';
import { agent, codexPoll, watches as enabledFor, schedulePoll, stateDir, configPath } from './watcher-runtime.mjs';
import { eventAlert, wakeGate } from './wake-gate.mjs';
import { afterSnooze } from './snooze.mjs';
import { commandOf, shellTools } from './hook-input.mjs';
import { oneLine } from './outside-text.mjs';
import { errorReporter, reportUncaught } from './error-report.mjs';
import { recordPoll } from './watcher-health.mjs';
import { gitlabCredential, gitlabFetch, glabToken } from './gitlab-fetch.mjs';
import { deployRequests, gitTools } from './deploy-commands.mjs';
import {
  KubectlProblem, SetupProblem, StatusUnread, checkDeploy, commandOnlyProviders, gitlabBase, makeCarlos, makeCli, makeGhJson,
  makeKubectl, needsSha, providerNames, shortSha, signedInCli,
} from './deploy-providers.mjs';
import { digestLines, modeFor, runMute, readProfile, recordOff } from './presets.mjs';
import { keychainSecret } from './reply-waiter.mjs';
import {
  ageOf, claimLock, exitWhenCodeChanges, isMainModule, mailbox, readHookInput, readJsonFile, releaseLock, safeName,
  stateFiles, unreadAfterMs,
} from './wake-engine/index.mjs';

const giveUpAfterMs = 2 * 60 * 60 * 1000;
const longestHoldMs = 7 * 24 * 60 * 60 * 1000;
const unknownHoldMs = 24 * 60 * 60 * 1000;
const unreadLimit = 10;
const failuresBeforeNotice = 5;
const unknownDurationMs = 15 * 60 * 1000;
const strayLifetimeMs = 24 * 60 * 60 * 1000;
const defaultPollSeconds = 60;
const waiterEveryMs = 15 * 1000;
const defaultBranches = ['main', 'master'];

const expandHome = (file, home) => (file?.startsWith('~/') ? path.join(home, file.slice(2)) : file);

export function readConfig(file = configPath('deploy'), home = os.homedir()) {
  const config = readJsonFile(file, null) ?? {};
  const targets = (config.targets ?? [])
    .filter(target => target && providerNames[target.provider])
    .map(target => ({
      ...target,
      branches: target.branches ?? (target.branch ? [target.branch] : defaultBranches),
      ...(target.kubeconfig ? { kubeconfig: expandHome(target.kubeconfig, home) } : {}),
    }));
  return { targets, pollSeconds: config.pollSeconds ?? defaultPollSeconds };
}

const credentialItems = {
  vercel: { env: 'VERCEL_TOKEN', keychain: 'reply-waiter-vercel' },
  netlify: { env: 'NETLIFY_AUTH_TOKEN', keychain: 'reply-waiter-netlify' },
  render: { env: 'RENDER_API_KEY', keychain: 'reply-waiter-render' },
  'cloudflare-pages': { env: 'CLOUDFLARE_API_TOKEN', keychain: 'reply-waiter-cloudflare' },
  fly: { env: 'FLY_API_TOKEN', keychain: 'reply-waiter-fly', cli: true },
  'cloudflare-workers': { env: 'CLOUDFLARE_API_TOKEN', keychain: 'reply-waiter-cloudflare', cli: true },
};

function railwayCredential(env, readKeychain) {
  const account = env.RAILWAY_API_TOKEN || readKeychain('reply-waiter-railway');
  if (account) {
    return { authorization: `Bearer ${account}` };
  }
  return env.RAILWAY_TOKEN ? { 'project-access-token': env.RAILWAY_TOKEN } : undefined;
}

export function deployCredential(provider, target = {}, { env = process.env, readKeychain = keychainSecret, readGlab = glabToken } = {}) {
  if (provider === 'gitlab') {
    return gitlabCredential(target.host ?? 'https://gitlab.com', { env, readKeychain, readGlab });
  }
  if (proxyEnabled(env) && (['railway', 'carlos'].includes(provider) || credentialItems[provider])) return;
  if (provider === 'railway') {
    return railwayCredential(env, readKeychain);
  }
  const item = credentialItems[provider];
  if (!item) {
    return 'ambient';
  }
  return env[item.env] || readKeychain(item.keychain) || (item.cli ? signedInCli : undefined);
}

const rememberedCredentials = (credentialFor = deployCredential) => {
  const known = new Map();
  return (provider, target = {}) => {
    const key = `${provider} ${target.host ?? ''}`;
    if (!known.has(key)) {
      known.set(key, credentialFor(provider, target));
    }
    return known.get(key);
  };
};

const credentialHelp = {
  vercel: 'set VERCEL_TOKEN or save a Vercel access token in Keychain as reply-waiter-vercel',
  netlify: 'set NETLIFY_AUTH_TOKEN or save a Netlify personal access token in Keychain as reply-waiter-netlify',
  gitlab: 'sign in with `glab auth login`, set GITLAB_TOKEN, or save a personal access token with read_api in Keychain as reply-waiter-gitlab',
  render: 'set RENDER_API_KEY or save a Render API key in Keychain as reply-waiter-render',
  railway: 'set RAILWAY_API_TOKEN or RAILWAY_TOKEN, or save a Railway account or workspace token in Keychain as reply-waiter-railway',
  'cloudflare-pages': 'set CLOUDFLARE_API_TOKEN or save a Cloudflare API token with Pages Read in Keychain as reply-waiter-cloudflare',
  fly: 'run `fly auth login`, set FLY_API_TOKEN, or save a read-only Fly.io token in Keychain as reply-waiter-fly',
  'cloudflare-workers': 'run `wrangler login`, set CLOUDFLARE_API_TOKEN, or save a Cloudflare API token in Keychain as reply-waiter-cloudflare',
  carlos: 'run `carlos auth login` for that console, or `carlos update` if `carlos rollout status` is missing',
};

const ghHelp = 'run `gh auth login`';
const helpFor = service => credentialHelp[service] ?? ghHelp;
const nameOf = service => providerNames[service] ?? 'GitHub';

const missingCredentialNotice = provider =>
  proxyEnabled() ? `reply-waiter: ${providerNames[provider]} requires a credential outside the proxy allowlist. Deploy alerts are unavailable in proxy mode.` : [
    `reply-waiter: ${providerNames[provider]} deploys won't wake this session.`,
    `To change that, ${credentialHelp[provider]}, then start a new session.`,
    'Tell the person this once, then carry on.',
  ].join('\n');

const sameRepo = (target, repo) => Boolean(target.repo) && target.repo.toLowerCase() === String(repo).toLowerCase();

const gitlabHost = (target, host) => target.host ?? `https://${host}`;

const commandTargetKeys = { fly: 'app', render: 'service', railway: 'service', 'cloudflare-workers': 'worker', 'cloudflare-pages': 'project', carlos: 'app' };

const presentFields = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined));

function commandTarget(request, config) {
  const key = commandTargetKeys[request.type];
  const known = config.targets.find(target =>
    target.provider === request.type && [key, 'channel'].every(name => !target[name] || !request[name] || target[name] === request[name]));
  const { type, sha = null, ...fields } = request;
  return [{ target: { ...known, provider: type, ...presentFields(fields) }, sha, environment: known?.environment ?? request.channel ?? null }];
}

const targetsFor = (request, config) => {
  if (commandTargetKeys[request.type]) {
    return commandTarget(request, config);
  }
  const forRepo = config.targets.filter(target => sameRepo(target, request.repo) && !commandOnlyProviders.has(target.provider));
  if (request.type === 'push') {
    return forRepo
      .filter(target => target.branches.includes(request.branch))
      .map(target => ({ target: target.provider === 'gitlab' ? { ...target, host: gitlabHost(target, request.host) } : target, sha: request.sha }));
  }
  if (request.type === 'merge') {
    const merge = { via: request.via, repo: request.repo, pull: request.pull, ...(request.via === 'gitlab' ? { host: `https://${request.host}` } : {}) };
    return forRepo.map(target => ({ target: target.provider === 'gitlab' ? { ...target, host: gitlabHost(target, request.host) } : target, merge }));
  }
  if (request.type === 'pipeline') {
    return forRepo
      .filter(target => target.provider === 'gitlab' && target.branches.includes(request.branch))
      .map(target => ({ target: { ...target, host: gitlabHost(target, request.host), pipeline: request.pipeline } }));
  }
  if (request.type === 'flux') {
    const known = config.targets.find(
      target =>
        target.provider === 'flux' &&
        target.name === request.name &&
        (!request.namespace || !target.namespace || target.namespace === request.namespace) &&
        (!request.context || !target.context || target.context === request.context),
    );
    return [{ target: { ...known, provider: 'flux', kind: request.kind, name: request.name, ...(request.applied ? { applied: true } : {}), namespace: request.namespace ?? known?.namespace ?? null, context: request.context ?? known?.context ?? null, kubeconfig: request.kubeconfig ?? known?.kubeconfig ?? null }, environment: known?.environment ?? request.context ?? null }];
  }
  if (request.type === 'kargo') {
    const known = config.targets.find(
      target =>
        target.provider === 'kargo' &&
        (!request.project || !target.project || target.project === request.project) &&
        (!request.stage || !target.stage || target.stage === request.stage),
    );
    return [{ target: { ...known, provider: 'kargo', project: request.project ?? known?.project ?? null, stage: request.stage ?? known?.stage ?? null, promotion: request.promotion, context: request.context ?? known?.context ?? null, kubeconfig: request.kubeconfig ?? known?.kubeconfig ?? null }, environment: known?.environment ?? null }];
  }
  const known = config.targets.find(target => target.provider === request.type);
  return [{ target: { provider: request.type, deployment: request.deployment, team: request.team ?? known?.team ?? null }, environment: request.environment }];
};

const holdMs = ({ result, heldUntil }, now) => {
  if (result !== 'held') {
    return 0;
  }
  const until = Date.parse(heldUntil);
  return Number.isNaN(until) ? unknownHoldMs : Math.min(Math.max(until - now, 0), longestHoldMs);
};

const watchId = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 20);

const followsCommit = new Set(['push', 'merge']);

const hostOf = request => (request.via === 'github' ? 'github.com' : (request.host ?? null));

export function watchesFor(requests, { config, session, now, beganAt = now, credentialFor = rememberedCredentials(), ownerOf }) {
  const watches = [];
  const missing = new Set();
  for (const request of requests) {
    let owner;
    for (const { target, sha = null, merge = null, environment } of targetsFor(request, config)) {
      if (!credentialFor(target.provider, target)) {
        missing.add(target.provider);
        continue;
      }
      owner ??= request.type === 'push' && ownerOf ? ownerOf(request) : session;
      watches.push({
        id: request.type === 'push' ? watchId([request.host, request.branch, target, sha]) : watchId([session, target, sha, merge]),
        session: owner,
        provider: target.provider,
        environment: environment === undefined ? (target.environment ?? null) : environment,
        target,
        sha,
        merge,
        host: hostOf(request),
        baseline: null,
        startedAt: new Date(followsCommit.has(request.type) ? now : beganAt).toISOString(),
        giveUpAt: new Date(now + holdMs(target, now) + giveUpAfterMs).toISOString(),
      });
    }
  }
  return { watches, notices: [...missing].map(provider => ({ key: `credential-${provider}`, text: missingCredentialNotice(provider) })) };
}

const outputOf = response =>
  typeof response === 'string' ? response : [response?.stdout, response?.stderr, response?.output].filter(value => typeof value === 'string').join('\n');

const durationOf = input => (Number.isFinite(input.duration_ms) ? Math.max(input.duration_ms, 0) : unknownDurationMs);

export function watchesFromInput(input, { config, git = gitTools(), credentialFor, now = Date.now() }) {
  if (!shellTools.test(input.tool_name ?? '')) {
    return { watches: [], notices: [] };
  }
  const requests = deployRequests(commandOf(input), { cwd: input.cwd ?? process.cwd(), git, output: outputOf(input.tool_response) });
  const session = input.session_id ?? 'session';
  const ownerOf = request => rememberPush(stateDir(), 'deploy', request, { session, agent, at: new Date(now).toISOString() });
  return watchesFor(requests, { config, session, now, beganAt: now - durationOf(input), credentialFor, ownerOf });
}

export function deployStore(dir) {
  const files = stateFiles({ dir, pattern: 'deploy-{kind}-{id}.json' });
  return {
    dir,
    files,
    markers: stateFiles({ dir, pattern: 'deploy-{kind}-{id}' }),
    box: mailbox({ files, fields: ['deploys'] }),
    watches: () => files.filesOf('watch').map(file => readJsonFile(file, null)).filter(Boolean),
    saveWatch: watch => files.writeJson('watch', watch.id, watch),
    removeWatch: id => files.remove('watch', id),
    sharedLock: path.join(dir, 'deploy-watcher.lock'),
    sessionLock: session => path.join(dir, `deploy-session-${safeName(session)}.lock`),
  };
}

export const claimNotice = (store, session, key) => store.markers.claimOnce('notice', `${safeName(session)}-${safeName(key)}`, new Date().toISOString());

async function resolveGithubMerge(merge, { gh }) {
  const pull = gh(['pr', 'view', merge.pull, '--repo', merge.repo, '--json', 'state,mergeCommit,mergedAt,baseRefName']);
  if (pull?.state === 'MERGED' && pull.mergeCommit?.oid) {
    return { state: 'merged', sha: pull.mergeCommit.oid, branch: pull.baseRefName, mergedAt: pull.mergedAt };
  }
  return { state: pull?.state === 'CLOSED' ? 'closed' : 'open' };
}

export async function resolveGitlabMerge(merge, { fetchImpl, credentialFor }) {
  const target = { host: merge.host, repo: merge.repo };
  const url = /^\d+$/.test(merge.pull)
    ? `${gitlabBase(target)}/merge_requests/${merge.pull}`
    : `${gitlabBase(target)}/merge_requests?${new URLSearchParams({ source_branch: merge.pull, order_by: 'updated_at', per_page: '1' })}`;
  const response = await gitlabFetch(url, credentialFor('gitlab', target), fetchImpl);
  if (!response.ok) {
    throw new Error(`GitLab answered ${response.status}`);
  }
  const found = await response.json();
  const request = Array.isArray(found) ? found[0] : found;
  if (request?.state === 'merged') {
    return { state: 'merged', sha: request.merge_commit_sha ?? request.squash_commit_sha ?? request.sha, branch: request.target_branch, mergedAt: request.merged_at };
  }
  return { state: request?.state === 'closed' ? 'closed' : 'open' };
}

const resolveMerge = (merge, tools, cache) => {
  const key = JSON.stringify(merge);
  if (!cache.has(key)) {
    cache.set(key, merge.via === 'gitlab' ? resolveGitlabMerge(merge, tools) : resolveGithubMerge(merge, tools));
  }
  return cache.get(key);
};

const clusterName = target => target.context ?? 'the current kubectl context';

const kubectlNotice = (watch, problem) => {
  const what = watch.provider === 'kargo' ? 'Kargo promotions' : `Flux ${watch.target.kind ?? 'kustomization'} ${watch.target.name}`;
  const why = problem.reason === 'no-crd' ? `${watch.provider === 'kargo' ? 'Kargo' : 'Flux'} is not installed there` : problem.message;
  return `reply-waiter can't read ${what} on ${clusterName(watch.target)}: ${why}. This deploy won't wake the session; tell the person once, then carry on.`;
};

const setupNotice = (watch, problem, service) => {
  const fix = ['no-account', 'invalid-host', 'no-workflow'].includes(problem.reason) ? '' : ` To fix it, ${helpFor(service)}.`;
  const what = service === watch.provider ? `${providerNames[service]} deploys` : `${nameOf(service)} merges`;
  return `reply-waiter can't read ${what}: ${problem.message}.${fix} This deploy won't wake the session; tell the person once, then carry on.`;
};

const readFrom = watch => (watch.merge && !watch.sha ? watch.merge.via : watch.provider);

const targetName = ({ target }) => target.project ?? target.repo ?? target.site ?? target.app ?? target.service ?? target.worker ?? target.name ?? 'deploy';

const repeatedNotice = (watch, error) => {
  const service = readFrom(watch);
  return {
    ...eventBase(watch),
    outcome: 'notice',
    key: `${service}-failing-${targetName(watch)}`,
    detail: [
      `reply-waiter could not read ${nameOf(service)} for ${targetName(watch)} ${failuresBeforeNotice} times in a row: ${oneLine(error.message).slice(0, 200)}.`,
      ...(/ 404$|HTTP 404/.test(error.message) ? ['Check that target in deploy.json.'] : []),
      'It keeps trying until the time limit. Tell the person once, then carry on.',
    ].join(' '),
  };
};

const hoursWatched = watch => Math.round((Date.parse(watch.giveUpAt) - Date.parse(watch.startedAt)) / (60 * 60 * 1000));

const outOfTime = watch => {
  const last = watch.target.result === 'proposed' && [undefined, 'not_current'].includes(watch.progress) ? 'waiting to be promoted' : 'rolling out';
  return { ...eventBase(watch), outcome: 'unresolved', detail: `was still ${last} after ${hoursWatched(watch)} hours, so reply-waiter stopped watching it` };
};

const lostAccess = error => / 40[13]$/.test(error?.message ?? '');

const endsWatch = error => error instanceof KubectlProblem && error.reason !== 'unreachable';

const landed = (watch, { sha, mergedAt }, now) => ({
  ...watch,
  sha,
  startedAt: Number.isNaN(Date.parse(mergedAt)) ? watch.startedAt : new Date(mergedAt).toISOString(),
  giveUpAt: new Date(Date.parse(now) + giveUpAfterMs).toISOString(),
});

function stillPending(watch, { baseline, compared, progress }) {
  const next = {
    ...watch,
    ...(watch.failures ? { failures: 0 } : {}),
    ...(baseline ? { baseline } : {}),
    ...(compared ? { compared } : {}),
    ...(progress && (progress !== watch.progress || watch.unread) ? { progress, unread: 0 } : {}),
  };
  return JSON.stringify(next) === JSON.stringify(watch) ? null : next;
}

export async function pollWatches({ store, tools, now }) {
  const events = [];
  const finished = [];
  const cache = new Map();
  for (const watch of store.watches()) {
    const expired = Date.parse(watch.giveUpAt) <= Date.parse(now);
    if (expired && watch.provider !== 'carlos') {
      finished.push(watch.id);
      events.push({ ...eventBase(watch), outcome: 'gave-up', detail: 'no result after 2 hours' });
      continue;
    }
    let current = watch;
    try {
      if (watch.merge && !watch.sha) {
        const merged = await resolveMerge(watch.merge, tools, cache);
        if (merged.state === 'open') {
          continue;
        }
        if (merged.state === 'closed' || !(watch.target.branches ?? defaultBranches).includes(merged.branch)) {
          finished.push(watch.id);
          continue;
        }
        current = landed(watch, merged, now);
        store.saveWatch(current);
      }
      if (needsSha(current) && !current.sha) {
        finished.push(watch.id);
        continue;
      }
      const status = await checkDeploy(current, { ...tools, now });
      tools.onPoll?.(current);
      if (status.state === 'pending' && expired) {
        finished.push(watch.id);
        events.push(outOfTime(current));
      } else if (status.state === 'pending') {
        const next = stillPending(current, status);
        if (next) {
          store.saveWatch(next);
        }
      } else {
        finished.push(watch.id);
        events.push({ ...eventBase(current), outcome: status.state, detail: status.detail ?? null, url: status.url ?? null, environment: current.environment ?? status.environment ?? null, ref: refOf(current, status) });
      }
    } catch (error) {
      tools.onPoll?.(current, error);
      if (endsWatch(error)) {
        finished.push(watch.id);
        events.push({ ...eventBase(current), outcome: 'notice', key: `${current.provider}-${current.target.context ?? 'current'}-${error.reason}`, detail: kubectlNotice(current, error) });
      } else if (error instanceof SetupProblem) {
        finished.push(watch.id);
        events.push({ ...eventBase(current), outcome: 'notice', key: `${readFrom(current)}-${error.reason}`, detail: setupNotice(current, error, readFrom(current)) });
      } else if (error instanceof StatusUnread && (expired || (current.unread ?? 0) + 1 >= unreadLimit)) {
        finished.push(watch.id);
        events.push({ ...eventBase(current), outcome: 'unresolved', detail: `could not be checked, so reply-waiter stopped watching it: ${error.message}` });
      } else if (error instanceof StatusUnread) {
        store.saveWatch({ ...current, unread: (current.unread ?? 0) + 1 });
        tools.onError?.(error, current);
      } else if (lostAccess(error)) {
        finished.push(watch.id);
        events.push({ ...eventBase(current), outcome: 'notice', key: `${readFrom(current)}-access`, detail: `reply-waiter lost access to ${nameOf(readFrom(current))} (${error.message}). This deploy won't wake the session; tell the person once, then carry on.` });
      } else {
        const failures = (current.failures ?? 0) + 1;
        store.saveWatch({ ...current, failures });
        if (failures === failuresBeforeNotice) {
          events.push(repeatedNotice(current, error));
        }
        tools.onError?.(error, current);
      }
    }
  }
  return { events, finished };
}

const eventBase = watch => ({
  session: watch.session,
  watch: watch.id,
  provider: watch.provider,
  environment: watch.environment ?? null,
  ref: refOf(watch, {}),
  detail: null,
  url: null,
});

const refOf = (watch, status) =>
  shortSha(watch.sha ?? status.sha) ??
  status.ref ??
  watch.target.promotion ??
  watch.target.deployment ??
  (watch.target.build ? `${watch.target.app} ${watch.target.build}` : watch.target.app) ??
  watch.target.worker ??
  (watch.target.name ? `${watch.target.kind ?? 'kustomization'}/${watch.target.name}` : null) ??
  (watch.merge ? `${watch.merge.repo}#${watch.merge.pull}` : 'the latest change');

export function deployMode(profile, outcome) {
  if (outcome === 'notice') {
    return 'wake';
  }
  if (outcome === 'gave-up') {
    return 'off';
  }
  const chosen = modeFor(profile, 'deploy') ?? 'wake';
  return ['failed', 'unresolved'].includes(outcome) && chosen !== 'off' ? 'wake' : chosen;
}

const deployLine = event => {
  if (event.outcome === 'notice') {
    return `- ${event.detail}`;
  }
  if (event.outcome === 'unresolved') {
    return `- ${event.environment ? `${event.environment} ` : ''}deploy of ${event.ref} ${event.detail} (${providerNames[event.provider]})`;
  }
  const verb = { failed: 'failed', succeeded: 'finished', 'gave-up': 'still had no result after 2 hours' }[event.outcome];
  const where = [providerNames[event.provider], event.url].filter(Boolean).join(', ');
  return `- ${event.environment ? `${event.environment} ` : ''}deploy of ${event.ref} ${verb}${event.detail && event.outcome !== 'gave-up' ? `: ${event.detail}` : ''} (${where})`;
};

const muteHint = `Not worth a wake? Run node ${hintFolder}/deploy-watcher.mjs mute deploy. Failed deploys still wake unless deploy is off.`;

export function wakeMessage(events, profile = null) {
  if (events.length === 0) {
    return null;
  }
  const notices = events.filter(event => event.outcome === 'notice').filter((event, index, all) => all.findIndex(other => other.key === event.key) === index);
  const results = events.filter(event => event.outcome !== 'notice' && !event.handedOver);
  const strays = events.filter(event => event.outcome !== 'notice' && event.handedOver);
  const anyFailed = results.some(event => event.outcome === 'failed');
  const unresolved = [...results, ...strays].some(event => event.outcome === 'unresolved');
  return [
    ...(results.length > 0 ? ['Deploys this session started or is waiting on:', ...results.map(deployLine)] : []),
    ...(strays.length > 0 ? [
      'Deploys that a session which has ended or gone quiet was waiting on:', ...strays.map(deployLine),
      'That session can no longer act on them. Carry on with them if they fit what you are doing; otherwise tell the person.',
    ] : []),
    ...notices.map(deployLine),
    ...(anyFailed ? ['Read the failed deploy\'s logs and fix it if it comes from this work.'] : []),
    ...(unresolved ? ['Check where the unresolved deploy stands before relying on it. Do not deploy or promote it again without asking.'] : []),
    ...(!anyFailed && !unresolved && results.length > 0 ? ['Carry on with the work that was waiting on this deploy.'] : []),
    ...(profile && results.length + strays.length > 0 ? [muteHint] : []),
  ].join('\n');
}

const digestEntry = event => ({ kind: 'deploy', key: `${event.provider}:${event.ref}`, summary: deployLine(event).slice(2) });

export function deliver({ events, store, session, profile, now, waitMs = unreadAfterMs }) {
  const own = [];
  for (const event of events) {
    if (event.outcome === 'notice' && !claimNotice(store, event.session, event.key)) {
      continue;
    }
    const mode = deployMode(profile, event.outcome);
    if (mode === 'off') {
      recordOff(store.dir, [digestEntry(event)], now);
    } else if (mode === 'batch') {
      store.box.add('batch', event.session, { deploys: [event] }, now);
    } else if (event.session === session) {
      own.push(event);
    } else {
      store.box.add('pending', event.session, { deploys: [event] }, now);
    }
  }
  return [...own, ...takeOwn(store, session, now, waitMs)];
}

const takeOwn = (store, session, now, waitMs = unreadAfterMs) => [
  ...(store.box.take('pending', session)?.deploys ?? []),
  ...store.box.takeDue('batch', session, { now, waitMs }).deploys,
];

function takeStrays(store, session, now, waitMs = unreadAfterMs) {
  if (codexPoll) {
    return [];
  }
  const sessions = readJsonFile(path.join(store.dir, 'deploy-sessions.json'), {});
  const { deploys } = store.box.takeUnread({
    kinds: ['pending', 'batch'], except: session, now, waitMs,
    accepts: (_, owner) => ageOf(sessions[owner]?.seenAt, now) > waitMs,
  });
  const tooOld = deploys.filter(event => ageOf(event.queuedAt, now) > strayLifetimeMs);
  recordOff(store.dir, tooOld.map(digestEntry), now);
  return deploys.filter(event => !tooOld.includes(event)).map(event => ({ ...event, handedOver: true }));
}

const ownsDeploys = (store, session) =>
  ['pending', 'batch'].some(kind => fs.existsSync(store.files.fileFor(kind, session))) || store.watches().some(watch => watch.session === session);

export async function runWatcher({ session, store, profile = null, tools, pollMs = defaultPollSeconds * 1000, pid = process.pid, clock = Date.now, pause = pauseFor, waitEveryMs = waiterEveryMs }) {
  const at = () => new Date(clock()).toISOString();
  const found = events => ({ events, message: wakeMessage(events, profile) });
  const held = [...(store.box.take('pending', session)?.deploys ?? []), ...(store.box.take('batch', session)?.deploys ?? []), ...takeStrays(store, session, at())];
  if (held.length > 0) {
    return { ...found(held), role: 'held' };
  }
  const ownWatches = () => store.watches().some(watch => watch.session === session);
  if (store.watches().length === 0) {
    return { message: null, role: 'idle' };
  }
  let polling = claimLock(store.sharedLock, pid);
  let waiting = false;
  if (!polling) {
    if (!ownWatches()) {
      return { message: null, role: 'idle' };
    }
    if (!claimLock(store.sessionLock(session), pid)) {
      return { message: null, role: 'duplicate' };
    }
    waiting = true;
  }
  const stopAt = clock() + giveUpAfterMs + pollMs;
  try {
    while (clock() < afterSnooze(stopAt, store.dir, clock())) {
      polling ||= claimLock(store.sharedLock, pid);
      if (polling) {
        const { events, finished } = await pollWatches({ store, tools, now: at() });
        const mine = [...deliver({ events, store, session, profile, now: at() }), ...takeStrays(store, session, at())];
        finished.forEach(id => store.removeWatch(id));
        if (mine.length > 0) {
          return { ...found(mine), role: 'poller' };
        }
        if (store.watches().length === 0) {
          return { message: null, role: 'poller' };
        }
        if (schedulePoll(pollMs)) break;
        await pause(pollMs);
      } else {
        const mine = takeOwn(store, session, at());
        if (mine.length > 0) {
          return { ...found(mine), role: 'waiter' };
        }
        if (!ownWatches()) {
          const late = takeOwn(store, session, at());
          return { ...found(late), role: 'waiter' };
        }
        if (schedulePoll(waitEveryMs)) break;
        await pause(waitEveryMs);
      }
    }
    return { message: null, role: polling ? 'poller' : 'waiter' };
  } finally {
    if (polling) {
      releaseLock(store.sharedLock, pid);
    }
    if (waiting) {
      releaseLock(store.sessionLock(session), pid);
    }
  }
}

const runsAsScript = isMainModule(import.meta.url);

if (runsAsScript && process.argv[2] === 'mute') runMute();

if (runsAsScript && process.argv[2] === 'digest') {
  const lines = digestLines(stateDir());
  process.stdout.write(`${lines.length > 0 ? lines.join('\n') : 'Nothing was switched off in the last 7 days.'}\n`);
  process.exit(0);
}

if (runsAsScript && process.argv[2] === 'post') {
  if (!enabledFor('deploy')) process.exit(0);
  const input = readHookInput();
  const store = deployStore(stateDir());
  const { watches, notices } = watchesFromInput(input, { config: readConfig() });
  watches.forEach(watch => store.saveWatch(watch));
  if (input.session_id && ownsDeploys(store, input.session_id)) registerSession('deploy', input.session_id, agent);
  const fresh = notices.filter(notice => claimNotice(store, input.session_id ?? 'session', notice.key));
  if (fresh.length > 0) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: fresh.map(notice => notice.text).join('\n\n') } }));
  }
  process.exit(0);
}

if (runsAsScript && !['mute', 'digest', 'post'].includes(process.argv[2])) {
  if (!enabledFor('deploy')) process.exit(0);
  const reporter = errorReporter({ hook: 'deploy-watcher' });
  reportUncaught(reporter);
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const input = readHookInput();
  const config = readConfig();
  fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  registerSession('deploy', input.session_id ?? 'session', agent);
  const session = input.session_id ?? 'session';
  const profile = readProfile();
  const gate = wakeGate({ session, source: 'deploy' });
  const watch = () => runWatcher({
    session,
    pause: gate.pause,
    store: deployStore(stateDir()),
    profile,
    pollMs: config.pollSeconds * 1000,
    tools: {
      gh: makeGhJson(),
      kubectl: makeKubectl(),
      cli: makeCli(),
      carlos: makeCarlos(),
      fetchImpl: fetch,
      credentialFor: rememberedCredentials(),
      onPoll: (watch, error) => recordPoll('deploy', error, { target: watch.provider }),
      onError: (error, watch) => reporter.reportOnce(`${watch.provider}:${error.message}`, error, { service: watch.provider }),
    },
  });
  for (let outcome = await watch(); outcome.message; outcome = await watch()) {
    gate.wake(eventAlert({ source: 'deploy', events: outcome.events, kindsOf: () => ['deploy'], render: events => wakeMessage(events, profile) }));
  }
  await gate.settle();
}
