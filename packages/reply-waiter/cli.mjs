#!/usr/bin/env node
import fs from 'node:fs';
import { agents, currentSession, hooksFolder } from './agents.mjs';
import { loginItem, proxyCommand } from './credential-proxy.mjs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { quietReport } from './github-quiet.mjs';
import { recordInstall, routingReport } from './usage-routing.mjs';
import { configPath, recordsToolUse, sourceName, stateDir, watcherNames } from './watcher-runtime.mjs';
import { installGroups, profilePath, profileWatchers, providers } from './presets.mjs';
import { isMainModule, readJsonFile, withFileLock } from './wake-engine/index.mjs';
import { followPull, pullKey, routingStore } from './github-routing.mjs';
import { ownMergeRequest } from './watcher-ownership.mjs';
import { parseTarget, reviewUsage, runReview } from './review-claims.mjs';
import { runSnooze, snoozeUsage } from './snooze.mjs';
import { openAttachment, peerAddress, runSend, sendUsage } from './peer-messages.mjs';

const packageDir = path.dirname(fileURLToPath(import.meta.url));

export const hookFiles = ['cli.mjs', 'agents.mjs', 'credential-proxy.mjs', 'proxy-client.mjs', 'proxy-providers.mjs', 'reply-waiter.mjs', 'thread-routing.mjs', 'hook-input.mjs', 'outside-text.mjs', 'poll-failures.mjs', 'keychain-save.mjs', 'watcher-runtime.mjs', 'snooze.mjs', 'wake-gate.mjs', 'usage-routing.mjs', 'usage-actions.mjs', 'watcher-ownership.mjs', 'error-report.mjs', 'github-watcher.mjs', 'github-quiet.mjs', 'github-adapter.mjs', 'github-tabs.mjs', 'github-threads.mjs', 'watcher-defaults.mjs', 'merge-queue.mjs', 'github-routing.mjs', 'review-policy.mjs', 'review-claims.mjs', 'review-poll.mjs', 'review-features.mjs', 'review-ci.mjs', 'review-cancellations.mjs', 'review-holds.mjs', 'review-commits.mjs', 'review-readiness.mjs', 'presets.mjs', 'granola-watcher.mjs', 'slack-watcher.mjs', 'sentry-watcher.mjs', 'gitlab-watcher.mjs', 'gitlab-adapter.mjs', 'gitlab-issues.mjs', 'gitlab-review.mjs', 'gitlab-fetch.mjs', 'google-sign-in.mjs', 'deploy-watcher.mjs', 'deploy-commands.mjs', 'deploy-providers.mjs', 'atlassian.mjs', 'drive-comments.mjs', 'discord-source.mjs', 'microsoft-graph.mjs', 'microsoft-sign-in.mjs', 'amadan-source.mjs', 'amadan-adapter.mjs', 'amadan-landings.mjs', 'amadan-handoff.mjs', 'amadan-assignments.mjs', 'amadan-dependencies.mjs', 'peer-messages.mjs', 'watcher-health.mjs', 'doctor.mjs'];
const hookExamples = ['settings.example.json', 'codex-hooks.example.json'];
const codexFiles = ['codex-reply-waiter.mjs', 'codex-watchers.mjs'];
const opencodeFiles = [...codexFiles, 'opencode-plugin.mjs', 'index.js'];

const followUsage = 'usage: reply-waiter follow <PR or MR URL> [--session <id>]';

function follow(args) {
  const [url, flag, id] = args;
  const target = parseTarget(url);
  const session = id ?? currentSession()?.session;
  const validArgs = args.length === 1 || (args.length === 3 && flag === '--session');
  if (!validArgs || !target || !/^[\w][\w.-]*$/.test(session ?? '')) {
    throw new Error(followUsage);
  }
  const dir = stateDir();
  const at = new Date().toISOString();
  const agent = Object.keys(agents).find(name => process.env[agents[name].sessionEnv] === session);
  if (target.service === 'github') {
    const key = pullKey(target.repo, target.number);
    const previous = followPull(routingStore(dir), key, { session, agent, at });
    return `${key}: ${previous ?? 'unowned'} -> ${session}`;
  }
  const project = new URL(target.host).host + '/' + target.project;
  const ref = '!' + target.iid;
  const previous = ownMergeRequest(dir, project, ref, { session, agent, at });
  return `${project}${ref}: ${previous ?? 'unowned'} -> ${session}`;
}

