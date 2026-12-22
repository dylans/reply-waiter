import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defineSettings } from '../scripts/watcher-schema.mjs';
import { readConfig as github } from '../github-watcher.mjs';
import { readConfig as gitlab } from '../gitlab-watcher.mjs';

const root = path.resolve(import.meta.dirname, '..');
function scratch(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watcher-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function generate(cwd, ...args) {
  return spawnSync(process.execPath, ['scripts/watcher-config.mjs', ...args], { cwd, encoding: 'utf8' });
}

test('watcher defaults, examples and README match the schema', () => {
  const result = generate(root, '--check');
  assert.equal(result.status, 0, result.stderr);
});

test('check reports all stale files without changing them and generation restores parity', t => {
  const workspace = scratch(t);
  const dir = path.join(workspace, 'packages', 'reply-waiter');
  for (const name of ['scripts', 'presets.mjs', 'wake-engine']) {
    fs.cpSync(path.join(root, name), path.join(dir, name), { recursive: true });
  }
  const readme = path.join(dir, 'README.md');
  const outer = path.join(workspace, 'README.md');
  const section = key => '<!-- ' + key + ' -->\nstale\n<!-- /' + key + ' -->';
  const stale = ['Before', ...['watcher-settings', 'install-options', 'role-presets'].map(section), 'After', ''].join('\n');
  fs.writeFileSync(readme, stale);
  fs.writeFileSync(outer, section('install-options'));
  const check = generate(dir, '--check');
  assert.equal(check.status, 1);
  for (const name of ['README.md', '../../README.md', 'github.example.json', 'gitlab.example.json', 'watcher-defaults.mjs']) {
    assert.ok(check.stderr.includes(name));
  }
  assert.equal(fs.readFileSync(readme, 'utf8'), stale);
  assert.equal(fs.readFileSync(outer, 'utf8'), section('install-options'));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['README.md', 'presets.mjs', 'scripts', 'wake-engine']);
  assert.equal(generate(dir).status, 0);
  assert.match(fs.readFileSync(readme, 'utf8'), /^Before\n[^]*\nAfter\n$/);
  for (const file of [readme, outer]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.match(text, /Provider .*What wakes a session .*Claude Code .*Codex/);
    assert.match(text, /`google` .*Gmail.*Calendar.*Docs.*Sheets.*Slides/);
    assert.match(text, /`sentry` .*GlitchTip/);
    assert.match(text, /--only errors.*`sentry`/);
    assert.match(text, /--only replies.*slack.*linear.*microsoft/);
    assert.match(text, /--only reviews.*github.*gitlab/);
    assert.match(text, /--profile product.*granola/);
    assert.doesNotMatch(text, /stale/);
  }
  assert.equal(generate(dir, '--check').status, 0);
});

test('schema rejects duplicate keys and overrides for unsupported hosts', () => {
  const entry = ['sample', ['github'], 'number', 1, 'Sample'];
  assert.throws(() => defineSettings([entry, entry]), /Duplicate setting/);
  assert.throws(() => defineSettings([[...entry, { overrides: { gitlab: { default: 2 } } }]]), /Unsupported override/);
});

test('profile fallback preserves absent reviewer limits, explicit limits and strict switches', t => {
  const file = path.join(scratch(t), 'github.json');
  const profile = { repos: ['org/profile'] };
  const first = github(file, profile);
  assert.deepEqual(first.repos, profile.repos);
  assert.equal(first.readyReviewerMax, undefined);
  assert.equal(first.readyReviewerGraceSeconds, undefined);
  assert.equal(first.reviewRules, undefined);
  assert.equal(first.pollSeconds, 300);
  assert.equal(first.reviewClaimHours, 4);
  first.ignoreAuthors.push('sample');
  first.folders.sample = 'org/example';
  fs.writeFileSync(file, JSON.stringify({ repos: ['org/example'], readyReviewerMax: { blocking: 0 },
    readyReviewerGraceSeconds: 0, watchReviewCI: 'true', watchReviewQueue: false, watchReady: true }));
  const next = github(file, profile);
  assert.deepEqual(next.repos, ['org/example']);
  assert.deepEqual(next.ignoreAuthors, []);
  assert.deepEqual(next.folders, {});
  assert.deepEqual(next.readyReviewerMax, { blocking: 0 });
  assert.equal(next.readyReviewerGraceSeconds, 0);
  assert.equal(next.watchReviewCI, false);
  assert.equal(next.watchReviewQueue, false);
  assert.equal(next.watchReady, true);
});

test('GitLab applies its own interval, normalizes authors and defaults missing event kinds to enabled', t => {
  const file = path.join(scratch(t), 'gitlab.json');
  fs.writeFileSync(file, JSON.stringify({ projects: [{ project: 'org/app', folder: '~/app' }],
    events: { opened: false }, ignoreAuthors: ['Example'], watchReady: 1 }));
  const config = gitlab(file, '/home/example');
  assert.equal(config.pollSeconds, 120);
  assert.equal(config.watchReady, false);
  assert.deepEqual(config.ignoreAuthors, ['example']);
  assert.equal(config.projects[0].folder, '/home/example/app');
  assert.deepEqual(config.events, { opened: false, ready: true, issue: true, comment: true, review: true, pipeline: true });
});

test('both watchers default retryCommands to agent and accept only agent or user', t => {
  const file = path.join(scratch(t), 'settings.json');
  for (const retryCommands of [undefined, 'agent', 'user', 'other', true]) {
    fs.writeFileSync(file, JSON.stringify({ repos: ['org/app'], projects: [{ project: 'org/app', folder: '~/app' }], retryCommands }));
    for (const read of [github, gitlab]) {
      assert.equal(read(file).retryCommands, retryCommands === 'user' ? 'user' : 'agent');
    }
  }
});

test('automatic retries default to off and partial settings inherit the shared cap', t => {
  const file = path.join(scratch(t), 'settings.json');
  const settings = { repos: ['org/app'], projects: [{ project: 'org/app', folder: '~/app' }] };
  for (const read of [github, gitlab]) {
    fs.writeFileSync(file, JSON.stringify(settings));
    assert.deepEqual(read(file).autoRerun, { cancelledDuplicates: false, flakyJobs: [], maxPerHead: 1 });
    fs.writeFileSync(file, JSON.stringify({ ...settings, autoRerun: { flakyJobs: ['Unit *'] } }));
    assert.deepEqual(read(file).autoRerun, { cancelledDuplicates: false, flakyJobs: ['Unit *'], maxPerHead: 1 });
  }
});

test('shared review switches require an explicit true on both hosts and reviewer defaults are isolated', t => {
  const file = path.join(scratch(t), 'settings.json');
  const keys = ['watchReviewCI', 'flagCancelledRuns', 'holdReviewRequests', 'showCommitSubjects', 'watchReady'];
  const settings = { repos: ['org/app'], projects: [{ project: 'org/app', folder: '~/app' }] };
  for (const value of [undefined, 'true', 1, false, true]) {
    const switches = Object.fromEntries(keys.map(key => [key, value]));
    fs.writeFileSync(file, JSON.stringify({ ...settings, ...switches }));
    for (const read of [github, gitlab]) {
      const config = read(file);
      for (const key of keys) assert.equal(config[key], value === true, key);
      assert.deepEqual(config.ignoreReviewers, []);
      config.ignoreReviewers.push('review-bot');
    }
  }
  fs.writeFileSync(file, JSON.stringify({ ...settings, ignoreReviewers: ['sample'] }));
  for (const read of [github, gitlab]) assert.deepEqual(read(file).ignoreReviewers, ['sample']);
});
