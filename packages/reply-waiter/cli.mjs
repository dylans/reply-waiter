#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordsToolUse, sourceName, watcherNames, watches } from './watcher-runtime.mjs';
import { installGroups, profilePath, profileWatchers } from './presets.mjs';
import { isMainModule, withFileLock } from './wake-engine/index.mjs';
import { reviewUsage, runReview } from './review-claims.mjs';
import { openAttachment, peerAddress, runSend, sendUsage } from './peer-messages.mjs';

const packageDir = path.dirname(fileURLToPath(import.meta.url));

export const hookFiles = ['reply-waiter.mjs', 'thread-routing.mjs', 'hook-input.mjs', 'watcher-runtime.mjs', 'watcher-ownership.mjs', 'error-report.mjs', 'github-watcher.mjs', 'github-adapter.mjs', 'github-tabs.mjs', 'github-threads.mjs', 'watcher-defaults.mjs', 'merge-queue.mjs', 'github-routing.mjs', 'review-policy.mjs', 'review-claims.mjs', 'review-poll.mjs', 'review-features.mjs', 'review-ci.mjs', 'review-cancellations.mjs', 'review-holds.mjs', 'review-commits.mjs', 'review-readiness.mjs', 'presets.mjs', 'granola-watcher.mjs', 'slack-watcher.mjs', 'sentry-watcher.mjs', 'gitlab-watcher.mjs', 'gitlab-adapter.mjs', 'gitlab-issues.mjs', 'gitlab-review.mjs', 'gitlab-fetch.mjs', 'google-sign-in.mjs', 'deploy-watcher.mjs', 'deploy-commands.mjs', 'deploy-providers.mjs', 'atlassian.mjs', 'drive-comments.mjs', 'discord-source.mjs', 'microsoft-graph.mjs', 'microsoft-sign-in.mjs', 'amadan-source.mjs', 'amadan-adapter.mjs', 'amadan-landings.mjs', 'amadan-handoff.mjs', 'amadan-assignments.mjs', 'amadan-dependencies.mjs', 'peer-messages.mjs'];

const usage = 'usage: reply-waiter install [--codex] [--only <name,...>] [--profile <role>] [--dir <path>] [--dry-run]';

export const defaultHooksDir = (home = os.homedir()) => path.join(home, '.claude', 'hooks');

const engineFiles = (from = packageDir) =>
  fs
    .readdirSync(path.join(from, 'wake-engine'))
    .filter(name => name.endsWith('.mjs'))
    .sort()
    .map(name => path.join('wake-engine', name));

function selection(value) {
  const selected = new Set();
  for (const name of value.split(',').map(name => name.trim())) {
    if (Object.hasOwn(installGroups, name)) {
      for (const watcher of installGroups[name]) selected.add(watcher);
    } else if (installGroups.all.includes(name)) {
      selected.add(name);
    } else {
      const valid = new Set([...installGroups.all, ...Object.keys(installGroups)]);
      throw new Error(`Invalid --only name "${name}". Choose from ${[...valid].join(', ')}.`);
    }
  }
  return installGroups.all.filter(name => selected.has(name));
}