const usage = 'usage: reply-waiter install [--codex | --opencode] [--only <name,...>] [--profile <role>] [--dir <path>] [--proxy-login] [--dry-run]\nusage: reply-waiter proxy start|stop|status\nusage: reply-waiter quiet-report [--since 24h]\nusage: reply-waiter doctor [--online] [--json]\nusage: reply-waiter routing';

export const defaultHooksDir = home => hooksFolder('claude', home);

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
      for (const provider of installGroups[name]) selected.add(provider);
    } else if (installGroups.all.includes(name)) {
      selected.add(name);
    } else {
      const valid = new Set([...installGroups.all, ...Object.keys(installGroups)]);
      throw new Error(`Invalid --only name "${name}". Choose from ${[...valid].join(', ')}.`);
    }
  }
  return installGroups.all.filter(name => selected.has(name));
}

const codexMatchers = Object.values(providers).map(provider => provider.codexMatcher).filter(Boolean);

function extendCodexMatcher(group, requested) {
  if (typeof group.matcher !== 'string' || group.hooks.length !== 1) return false;
  const base = readSettings(path.join(packageDir, 'codex-hooks.example.json')).hooks.PostToolUse[0].matcher;
  const extend = matcher => [base, ...codexMatchers.filter(pattern => matcher.includes(pattern))].join('|');
  if (extend(group.matcher) !== group.matcher) return false;
  const updated = extend(group.matcher + '|' + requested);
  if (updated === group.matcher) return false;
  group.matcher = updated;
  return true;
}

