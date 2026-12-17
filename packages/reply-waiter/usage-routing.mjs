import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { kinds, usageActions } from './usage-actions.mjs';
import { configPath, stateDir } from './watcher-runtime.mjs';
import { isLive, mailbox, sessionFor, millis, readJsonFile, stateFiles, touchSession, withFileLock, writeJsonFile } from './wake-engine/index.mjs';

const tools = ['claude', 'codex'];
const settings = (provider, home) => readJsonFile(configPath(provider, home), {});
const installedFile = dir => path.join(dir, 'routing-installs.json');
const sessionsFile = (dir, provider) => path.join(dir, provider + '-sessions.json');

export function recordInstall({ home, codex, dir, only }, copy) {
  const claudeDir = path.join(home, '.claude/hooks');
  const codexDir = path.resolve(process.env.CODEX_HOME || path.join(home, '.codex'), 'hooks');
  if (dir !== (codex ? codexDir : claudeDir)) return copy();
  const file = installedFile(home === os.homedir() ? stateDir() : path.join(home, '.cache/reply-waiter'));
  withFileLock(file, () => {
    const installed = readJsonFile(file);
    const legacy = !installed && (fs.existsSync(path.join(claudeDir, 'reply-waiter.mjs')) ||
      fs.existsSync(path.join(codexDir, 'codex-reply-waiter.mjs')));
    copy();
    const agent = codex ? 'codex' : 'claude';
    const next = installed ?? {};
    for (const provider of Object.keys(kinds)) {
      if (legacy) next[provider] = ['claude'];
      if (!only || only.includes(provider)) next[provider] = [...new Set([...(next[provider] ?? []), agent])];
    }
    writeJsonFile(file, next);
  });
}

function usage(dir, home, now, additions = []) {
  const file = path.join(dir, 'usage.json');
  if (!additions.length && !fs.existsSync(file)) return [];
  return withFileLock(file, () => {
    const saved = readJsonFile(file);
    const previous = Array.isArray(saved) ? saved : [];
    const latest = new Map();
    const windows = new Map();
    for (const { provider, kind, agent, timestamp } of [...previous, ...additions].filter(Boolean)) {
      if (!tools.includes(agent) || !Object.hasOwn(kinds, provider) || kinds[provider] !== kind || !Number.isFinite(timestamp)) continue;
      if (!windows.has(provider)) {
        const days = settings(provider, home).usageWindowDays;
        windows.set(provider, (Number.isFinite(days) && days > 0 ? days : 14) * 86400000);
      }
      const key = agent + '/' + provider + '/' + kind;
      if (now - timestamp < windows.get(provider) && timestamp > (latest.get(key)?.timestamp ?? 0)) {
        latest.set(key, { agent, provider, kind, timestamp });
      }
    }
    const records = [...latest.values()];
    if (additions.length || previous.length !== records.length) writeJsonFile(file, records);
    return records;
  });
}

export function recordUsage(input, agent, { dir = stateDir(), home, now = Date.now(), names } = {}) {
  const sentryHosts = names && !names.includes('sentry') ? [] :
    Object.values(settings('sentry', home).instances ?? {}).map(instance => instance?.url).filter(Boolean);
  const actions = usageActions(input, { sentryHosts }).filter(action => !names || names.includes(action.provider));
  if (actions.length) usage(dir, home, now, actions.map(action => ({ ...action, agent, timestamp: now })));
}

export function registerSession(provider, session, agent, fields = {}, at = new Date().toISOString(), dir = stateDir()) {
  const file = sessionsFile(dir, provider);
  return withFileLock(file, () => {
    const before = readJsonFile(file, {});
    const live = Object.fromEntries(Object.entries(before).filter(([id]) => isLive(before, id, at)));
    const sessions = touchSession(live, session, { at, agent, ...fields });
    writeJsonFile(file, sessions);
    return sessions;
  });
}

function preference(provider, kind, config, history, installed) {
  if (Array.isArray(config.agents)) {
    return { agents: tools.filter(agent => config.agents.includes(agent)), why: 'override' };
  }
  const [last, previous] = history.filter(row => row.provider === provider && row.kind === kind)
    .sort((a, b) => b.timestamp - a.timestamp);
  if (last && last.timestamp !== previous?.timestamp) {
    return { agents: [last.agent], why: `learned from ${kind} on ${new Date(last.timestamp).toISOString().slice(0, 10)}` };
  }
  return { agents: [installed?.length === 1 ? installed[0] : 'claude'], why: 'install default' };
}

export function usageRouter(provider, { dir = stateDir(), home, now = Date.now(), sessions, kind = kinds[provider] } = {}) {
  const config = settings(provider, home);
  const at = millis(now);
  const history = usage(dir, home, at).filter(row => row.timestamp <= at);
  const installed = readJsonFile(installedFile(dir), {})[provider];
  const { agents, why } = preference(provider, kind, config, history, installed);
  const presence = sessions ?? readJsonFile(sessionsFile(dir, provider), {});
  const live = Object.entries(presence).filter(([id]) => isLive(presence, id, now));
  const allowed = ([, entry]) => agents.includes(entry.agent ?? 'claude');
  const available = Object.fromEntries(live);
  const preferred = Object.fromEntries(live.filter(allowed));
  const fallback = config.fallbackToOtherAgent === true && !Array.isArray(config.agents);
  const choose = pick => pick(preferred) ?? (fallback ? pick(available) : null);
  const box = mailbox({ files: stateFiles({ dir, pattern: 'routing-' + provider + '-{kind}-{id}.json' }) });
  const hold = items => {
    if (agents.length === 1) box.add(kind, agents[0], { items }, new Date(at).toISOString());
  };
  const take = (session, matches = () => true) => {
    const current = available[session];
    if (!current) return [];
    const agent = current.agent ?? 'claude';
    if (Array.isArray(config.agents) && !agents.includes(agent)) return [];
    return box.takeWhere(kind, agent, (_, item) => !matches(item)).items;
  };
  return { agents, why, choose, hold, take, live, automatic: !Array.isArray(config.agents) };
}

export function heldProjects(provider, store, projects, projectKey, session, now = Date.now()) {
  const sessions = store.sessions();
  if (!sessions[session]) return [];
  const keys = new Set(projects.filter(project => sessionFor(project, { [session]: sessions[session] }, now)).map(projectKey));
  return (provider === 'gitlab' ? ['review', 'issue'] : ['issue']).flatMap(kind =>
    usageRouter(provider, { dir: store.dir, now, sessions, kind }).take(session, event => keys.has(event.project)));
}

export function routingReport({ dir = stateDir(), home, now = Date.now() } = {}) {
  const routes = [...Object.entries(kinds), ['github', 'update'], ['gitlab', 'issue'], ['deploy', 'deploy']];
  return routes.map(([provider, kind]) => {
    const { agents, why, live } = usageRouter(provider, { dir, home, now, kind });
    const list = live.map(([id, entry]) => (entry.agent ?? 'claude') + ' ' + id).join(', ');
    const route = provider === 'deploy' ? 'owning session' : (agents.join(' or ') || 'off') + ' (' + why + ')';
    return provider + '/' + kind + '  ' + route + '  live: ' + (list || 'none');
  }).join('\n');
}
