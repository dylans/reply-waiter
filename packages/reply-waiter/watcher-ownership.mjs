import path from 'node:path';
import { createHash } from 'node:crypto';
import { commandOf, shellTools, stringsIn } from './hook-input.mjs';
import { deployRequests, gitTools } from './deploy-commands.mjs';
import { isLive, readJsonFile, stateFiles, withFileLock } from './wake-engine/index.mjs';
import { stateDir, watches } from './watcher-runtime.mjs';

const records = dir => stateFiles({ dir, pattern: 'watcher-owner-{kind}-{id}.json' });
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const branchKey = (project, branch) => key(project.toLowerCase(), branch);

const agentOf = (owner, sessions) => sessions[owner.session]?.agent ?? owner.agent ?? 'claude';

export function acceptsPush(owner, agent, sessions, now) {
  return !owner || agentOf(owner, sessions) === agent || !isLive(sessions, owner.session, now, owner.at);
}

function branchSessions(dir, name, owner) {
  if (!owner) return {};
  if (name === 'amadan') {
    const seenAt = stateFiles({ dir }).readSince(owner.session, null, 'seen');
    return { [owner.session]: { seenAt } };
  }
  return readJsonFile(path.join(dir, name + '-sessions.json'), {});
}

export function rememberPush(dir, name, { host, repo, branch }, owner) {
  const store = records(dir);
  const id = branchKey(host + '/' + repo, branch);
  return withFileLock(store.fileFor(name, id), () => {
    const current = store.readJson(name, id);
    if (!acceptsPush(current, owner.agent, branchSessions(dir, name, current), owner.at)) {
      if (name === 'gitlab' || name === 'amadan') store.writeJson(name, id, { ...current, otherPush: owner });
      return current.session;
    }
    const otherPush = current?.otherPush;
    store.writeJson(name, id, otherPush && otherPush.agent !== owner.agent ? { ...owner, otherPush } : owner);
    return owner.session;
  });
}

export function ownMergeRequest(dir, project, ref, owner) {
  const store = records(dir);
  const id = key(project, ref);
  return withFileLock(store.fileFor('mr', id), () => {
    const previous = store.readJson('mr', id);
    store.writeJson('mr', id, owner);
    return previous?.session;
  });
}

export function rememberOwner(input, agent, names) {
  const session = input.session_id;
  if (!session || !shellTools.test(input.tool_name ?? '')) return;
  const command = commandOf(input);
  const enabled = name => (!names || names.includes(name)) && watches(name, agent);
  const owner = { session, agent, at: new Date().toISOString() };
  if (/\bglab\s+mr\s+create\b/.test(command) && enabled('gitlab')) {
    const urls = /https?:\/\/([\w.:-]+\/[\w./-]+)\/-\/merge_requests\/(\d+)/g;
    for (const [, project, number] of stringsIn(input.tool_response).join('\n').matchAll(urls)) {
      ownMergeRequest(stateDir(), project, '!' + number, owner);
    }
  }
  if (!/\bgit\b.*\bpush\b/.test(command) || !['github', 'gitlab', 'amadan'].some(enabled)) return;
  const output = stringsIn(input.tool_response).join('\n');
  const pushes = deployRequests(command, { cwd: input.cwd ?? process.cwd(), git: gitTools(), output });
  for (const push of pushes) {
    if (push.type !== 'push') continue;
    for (const name of ['github', 'gitlab', 'amadan'].filter(enabled)) {
      rememberPush(stateDir(), name, push, owner);
    }
  }
}

export function watcherOwner(dir, name, { project, ref, branch, watch }, sessions, now) {
  const store = records(dir);
  const opened = watch ?? (ref && store.readJson('mr', key(project, ref)));
  const pushed = branch && store.readJson(name, branchKey(project, branch));
  const live = owner => {
    const presence = name === 'amadan' ? branchSessions(dir, name, owner) : sessions;
    return isLive(presence, owner.session, now, owner.at);
  };
  if (opened && live(opened)) {
    const sameAgent = push => push && agentOf(push, sessions) === agentOf(opened, sessions);
    const latest = [pushed, pushed?.otherPush].find(sameAgent);
    return latest && Date.parse(latest.at) > Date.parse(opened.at) && live(latest) ? latest.session : opened.session;
  }
  return pushed && live(pushed) ? pushed.session : null;
}
