#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainModule } from './wake-engine/index.mjs';
import { reviewUsage, runReview } from './review-claims.mjs';
import { openAttachment, peerAddress, runSend, sendUsage } from './peer-messages.mjs';

const packageDir = path.dirname(fileURLToPath(import.meta.url));

export const hookFiles = ['reply-waiter.mjs', 'thread-routing.mjs', 'hook-input.mjs', 'watcher-runtime.mjs', 'error-report.mjs', 'github-watcher.mjs', 'github-adapter.mjs', 'github-tabs.mjs', 'github-threads.mjs', 'watcher-defaults.mjs', 'merge-queue.mjs', 'github-routing.mjs', 'review-policy.mjs', 'review-claims.mjs', 'review-poll.mjs', 'review-features.mjs', 'review-ci.mjs', 'review-cancellations.mjs', 'review-holds.mjs', 'review-commits.mjs', 'review-readiness.mjs', 'presets.mjs', 'granola-watcher.mjs', 'slack-watcher.mjs', 'sentry-watcher.mjs', 'gitlab-watcher.mjs', 'gitlab-adapter.mjs', 'gitlab-issues.mjs', 'gitlab-review.mjs', 'gitlab-fetch.mjs', 'google-sign-in.mjs', 'deploy-watcher.mjs', 'deploy-commands.mjs', 'deploy-providers.mjs', 'atlassian.mjs', 'drive-comments.mjs', 'discord-source.mjs', 'microsoft-graph.mjs', 'microsoft-sign-in.mjs', 'amadan-source.mjs', 'amadan-adapter.mjs', 'amadan-landings.mjs', 'amadan-handoff.mjs', 'amadan-assignments.mjs', 'amadan-dependencies.mjs', 'peer-messages.mjs'];

const usage = 'usage: reply-waiter install [--codex | --gemini] [--dir <path>] [--dry-run]';

const profiles = {
  codex: { settings: 'hooks.json', next: 'In Codex, run /hooks to review and trust the hooks.' },
  gemini: { settings: 'settings.json', next: 'Restart Gemini CLI to load the hooks. Trust settings are unchanged.' },
};

export const defaultHooksDir = (home = os.homedir()) => path.join(home, '.claude', 'hooks');

const engineFiles = (from = packageDir) =>
  fs
    .readdirSync(path.join(from, 'wake-engine'))
    .filter(name => name.endsWith('.mjs'))
    .sort()
    .map(name => path.join('wake-engine', name));

export function parseInstallArgs(args, home = os.homedir()) {
  let dir;
  let tool;
  let dryRun = false;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--codex' || args[index] === '--gemini') {
      if (tool && args[index] !== '--' + tool) throw new Error(usage);
      tool = args[index].slice(2);
    } else if (args[index] === '--dry-run') {
      dryRun = true;
    } else if (args[index] === '--dir' && args[index + 1] && !args[index + 1].startsWith('--')) {
      dir = path.resolve(args[index + 1]);
      index += 1;
    } else {
      throw new Error(usage);
    }
  }
  if (!tool) return { dir: dir ?? defaultHooksDir(home), dryRun };
  const root = path.resolve((tool === 'codex' && process.env.CODEX_HOME) || path.join(home, '.' + tool));
  return { dir: dir ?? path.join(root, 'hooks'), dryRun, [tool]: true, configFile: path.join(root, profiles[tool].settings) };
}

const toolFor = options => options.gemini ? 'gemini' : options.codex ? 'codex' : 'claude';

export function settingsSnippet(dir, options = {}) {
  const { home = os.homedir(), from = packageDir } = options;
  const tool = toolFor(options);
  const example = fs.readFileSync(path.join(from, tool === 'claude' ? 'settings.example.json' : tool + '-hooks.example.json'), 'utf8');
  const quotedForShell = dir.replace(/[\\"$`]/g, character => `\\${character}`);
  const placeholder = `$HOME/.${tool}/hooks`;
  const standard = path.join(home, '.' + tool, 'hooks');
  const where = dir === standard ? placeholder : JSON.stringify(quotedForShell).slice(1, -1);
  return example.replaceAll(placeholder, () => where).trim();
}

export function install(options) {
  const { dir, dryRun = false, home = os.homedir(), from = packageDir, configFile } = options;
  const tool = toolFor(options);
  const files = [...hookFiles, ...engineFiles(from)];
  if (profiles[tool]) files.push(tool + '-reply-waiter.mjs');
  const settings = settingsSnippet(dir, options);
  if (!dryRun) {
    fs.mkdirSync(path.join(dir, 'wake-engine'), { recursive: true });
    for (const file of files) {
      fs.copyFileSync(path.join(from, file), path.join(dir, file));
    }
  }
  const result = { dir, files, copied: !dryRun, settings };
  if (!profiles[tool]) return result;
  const target = configFile ?? path.join(home, '.' + tool, profiles[tool].settings);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    try {
      fs.writeFileSync(target, settings + '\n', { flag: 'wx', mode: 0o600 });
      return { ...result, tool, target, created: true };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  return { ...result, tool, target, created: false };
}

function installReport({ dir, files, copied, settings, tool, target, created }) {
  const lines = [`${copied ? 'Copied' : 'Would copy'} to ${dir}:`, ...files.map(file => `  ${file}`), ''];
  if (!target) {
    lines.push('Merge the hooks below into ~/.claude/settings.json yourself, then restart Claude Code. This installer never edits your settings.', settings);
  } else {
    if (created) lines.push(`Created ${target}.`);
    else if (!copied && !fs.existsSync(target)) lines.push(`Would create ${target}.`, settings);
    else lines.push(`Kept ${target} unchanged. Merge any missing entries into its hooks object.`, settings);
    lines.push(profiles[tool].next);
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
