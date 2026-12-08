import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changelogWith, nextVersion, notesFor, packageForTag, release, releaseTarget } from '../scripts/release.mjs';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(repoDir, 'scripts', 'release.mjs');

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
};

const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8' }).trim();

const write = (cwd, file, text) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), text);
};

const commit = (cwd, file, text, subject) => {
  write(cwd, file, text);
  git(cwd, 'add', file);
  git(cwd, 'commit', '-q', '-m', subject);
};

const fixtureRepo = () => {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-release-')));
  git(cwd, 'init', '-q');
  write(cwd, 'package.json', `${JSON.stringify({ name: 'reply-waiter', version: '0.1.0' }, null, 2)}\n`);
  write(cwd, 'CHANGELOG.md', '# Changelog\n');
  write(cwd, 'wake-engine/package.json', `${JSON.stringify({ name: 'wake-engine-fixture', version: '0.1.0' }, null, 2)}\n`);
  write(cwd, 'wake-engine/CHANGELOG.md', '# Changelog\n');
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', 'Start');
  return cwd;
};

const withGitIdentity = async work => {
  const saved = Object.fromEntries(Object.keys(gitEnv).filter(key => key.startsWith('GIT_')).map(key => [key, process.env[key]]));
  Object.assign(process.env, gitEnv);
  try {
    return await work();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};

test('versions bump by part or move to a named version, never backwards', () => {
  assert.equal(nextVersion('0.1.9', 'patch'), '0.1.10');
  assert.equal(nextVersion('0.1.9', 'minor'), '0.2.0');
  assert.equal(nextVersion('0.1.9', 'major'), '1.0.0');
  assert.equal(nextVersion('0.1.0', '0.1.0'), '0.1.0');
  assert.equal(nextVersion('0.1.0', '1.0.0-rc.1'), '1.0.0-rc.1');
  assert.throws(() => nextVersion('0.2.0', '0.1.5'), /lower/);
  assert.throws(() => nextVersion('0.2.0', 'next'), /patch, minor, major/);
});

test('a tag names its package and version', () => {
  assert.deepEqual(packageForTag('wake-engine-v0.3.1'), { name: 'wake-engine', dir: 'wake-engine', version: '0.3.1' });
  assert.deepEqual(packageForTag('reply-waiter-v1.0.0'), { name: 'reply-waiter', dir: '.', version: '1.0.0' });
  assert.equal(packageForTag('v1.0.0'), null);
  assert.equal(packageForTag('wake-engine-vnext'), null);
});

test('the changelog gets the newest section under its title, and the notes are that section', () => {
  const once = changelogWith('# Changelog\n', '0.2.0', '2026-12-08', ['First (abc1234)']);
  const twice = changelogWith(once, '0.3.0', '2026-12-09', ['Second (def5678)', 'Third (0123456)']);
  assert.equal(twice, '# Changelog\n\n## 0.3.0 (2026-12-09)\n\n- Second (def5678)\n- Third (0123456)\n\n## 0.2.0 (2026-12-08)\n\n- First (abc1234)\n');
  assert.equal(notesFor(twice, '0.2.0'), '- First (abc1234)');
  assert.equal(notesFor(twice, '0.3.0'), '- Second (def5678)\n- Third (0123456)');
  assert.equal(notesFor(twice, '9.9.9'), null);
});

test("a release bumps one package, lists only that package's commits since its last tag, commits and tags locally", async () => {
  const cwd = fixtureRepo();
  commit(cwd, 'wake-engine/lock.mjs', 'export {};\n', 'Engine: a lock');
  commit(cwd, 'hook.mjs', 'export {};\n', 'Hook: a waiter');
  await withGitIdentity(() => release({ cwd, name: 'wake-engine', how: 'minor', date: '2026-12-08' }));
  assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'wake-engine/package.json'), 'utf8')).version, '0.2.0');
  const engineLog = fs.readFileSync(path.join(cwd, 'wake-engine/CHANGELOG.md'), 'utf8');
  assert.match(engineLog, /## 0\.2\.0 \(2026-12-08\)\n\n- Engine: a lock \([0-9a-f]+\)\n/);
  assert.doesNotMatch(engineLog, /Hook: a waiter/);
  assert.equal(git(cwd, 'tag', '--list'), 'wake-engine-v0.2.0');
  assert.equal(git(cwd, 'log', '-1', '--format=%s'), 'Release wake-engine-fixture 0.2.0');
  assert.equal(git(cwd, 'status', '--porcelain'), '');
  await assert.rejects(withGitIdentity(async () => release({ cwd, name: 'wake-engine', how: 'patch' })), /Nothing to release for wake-engine since wake-engine-v0\.2\.0/);

  commit(cwd, 'hook.mjs', 'export const x = 1;\n', 'Hook: answers faster');
  await withGitIdentity(() => release({ cwd, name: 'reply-waiter', how: 'patch', date: '2026-12-09' }));
  const rootLog = fs.readFileSync(path.join(cwd, 'CHANGELOG.md'), 'utf8');
  assert.match(rootLog, /- Hook: answers faster/);
  assert.match(rootLog, /- Engine: a lock/);
  assert.doesNotMatch(rootLog, /Release /);
  assert.deepEqual(git(cwd, 'tag', '--list').split('\n').sort(), ['reply-waiter-v0.1.1', 'wake-engine-v0.2.0']);
});

test('a dry run writes nothing, and a release refuses an existing tag or uncommitted package files', async () => {
  const cwd = fixtureRepo();
  commit(cwd, 'wake-engine/state.mjs', 'export {};\n', 'Engine: state');
  const plan = await withGitIdentity(() => release({ cwd, name: 'wake-engine', how: 'patch', dryRun: true }));
  assert.equal(plan.tag, 'wake-engine-v0.1.1');
  assert.equal(git(cwd, 'tag', '--list'), '');
  assert.equal(git(cwd, 'status', '--porcelain'), '');
  git(cwd, 'tag', 'wake-engine-v0.1.1');
  await assert.rejects(withGitIdentity(async () => release({ cwd, name: 'wake-engine', how: 'patch' })), /already exists/);
  write(cwd, 'wake-engine/CHANGELOG.md', '# Changelog\n\nhand edit\n');
  await assert.rejects(withGitIdentity(async () => release({ cwd, name: 'wake-engine', how: 'minor' })), /Commit or stash/);
});

test('the workflow helpers check the tag against package.json and print the notes', () => {
  const cwd = fixtureRepo();
  write(cwd, 'wake-engine/CHANGELOG.md', changelogWith('# Changelog\n', '0.1.0', '2026-12-08', ['Engine: first (abc1234)']));
  assert.deepEqual(releaseTarget(cwd, 'wake-engine-v0.1.0'), { name: 'wake-engine', dir: 'wake-engine', version: '0.1.0', npmName: 'wake-engine-fixture' });
  assert.throws(() => releaseTarget(cwd, 'wake-engine-v0.2.0'), /says 0\.2\.0 but/);
  assert.equal(execFileSync(process.execPath, [scriptPath, 'target', 'wake-engine-v0.1.0'], { cwd, encoding: 'utf8' }), 'dir=wake-engine\nname=wake-engine-fixture\nversion=0.1.0\n');
  assert.equal(execFileSync(process.execPath, [scriptPath, 'notes', 'wake-engine-v0.1.0'], { cwd, encoding: 'utf8' }), '- Engine: first (abc1234)\n');
});