function selectedHooks(config, only, codex) {
  const hooks = {};
  for (const [event, groups] of Object.entries(config.hooks)) {
    for (const group of groups) {
      const entries = [];
      for (const hook of group.hooks) {
        const file = hook.command.match(/\/([\w-]+)\.mjs"/)[1];
        if (file === 'codex-reply-waiter' || file === 'reply-waiter') {
          const names = only.filter(name => codex
            ? event === 'Stop' || name === 'replies' || name === 'peers' || recordsToolUse(sourceName(name))
            : name === 'amadan' || name === 'replies');
          if (!names.length) continue;
          entries.push({ ...hook, command: hook.command + ' --only ' + names.join(',') });
        } else if (file === 'peer-messages') {
          if (only.includes('peers')) entries.push(hook);
        } else if (only.some(name => sourceName(name) + '-watcher' === file)) {
          entries.push(event === 'PostToolUse' && file === 'github-watcher'
            ? { ...hook, command: hook.command + ' --only github' }
            : hook);
        }
      }
      if (!codex && event === 'PostToolUse' && group.matcher === 'Bash' && only.includes('gitlab')) {
        const template = group.hooks.find(hook => hook.command.includes('/github-watcher.mjs"'));
        entries.push({ ...template, command: template.command.replace('/github-watcher.mjs" post', '/gitlab-watcher.mjs" post') });
      }
      if (entries.length) (hooks[event] ??= []).push({ ...group, hooks: entries });
    }
  }
  return { hooks };
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function mergeCommand(entries, command) {
  const suffix = / --only ([a-z,]+)$/.exec(command);
  const base = suffix ? command.slice(0, suffix.index) : command;
  if (entries.some(hook => hook.command === base)) return true;
  if (base.endsWith('/gitlab-watcher.mjs" post')) {
    const legacy = base.replace(/gitlab-watcher\.mjs" post$/, 'reply-waiter.mjs"');
    if (entries.some(hook => hook.command === legacy)) return true;
  }
  if (!suffix) return false;
  for (const entry of entries) {
    if (!entry.command.startsWith(base + ' ')) continue;
    const args = entry.command.slice(base.length + 1);
    let merged;
    if (args.startsWith('--only ')) {
      merged = '--only ' + selection(args.slice(7) + ',' + suffix[1]).join(',');
    } else {
      const prior = args.split(' ');
      if (!prior.every(name => watcherNames.includes(name))) continue;
      const extra = suffix[1].split(',').map(sourceName).filter(name => watcherNames.includes(name));
      merged = [...new Set([...prior, ...extra])].join(' ');
    }
    if (merged === args) return true;
    entry.command = base + ' ' + merged;
    return entry;
  }
  return false;
}

function mergeHooks(profile, requested) {
  const changes = {};
  if ('hooks' in profile && !object(profile.hooks)) throw new Error('Expected a settings object with a hooks object.');
  const hooks = profile.hooks ??= {};
  for (const [event, groups] of Object.entries(requested)) {
    if (!(event in hooks)) hooks[event] = [];
    const existing = hooks[event];
    if (!Array.isArray(existing) || existing.some(group => !Array.isArray(group?.hooks))) throw new Error(`Invalid hooks.${event} settings.`);
    const commands = existing.flatMap(group => group.hooks).filter(hook => hook?.type === 'command' && typeof hook.command === 'string');
    for (const group of groups) {
      const additions = [];
      for (const hook of group.hooks) {
        const match = mergeCommand(commands, hook.command);
        if (!match) additions.push(hook);
        else if (match !== true) (changes[event] ??= []).push({ ...group, hooks: [match] });
      }
      if (additions.length) {
        const entry = { ...group, hooks: additions };
        existing.push(entry);
        (changes[event] ??= []).push(entry);
      }
    }
  }
  return changes;
}

function readSettings(file) {
  const text = fs.readFileSync(file, 'utf8');
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Invalid JSON in ${file}. Check the file and retry.`);
  }
}

function settingsFile(target) {
  const exists = fs.existsSync(target);
  const file = exists ? fs.realpathSync(target) : target;
  const data = exists ? readSettings(file) : {};
  if (!object(data)) throw new Error(`Expected a JSON object in ${file}.`);
  const save = () => {
    const draft = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(draft, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    try {
      if (exists) fs.chmodSync(draft, fs.statSync(file).mode & 0o777);
      fs.renameSync(draft, file);
    } finally {
      fs.rmSync(draft, { force: true });
    }
  };
  return { file, data, exists, save };
}

function installSelected({ target, requested, dryRun, copy, profile, profileFile }) {
  const update = role => {
    const config = settingsFile(target);
    const hooks = mergeHooks(config.data, requested);
    const changed = Object.keys(hooks).length > 0;
    if (role && role.file === config.file) throw new Error('Choose different files for the profile and hooks.');
    const profileChanged = role && role.data.preset !== profile;
    if (profileChanged) {
      role.data.preset = profile;
      role.data.overrides ??= {};
    }
    if (!dryRun) {
      copy();
      if (profileChanged) role.save();
      if (changed) config.save();
    }
    return {
      target, changed, created: !config.exists && !dryRun, settings: JSON.stringify({ hooks }, null, 2),
      ...(profile && { profile, profileFile, profileChanged }),
    };
  };
  if (dryRun) return update(profile && settingsFile(profileFile));
  if (!profile) return withFileLock(target, update);
  return withFileLock(profileFile, () => {
    const role = settingsFile(profileFile);
    return withFileLock(target, () => update(role));
  });
}

export function parseInstallArgs(args, home = os.homedir()) {
  let dir;
  const names = [];
  let profile;
  let codex = false;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--codex') {
      codex = true;
    } else if (args[index] === '--only') {
      names.push(args[++index] ?? '');
    } else if (args[index] === '--profile') {
      if (profile) throw new Error('Choose one --profile per install.');
      profile = args[++index];
      names.push(...profileWatchers(profile));
    } else if (args[index] === '--dry-run') {
      dryRun = true;
    } else if (args[index] === '--dir' && args[index + 1] && !args[index + 1].startsWith('--')) {
      dir = path.resolve(args[index + 1]);
      index += 1;
    } else {
      throw new Error(usage);
    }
  }
  const options = { dryRun, ...(names.length && { only: selection(names.join(',')) }), ...(profile && { profile }) };
  if (!codex) return { dir: dir ?? defaultHooksDir(home), ...options };
  const root = path.resolve(process.env.CODEX_HOME || path.join(home, '.codex'));
  return { dir: dir ?? path.join(root, 'hooks'), ...options, codex: true, configFile: path.join(root, 'hooks.json') };
}

export function settingsSnippet(dir, { home = os.homedir(), from = packageDir, codex = false, only } = {}) {
  const example = fs.readFileSync(path.join(from, codex ? 'codex-hooks.example.json' : 'settings.example.json'), 'utf8');
  const quotedForShell = dir.replace(/[\\"$`]/g, character => `\\${character}`);
  const placeholder = codex ? '$HOME/.codex/hooks' : '$HOME/.claude/hooks';
  const standard = codex ? path.join(home, '.codex', 'hooks') : defaultHooksDir(home);
  const where = dir === standard ? placeholder : JSON.stringify(quotedForShell).slice(1, -1);
  const settings = example.replaceAll(placeholder, () => where).trim();
  if (only) return JSON.stringify(selectedHooks(JSON.parse(settings), only, codex), null, 2);
  if (!codex) return settings;
  const enabled = watcherNames.filter(name => watches(name, 'codex', home));
  if (!enabled.length) return settings;
  const config = JSON.parse(settings);
  for (const event of ['Stop', 'PostToolUse']) {
    const names = event === 'Stop' ? enabled : enabled.filter(recordsToolUse);
    if (names.length) config.hooks[event][0].hooks[0].command += ' ' + names.join(' ');
  }
  return JSON.stringify(config, null, 2);
}

export function install({ dir, dryRun = false, home = os.homedir(), from = packageDir, codex = false, configFile, only, profile }) {
  const files = [...hookFiles, ...engineFiles(from)];
  if (codex) files.push('codex-reply-waiter.mjs', 'codex-watchers.mjs');
  const settings = settingsSnippet(dir, { home, from, codex, only });
  const copy = () => {
    fs.mkdirSync(path.join(dir, 'wake-engine'), { recursive: true });
    for (const file of files) {
      fs.copyFileSync(path.join(from, file), path.join(dir, file));
    }
  };
  const result = { dir, files, copied: !dryRun, settings };
  if (only) {
    const target = configFile ?? path.join(home, ...(codex ? ['.codex', 'hooks.json'] : ['.claude', 'settings.json']));
    const selected = installSelected({ target, requested: JSON.parse(settings).hooks, dryRun, copy, profile, profileFile: profilePath(home) });
    return { ...result, codex, ...selected };
  }
  if (!dryRun) copy();
  if (!codex) return result;
  const target = configFile ?? path.join(home, '.codex', 'hooks.json');
  if (!dryRun) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, settings + '\n', { flag: 'wx', mode: 0o600 });
      return { ...result, target, created: true };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  return { ...result, target, created: false };
}

