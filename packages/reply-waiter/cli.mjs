#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './wake-engine/index.mjs';
import { reviewUsage, runReview } from './review-claims.mjs';
import { openAttachment, peerAddress, runSend, sendUsage } from './peer-messages.mjs';

const packageDir = path.dirname(fileURLToPath(import.meta.url));

export const hookFiles = ['reply-waiter.mjs', 'thread-routing.mjs', 'error-report.mjs', 'github-watcher.mjs', 'watcher-defaults.mjs', 'merge-queue.mjs', 'github-routing.mjs', 'review-policy.mjs', 'review-claims.mjs', 'review-poll.mjs', 'presets.mjs', 'granola-watcher.mjs', 'slack-watcher.mjs', 'sentry-watcher.mjs', 'gitlab-watcher.mjs', 'gitlab-review.mjs', 'gitlab-fetch.mjs', 'google-sign-in.mjs', 'deploy-watcher.mjs', 'deploy-commands.mjs', 'deploy-providers.mjs', 'atlassian.mjs', 'drive-comments.mjs', 'discord-source.mjs', 'microsoft-graph.mjs', 'microsoft-sign-in.mjs', 'amadan-source.mjs', 'peer-messages.mjs'];

export const usage = 'usage: reply-waiter install [--dir <path>] [--dry-run]';

export const defaultHooksDir = (home = os.homedir()) => path.join(home, '.claude', 'hooks');

export const engineFiles = (from = packageDir) =>
  fs
    .readdirSync(path.join(from, 'wake-engine'))
    .filter(name => name.endsWith('.mjs'))
    .sort()
    .map(name => path.join('wake-engine', name));

export function parseInstallArgs(args, home = os.homedir()) {
  let dir = defaultHooksDir(home);
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--dry-run') {
      dryRun = true;
    } else if (args[index] === '--dir' && args[index + 1]) {
      dir = path.resolve(args[index + 1]);
      index += 1;
    } else {
      throw new Error(usage);
    }
  }
  return { dir, dryRun };
}

export function settingsSnippet(dir, { home = os.homedir(), from = packageDir } = {}) {
  const example = fs.readFileSync(path.join(from, 'settings.example.json'), 'utf8');
  const quotedForShell = dir.replace(/[\\"$`]/g, character => `\\${character}`);
  const where = dir === defaultHooksDir(home) ? '$HOME/.claude/hooks' : JSON.stringify(quotedForShell).slice(1, -1);
  return example.replaceAll('$HOME/.claude/hooks', where).trim();
}

export function install({ dir, dryRun = false, home = os.homedir(), from = packageDir }) {
  const files = [...hookFiles, ...engineFiles(from)];
  if (!dryRun) {
    fs.mkdirSync(path.join(dir, 'wake-engine'), { recursive: true });
    for (const file of files) {
      fs.copyFileSync(path.join(from, file), path.join(dir, file));
    }
  }
  return { dir, files, copied: !dryRun, settings: settingsSnippet(dir, { home, from }) };
}

export const installReport = ({ dir, files, copied, settings }) =>
  [
    `${copied ? 'Copied' : 'Would copy'} to ${dir}:`,
    ...files.map(file => `  ${file}`),
    '',
    'Merge the hooks below into ~/.claude/settings.json yourself, then restart Claude Code. This installer never edits your settings.',
    settings,
  ].join('\n');

export const githubUser = (file = process.env.REPLY_WAITER_GITHUB_CONFIG ?? path.join(os.homedir(), '.config', 'reply-waiter', 'github.json')) => {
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