function selectedHooks(config, only, codex) {
  const hooks = {};
  for (const [event, groups] of Object.entries(config.hooks)) {
    for (const group of groups) {
      const entries = [];
      for (const hook of group.hooks) {
        const file = hook.command.match(/\/([\w-]+)\.mjs"/)[1];
        if (file === 'codex-reply-waiter' || file === 'reply-waiter') {
          const names = only.filter(name => installGroups.replies.includes(name) || (codex
            ? event === 'Stop' || name === 'peers' || recordsToolUse(sourceName(name))
            : event === 'PostToolUse' && ['github', 'sentry', 'granola'].includes(name)));
          if (!names.length) continue;
          entries.push({ ...hook, command: hook.command + ' --only ' + names.join(',') });
        } else if (file === 'peer-messages') {
          if (only.includes('peers')) entries.push(hook);
        } else if (only.some(name => sourceName(name) + '-watcher' === file)) {
          entries.push(hook);
        }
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
  const full = entries.find(hook => hook.command === base);
  if (full) return { entry: full, changed: false };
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
    entry.command = base + ' ' + merged;
    return { entry, changed: merged !== args };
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
        if (!match) {
          additions.push(hook);
          continue;
        }
        const previous = existing.find(item => item.hooks.includes(match.entry));
        const updateMatcher = event === 'PostToolUse' && hook.command.includes('/codex-reply-waiter.mjs" post') &&
          previous.matcher !== group.matcher && extendCodexMatcher(previous, group.matcher);
        if (updateMatcher || match.changed) (changes[event] ??= []).push({ ...previous, hooks: [match.entry] });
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

const addHooks = requested => data => {
  const hooks = mergeHooks(data, requested);
  return { changed: Object.keys(hooks).length > 0, shown: { hooks } };
};

const savedProviders = ({ only }) => {
  if (only !== undefined && !Array.isArray(only)) throw new Error('Expected a list of provider names in "only".');
  return only;
};

const addProviders = (only, installed) => data => {
  const saved = savedProviders(data) ?? (installed ? installGroups.all : []);
  const names = selection([...saved, ...only].join(','));
  const changed = names.length > saved.length;
  if (changed) data.only = names;
  return { changed, shown: { only: names } };
};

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

function installSelected({ target, merge, dryRun, copy, profile, profileFile }) {
  const update = role => {
    const config = settingsFile(target);
    const { changed, shown } = merge(config.data);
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
      target, changed, created: !config.exists && !dryRun, settings: JSON.stringify(shown, null, 2),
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
  let opencode = false;
  let dryRun = false;
  let proxyLogin = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--codex') {
      codex = true;
    } else if (args[index] === '--opencode') {
      opencode = true;
    } else if (args[index] === '--only') {
      names.push(args[++index] ?? '');
    } else if (args[index] === '--profile') {
      if (profile) throw new Error('Choose one --profile per install.');
      profile = args[++index];
      names.push(...profileWatchers(profile));
    } else if (args[index] === '--proxy-login') {
      proxyLogin = true;
    } else if (args[index] === '--dry-run') {
      dryRun = true;
    } else if (args[index] === '--dir' && args[index + 1] && !args[index + 1].startsWith('--')) {
      dir = path.resolve(args[index + 1]);
      index += 1;
    } else {
      throw new Error(usage);
    }
  }
  if (codex && opencode) throw new Error('Choose --codex or --opencode. Run install once for each.');
  const options = { dryRun, ...(proxyLogin && { proxyLogin }), ...(names.length && { only: selection(names.join(',')) }), ...(profile && { profile }) };
  if (opencode) return { dir: dir ?? hooksFolder('opencode', home), ...options, opencode: true };
  if (!codex) return { dir: dir ?? defaultHooksDir(home), ...options };
  const standard = hooksFolder('codex', home);
  return { dir: dir ?? standard, ...options, codex: true, configFile: path.join(path.dirname(standard), 'hooks.json') };
}

export function settingsSnippet(dir, { home = os.homedir(), from = packageDir, codex = false, only } = {}) {
  const example = fs.readFileSync(path.join(from, codex ? 'codex-hooks.example.json' : 'settings.example.json'), 'utf8');
  const quotedForShell = dir.replace(/[\\"$`]/g, character => `\\${character}`);
  const placeholder = codex ? '$HOME/.codex/hooks' : '$HOME/.claude/hooks';
  const standard = codex ? path.join(home, '.codex', 'hooks') : defaultHooksDir(home);
  const where = dir === standard ? placeholder : JSON.stringify(quotedForShell).slice(1, -1);
  const settings = example.replaceAll(placeholder, () => where).trim();
  if (only) {
    const config = JSON.parse(settings);
    if (codex) {
      const post = config.hooks.PostToolUse[0];
      post.matcher = [post.matcher, ...only.map(name => providers[name].codexMatcher).filter(Boolean)].join('|');
    }
    return JSON.stringify(selectedHooks(config, only, codex), null, 2);
  }
  if (!codex) return settings;
  const enabled = watcherNames.filter(name => {
    const agents = readJsonFile(configPath(name, home))?.agents;
    return Array.isArray(agents) && agents.includes('codex');
  });
  if (!enabled.length) return settings;
  const config = JSON.parse(settings);
  for (const event of ['Stop', 'PostToolUse']) {
    const names = event === 'Stop' ? enabled : enabled.filter(recordsToolUse);
    if (names.length) config.hooks[event][0].hooks[0].command += ' ' + names.join(' ');
  }
  return JSON.stringify(config, null, 2);
}

const copyHooks = ({ agent, dir, files, from, home, only }) => () => recordInstall({ home, agent, dir, only }, () => {
  fs.mkdirSync(path.join(dir, 'wake-engine'), { recursive: true });
  for (const file of files) {
    fs.copyFileSync(path.join(from, file), path.join(dir, file));
  }
});

function installOpencode({ dir, dryRun, home, from, only, profile }) {
  const files = [...hookFiles, ...engineFiles(from), ...hookExamples, ...opencodeFiles];
  const target = path.join(dir, 'providers.json');
  const installed = fs.existsSync(path.join(dir, 'index.js'));
  const copy = copyHooks({ agent: 'opencode', dir, files, from, home, only });
  const result = { dir, files, copied: !dryRun, opencode: true, standard: dir === hooksFolder('opencode', home) };
  if (only) {
    return { ...result, ...installSelected({ target, merge: addProviders(only, installed), dryRun, copy, profile, profileFile: profilePath(home) }) };
  }
  const kept = savedProviders(settingsFile(target).data);
  if (!dryRun) copy();
  return { ...result, target, kept };
}

export function install({ dir, dryRun = false, home = os.homedir(), from = packageDir, codex = false, opencode = false, configFile, only, profile }) {
  if (opencode) return installOpencode({ dir, dryRun, home, from, only, profile });
  const files = [...hookFiles, ...engineFiles(from), ...hookExamples];
  if (codex) files.push(...codexFiles);
  const settings = settingsSnippet(dir, { home, from, codex, only });
  const copy = copyHooks({ agent: codex ? 'codex' : 'claude', dir, files, from, home, only });
  const result = { dir, files, copied: !dryRun, settings, codex };
  if (only) {
    const target = configFile ?? path.join(home, ...(codex ? ['.codex', 'hooks.json'] : ['.claude', 'settings.json']));
    const selected = installSelected({ target, merge: addHooks(JSON.parse(settings).hooks), dryRun, copy, profile, profileFile: profilePath(home) });
    return { ...result, ...selected };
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

function opencodeSteps({ dir, copied, standard }) {
  const steps = ['The plugin needs opencode version 2 (@opencode/cli).'];
  if (!standard) steps.push(`Add ${JSON.stringify(dir)} to "plugins" in opencode.json, because opencode only looks in ${hooksFolder('opencode')} by itself.`);
  if (copied) steps.push('Run `opencode service restart` to load it.');
  return steps;
}

function installReport({ dir, files, copied, settings, target, created, codex, opencode, standard, kept, changed, profile, profileFile, profileChanged }) {
  const lines = [`${copied ? 'Copied' : 'Would copy'} to ${dir}:`, ...files.map(file => `  ${file}`), ''];
  if (codex) {
    const mode = process.env.REPLY_WAITER_CODEX_MODE;
    if (mode) lines.push('Kept REPLY_WAITER_CODEX_MODE=' + (['queue', 'stop', 'block'].includes(mode) ? mode : 'an explicit value') + '.');
    else lines.push('Codex now defaults to queue mode. To restore Stop mode, start Codex with REPLY_WAITER_CODEX_MODE=stop.');
  }
  if (changed !== undefined) {
    if (profile) {
      const verb = profileChanged ? (copied ? 'Set' : 'Would set') : 'Kept';
      lines.push(`${verb} preset "${profile}" in ${profileFile}.`);
    }
    lines.push(changed ? `${copied ? 'Updated' : 'Would update'} ${target}.` : `No ${opencode ? 'provider' : 'hook'} changes for ${target}.`);
    if (opencode) lines.push(...opencodeSteps({ dir, copied, standard }));
    else if (copied) lines.push(codex ? 'In Codex, run /hooks to review and trust the hooks.' : 'Restart Claude Code and check /hooks.');
    lines.push(settings);
  } else if (opencode) {
    lines.push(kept ? `Kept the providers in ${target}: ${kept.join(', ')}.` : 'Every provider is on.', ...opencodeSteps({ dir, copied, standard }));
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
    if (command === 'quiet-report') {
      process.stdout.write(quietReport(stateDir(), args) + '\n');
    } else if (command === 'routing') {
      process.stdout.write(routingReport() + '\n');
    } else if (command === 'doctor') {
      if (args.some(arg => !['--online', '--json'].includes(arg))) throw new Error('usage: reply-waiter doctor [--online] [--json]');
      if (hookExamples.some(name => !fs.existsSync(path.join(packageDir, name)))) throw new Error('This copy lacks the hook examples to check against. Run npx @dylans/reply-waiter@latest doctor instead.');
      const { doctor, doctorText } = await import('./doctor.mjs');
      const report = await doctor({
        from: packageDir, files: [...hookFiles, ...engineFiles(), ...hookExamples], codexFiles, opencodeFiles, online: args.includes('--online'),
        expectedHooks: ({ agent, only }) => settingsSnippet(hooksFolder(agent), { codex: agent !== 'claude', only }),
      });
      process.stdout.write((args.includes('--json') ? JSON.stringify(report, null, 2) : doctorText(report)) + '\n');
      if (!report.ok) process.exitCode = 1;
    } else if (command === 'snooze') {
      process.stdout.write(runSnooze(args) + '\n');
    } else if (command === 'follow') {
      process.stdout.write(follow(args) + '\n');
    } else if (command === 'review' && args[0] === 'explain') {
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
    } else if (command === 'proxy') {
      process.stdout.write(await proxyCommand(args) + '\n');
    } else if (command === 'install') {
      const options = parseInstallArgs(args);
      if (options.proxyLogin && process.platform !== 'darwin') throw new Error('--proxy-login needs macOS.');
      process.stdout.write(installReport(install(options)) + '\n');
      if (options.proxyLogin) process.stdout.write(loginItem(os.homedir(), options.dir, options.dryRun) + '\n');
    } else {
      throw new Error(`${usage}\n${followUsage}\n${reviewUsage}\nusage: reply-waiter review explain <GitHub PR URL>\n${sendUsage}\n${snoozeUsage}`);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