function installReport({ dir, files, copied, settings, target, created, codex, changed, profile, profileFile, profileChanged }) {
  const lines = [`${copied ? 'Copied' : 'Would copy'} to ${dir}:`, ...files.map(file => `  ${file}`), ''];
  if (changed !== undefined) {
    if (profile) {
      const verb = profileChanged ? (copied ? 'Set' : 'Would set') : 'Kept';
      lines.push(`${verb} preset "${profile}" in ${profileFile}.`);
    }
    lines.push(changed ? `${copied ? 'Updated' : 'Would update'} ${target}.` : `No hook changes for ${target}.`);
    if (copied) lines.push(codex ? 'In Codex, run /hooks to review and trust the hooks.' : 'Restart Claude Code and check /hooks.');
    lines.push(settings);
  } else if (!target) {
    lines.push('Merge the hooks below into ~/.claude/settings.json yourself, then restart Claude Code. This installer never edits your settings.', settings);
  } else {
    if (created) lines.push(`Created ${target}.`);
    else if (!copied && !fs.existsSync(target)) lines.push(`Would create ${target}.`, settings);
    else lines.push(`Kept ${target} unchanged. Merge any missing entries into its hooks object.`, settings);
    lines.push('In Codex, run /hooks to review and trust the hooks.');
  }
  return lines.join('\n');
}

const githubUser = (file = process.env.REPLY_WAITER_GITHUB_CONFIG ?? path.join(os.homedir(), '.config', 'reply-waiter', 'github.json')) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).ghUser ?? null;
  } catch {
    return null;
  }
};

if (isMainModule(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === 'review' && args[0] === 'explain') {
      const { explainReview } = await import('./github-watcher.mjs');
      process.stdout.write(`${explainReview(args[1])}\n`);
    } else if (command === 'review') {
      process.stdout.write(`${await runReview(args, { ghUser: githubUser() })}\n`);
    } else if (command === 'register' || command === 'list') {
      process.stdout.write(peerAddress(command, args) + '\n');
    } else if (command === 'open') {
      process.stdout.write(openAttachment(args[0]) + '\n');
    } else if (command === 'send') {
      process.stdout.write(`${runSend(args)}\n`);
    } else if (command === 'install') {
      process.stdout.write(`${installReport(install(parseInstallArgs(args)))}\n`);
    } else {
      throw new Error(`${usage}\n${reviewUsage}\nusage: reply-waiter review explain <GitHub PR URL>\n${sendUsage}`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
