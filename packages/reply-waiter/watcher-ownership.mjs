import { createHash } from 'node:crypto';
import { commandOf, shellTools, stringsIn } from './hook-input.mjs';
import { deployRequests, gitTools } from './deploy-commands.mjs';
import { isLive, stateFiles } from './wake-engine/index.mjs';
import { stateDir, watches } from './watcher-runtime.mjs';

const records = dir => stateFiles({ dir, pattern: 'watcher-owner-{kind}-{id}.json' });
const key = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const branchKey = (project, branch) => key(project.toLowerCase(), branch);

export function rememberOwner(input, agent, names) {
  const session = input.session_id;
  if (!session || !shellTools.test(input.tool_name ?? '')) return;
  const command = commandOf(input);
  const enabled = name => (!names || names.includes(name)) && watches(name, 'codex') && watches(name, agent);
  const store = records(stateDir());
  const owner = { session, at: new Date().toISOString() };
  if (/\bglab\s+mr\s+create\b/.test(command) && enabled('gitlab')) {
    const urls = /https?:\/\/([\w.:-]+\/[\w./-]+)\/-\/merge_requests\/(\d+)/g;
    for (const [, project, number] of stringsIn(input.tool_response).join('\n').matchAll(urls)) {
      store.writeJson('mr', key(project, '!' + number), owner);
    }
  }
  if (!/\bgit\b.*\bpush\b/.test(command) || !['github', 'gitlab', 'amadan'].some(enabled)) return;
  const output = stringsIn(input.tool_response).join('\n');
  const pushes = deployRequests(command, { cwd: input.cwd ?? process.cwd(), git: gitTools(), output });
  for (const { type, host, repo, branch } of pushes) {
    if (type !== 'push') continue;
    for (const name of ['github', 'gitlab', 'amadan'].filter(enabled)) {
      store.writeJson(name, branchKey(host + '/' + repo, branch), owner);
    }
  }
}

export function watcherOwner(dir, name, { project, ref, branch }, sessions, now) {
  const store = records(dir);
  const opened = ref && store.readJson('mr', key(project, ref));
  const pushed = branch && store.readJson(name, branchKey(project, branch));
  const owner = [opened, pushed].filter(Boolean).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  return owner && isLive(sessions, owner.session, now, owner.at) ? owner.session : null;
}
