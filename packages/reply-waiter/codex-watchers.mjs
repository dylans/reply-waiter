import fs from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readProfile } from './presets.mjs';
import { queueAgent } from './agents.mjs';
import { commandOf, parsed } from './hook-input.mjs';
import { rememberOwner } from './watcher-ownership.mjs';
import { admit, queueWake, startRelease, textAlert } from './wake-gate.mjs';
import { afterSnooze, kindsFrom } from './snooze.mjs';
import { exitWhenCodeChanges, isMainModule, readJsonFile, releaseOwnLocks, stateFiles } from './wake-engine/index.mjs';
import { configPath, giveUpAfterMs, stateDir, watcherFiles, watcherNames, watches } from './watcher-runtime.mjs';

const script = fileURLToPath(import.meta.url);
const pollBudget = 8000;
const retryMs = 15000;
const backgroundBudget = 5 * 60 * 1000;
const permitted = (name, names) => (!names?.length || names.includes(name)) && watches(name, queueAgent);
function enabled(names) {
  const files = stateFiles({ dir: stateDir() });
  return watcherNames.filter(name => {
    if (!permitted(name, names)) return false;
    if (fs.existsSync(configPath(name))) return true;
    if (name === 'github') return readProfile()?.repos?.length;
    if (name === 'amadan') return process.env.REPLY_WAITER_AMADAN_INBOX ||
      files.filesOf('watch').some(file => readJsonFile(file)?.thread?.branch);
    if (name === 'deploy') return ['watch', 'pending', 'batch'].some(kind => files.filesOf('deploy-' + kind).length);
    return false;
  });
}

function runHook(name, input, args, timeout) {
  const file = name === 'amadan' ? 'reply-waiter.mjs' : name + '-watcher.mjs';
  return new Promise(resolve => {
    const child = execFile(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], {
      timeout: Math.max(1, Math.floor(timeout)), killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error && child.pid) releaseOwnLocks(stateDir(), child.pid);
      resolve(error ? null : stdout);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}

function showNotice(output, session) {
  if (queueAgent === 'codex') {
    process.stdout.write(output);
    return;
  }
  const notice = parsed(output)?.hookSpecificOutput?.additionalContext;
  if (notice) queueWake(textAlert(notice, kindsFrom('deploy')), { session, source: 'deploy' });
}

export async function postWatchers(input, names) {
  rememberOwner(input, queueAgent, names?.length ? names : undefined);
  const command = commandOf(input);
  const posts = ['github', 'deploy'].filter(name => permitted(name, names) && (fs.existsSync(configPath(name)) ||
    (name === 'github' ? /\bgh\s+pr\s+create\b/.test(command) : /\b(vercel|netlify|fly|flyctl|railway|render|wrangler|kubectl|kargo|flux|glab)\b/.test(command))));
  const output = await Promise.all(posts.map(name => runHook(name, input, ['post', 'codex'], pollBudget)));
  for (const text of output.filter(Boolean)) showNotice(text, input.session_id);
}

const longestWait = session =>
  Math.max(0, ...stateFiles({ dir: stateDir() }).filesOf('watch').map(file => readJsonFile(file))
    .filter(watch => watch?.session === session && watch.thread?.service === 'amadan' && watch.thread.branch)
    .map(watch => watch.giveUpAt));

export function watcherPolls({ session_id: session, cwd }, names, queue = false, ordinaryUntil = Infinity) {
  const active = new Map();
  const known = new Set();
  const refresh = () => {
    const extended = Date.now() >= afterSnooze(ordinaryUntil);
    const sources = enabled(names).filter(name => !extended || (name === 'amadan' && longestWait(session) > Date.now()));
    for (const name of known) {
      if (sources.includes(name)) continue;
      known.delete(name);
      active.delete(name);
    }
    for (const name of sources) {
      if (known.has(name)) continue;
      known.add(name);
      active.set(name, 0);
    }
  };
  refresh();
  const budget = queue ? backgroundBudget : pollBudget;
  if (!session || !active.size) return null;
  const files = watcherFiles(session);
  const input = { session_id: session, cwd, hook_event_name: 'Stop' };
  const poll = async deadline => {
    refresh();
    const messages = [];
    const due = [...active].filter(([, at]) => at <= Date.now()).map(([name]) => name);
    await Promise.all(due.map(async name => {
      if (!watches(name, queueAgent)) {
        active.delete(name);
        return;
      }
      const ready = () => files.readJson('ready', name);
      let interval = retryMs;
      if (!ready()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const output = await runHook(name, input, ['codex-poll', session, name], Math.min(remaining, budget));
        if (output === '' && !ready()) {
          if (!queue || !['amadan', 'deploy'].includes(name)) return active.delete(name);
          interval = 60000;
        }
        if (Number(output) > 0) interval = Number(output);
      }
      active.set(name, Date.now() + interval);
      const waiting = ready();
      if (!waiting) return;
      const alert = textAlert(waiting.text ?? waiting, waiting.kinds ?? [], { keptByCaller: queue });
      if (queue && queueWake(alert, { session, source: name }).status === 'failed') return;
      if (!queue) messages.push(admit(alert, { session, source: name, tool: queueAgent })?.text);
      files.remove('ready', name);
    }));
    if (queue) startRelease(session);
    return messages.filter(Boolean).join('\n\n');
  };
  return {
    poll,
    active: () => active.size > 0,
    delay: () => Math.max(0, Math.min(...active.values()) - Date.now()),
    claim: () => files.claimLock('worker', 'session'),
    release: () => files.releaseLock('worker', 'session'),
  };
}

export function startQueue(input, names) {
  if (!input.session_id || !enabled(names).length) return;
  spawn(process.execPath, [script, input.session_id, input.cwd ?? process.cwd(), ...(names ?? [])], {
    detached: true, stdio: 'ignore',
  }).unref();
}

if (isMainModule(import.meta.url)) {
  exitWhenCodeChanges(import.meta.url, { lockDir: stateDir() });
  const [, , session_id, cwd, ...names] = process.argv;
  const ordinaryUntil = Date.now() + giveUpAfterMs;
  const workers = watcherPolls({ session_id, cwd }, names, true, ordinaryUntil);
  if (workers?.claim()) {
    try {
      const deadline = () => Math.max(afterSnooze(ordinaryUntil), longestWait(session_id));
      while (workers.active() && Date.now() < deadline()) {
        await workers.poll(deadline());
        if (workers.active()) await pause(Math.min(workers.delay(), Math.max(0, deadline() - Date.now())));
      }
    } finally {
      workers.release();
    }
  }
}
