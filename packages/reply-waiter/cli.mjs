#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordsToolUse, watcherNames, watches } from './watcher-runtime.mjs';
import { isMainModule } from './wake-engine/index.mjs';
import { reviewUsage, runReview } from './review-claims.mjs';
import { openAttachment, peerAddress, runSend, sendUsage } from './peer-messages.mjs';

const packageDir = path.dirname(fileURLToPath(import.meta.url));

export const hookFiles = ['reply-waiter.mjs', 'thread-routing.mjs', 'hook-input.mjs', 'watcher-runtime.mjs', 'watcher-ownership.mjs', 'error-report.mjs', 'github-watcher.mjs', 'github-adapter.mjs', 'github-tabs.mjs', 'github-threads.mjs', 'watcher-defaults.mjs', 'merge-queue.mjs', 'github-routing.mjs', 'review-policy.mjs', 'review-claims.mjs', 'review-poll.mjs', 'review-features.mjs', 'review-ci.mjs', 'review-cancellations.mjs', 'review-holds.mjs', 'review-commits.mjs', 'review-readiness.mjs', 'presets.mjs', 'granola-watcher.mjs', 'slack-watcher.mjs', 'sentry-watcher.mjs', 'gitlab-watcher.mjs', 'gitlab-adapter.mjs', 'gitlab-issues.mjs', 'gitlab-review.mjs', 'gitlab-fetch.mjs', 'google-sign-in.mjs', 'deploy-watcher.mjs', 'deploy-commands.mjs', 'deploy-providers.mjs', 'atlassian.mjs', 'drive-comments.mjs', 'discord-source.mjs', 'microsoft-graph.mjs', 'microsoft-sign-in.mjs', 'amadan-source.mjs', 'amadan-adapter.mjs', 'amadan-landings.mjs', 'amadan-handoff.mjs', 'amadan-assignments.mjs', 'amadan-dependencies.mjs', 'peer-messages.mjs'];

const usage = 'usage: reply-waiter install [--codex] [--dir <path>] [--dry-run]';

export const defaultHooksDir = (home = os.homedir()) => path.join(home, '.claude', 'hooks');

const engineFiles = (from = packageDir) =>
  fs
    .readdirSync(path.join(from, 'wake-engine'))
    .filter(name => name.endsWith('.mjs'))
    .sort()
    .map(name => path.join('wake-engine', name));

export function parseInstallArgs(args, home = os.homedir()) {
  let dir;
  let codex = false;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--codex') {
      codex = true;
    } else if (args[index] === '--dry-run') {
      dryRun = true;
    } else if (args[index] === '--dir' && args[index + 1] && !args[index + 1].startsWith('--')) {
      dir = path.resolve(args[index + 1]);
      index += 1;
    } else {
      throw new Error(usage);
    }
  }
  if (!codex) return { dir: dir ?? defaultHooksDir(home), dryRun };
  const root = path.resolve(process.env.CODEX_HOME || path.join(home, '.codex'));
  return { dir: dir ?? path.join(root, 'hooks'), dryRun, codex: true, configFile: path.join(root, 'hooks.json') };
}

export function settingsSnippet(dir, { home = os.homedir(), from = packageDir, codex = false } = {}) {
  const example = fs.readFileSync(path.join(from, codex ? 'codex-hooks.example.json' : 'settings.example.json'), 'utf8');
  const quotedForShell = dir.replace(/[\\"$`]/g, character => `\\${character}`);
  const placeholder = codex ? '$HOME/.codex/hooks' : '$HOME/.claude/hooks';
  const standard = codex ? path.join(home, '.codex', 'hooks') : defaultHooksDir(home);
  const where = dir === standard ? placeholder : JSON.stringify(quotedForShell).slice(1, -1);
  const settings = example.replaceAll(placeholder, () => where).trim();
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

export function install({ dir, dryRun = false, home = os.homedir(), from = packageDir, codex = false, configFile }) {
  const files = [...hookFiles, ...engineFiles(from)];
  if (codex) files.push('codex-reply-waiter.mjs', 'codex-watchers.mjs');
  const settings = settingsSnippet(dir, { home, from, codex });
  if (!dryRun) {
    fs.mkdirSync(path.join(dir, 'wake-engine'), { recursive: true });
    for (const file of files) {
      fs.copyFileSync(path.join(from, file), path.join(dir, file));
    }
  }
  const result = { dir, files, copied: !dryRun, settings };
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

function installReport({ dir, files, copied, settings, target, created }) {
  const lines = [`${copied ? 'Copied' : 'Would copy'} to ${dir}:`, ...files.map(file => `  ${file}`), ''];
  if (!target) {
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
