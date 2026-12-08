#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isMainModule } from '../wake-engine/index.mjs';

export const packages = {
  'reply-waiter': { dir: '.', tagPrefix: 'reply-waiter-v', paths: ['.', ':(exclude)wake-engine/package.json', ':(exclude)wake-engine/CHANGELOG.md'] },
  'wake-engine': { dir: 'wake-engine', tagPrefix: 'wake-engine-v', paths: ['wake-engine'] },
};

const semver = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?$/;

const compareVersions = (a, b) => {
  const [, ...left] = semver.exec(a);
  const [, ...right] = semver.exec(b);
  for (let index = 0; index < 3; index += 1) {
    const difference = Number(left[index]) - Number(right[index]);
    if (difference !== 0) {
      return difference;
    }
  }
  return (left[3] ? 0 : 1) - (right[3] ? 0 : 1);
};

export function nextVersion(current, how) {
  const match = semver.exec(current);
  if (!match) {
    throw new Error(`${current} is not a version`);
  }
  const [major, minor, patch] = match.slice(1, 4).map(Number);
  if (how === 'major') {
    return `${major + 1}.0.0`;
  }
  if (how === 'minor') {
    return `${major}.${minor + 1}.0`;
  }
  if (how === 'patch') {
    return `${major}.${minor}.${patch + 1}`;
  }
  if (!semver.test(how ?? '')) {
    throw new Error('Say patch, minor, major or a version such as 1.2.3');
  }
  if (compareVersions(how, current) < 0) {
    throw new Error(`${how} is lower than the current ${current}`);
  }
  return how;
}

export function packageForTag(tag) {
  for (const [name, pkg] of Object.entries(packages)) {
    if (tag.startsWith(pkg.tagPrefix) && semver.test(tag.slice(pkg.tagPrefix.length))) {
      return { name, dir: pkg.dir, version: tag.slice(pkg.tagPrefix.length) };
    }
  }
  return null;
}

export function changelogWith(changelog, version, date, subjects) {
  const section = [`## ${version} (${date})`, '', ...subjects.map(subject => `- ${subject}`), ''].join('\n');
  const lines = changelog.split('\n');
  const title = lines.findIndex(line => line.startsWith('# '));
  if (title < 0) {
    return `# Changelog\n\n${section}\n${changelog}`.trimEnd().concat('\n');
  }
  const rest = lines.slice(title + 1).join('\n').replace(/^\n+/, '');
  return `${lines.slice(0, title + 1).join('\n')}\n\n${section}\n${rest}`.trimEnd().concat('\n');
}

export function notesFor(changelog, version) {
  const lines = changelog.split('\n');
  const start = lines.findIndex(line => line.startsWith(`## ${version} `) || line === `## ${version}`);
  if (start < 0) {
    return null;
  }
  const end = lines.findIndex((line, index) => index > start && line.startsWith('## '));
  return lines
    .slice(start + 1, end < 0 ? undefined : end)
    .join('\n')
    .trim();
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const lastTag = (cwd, prefix) => git(cwd, ['tag', '--list', `${prefix}*`, '--sort=-v:refname']).split('\n').filter(Boolean)[0] ?? null;

export function commitsSince(cwd, name) {
  const pkg = packages[name];
  const tag = lastTag(cwd, pkg.tagPrefix);
  const log = git(cwd, ['log', '--no-merges', '--format=%h%x09%s', ...(tag ? [`${tag}..HEAD`] : ['HEAD']), '--', ...pkg.paths]);
  return {
    tag,
    subjects: log
      .split('\n')
      .filter(Boolean)
      .map(line => line.split('\t'))
      .map(([sha, subject]) => `${subject} (${sha})`),
  };
}

const readPackage = file => JSON.parse(fs.readFileSync(file, 'utf8'));

export function release({ cwd, name, how, date = new Date().toISOString().slice(0, 10), dryRun = false }) {
  const pkg = packages[name];
  if (!pkg) {
    throw new Error(`Unknown package ${name}. Use one of ${Object.keys(packages).join(', ')}`);
  }
  const root = git(cwd, ['rev-parse', '--show-toplevel']);
  const manifestFile = path.join(root, pkg.dir, 'package.json');
  const changelogFile = path.join(root, pkg.dir, 'CHANGELOG.md');
  const relative = file => path.relative(root, file);
  if (git(root, ['status', '--porcelain', '--', relative(manifestFile), relative(changelogFile)]) || git(root, ['diff', '--cached', '--name-only'])) {
    throw new Error(`Commit or stash your changes first: staged files, or changes to ${relative(manifestFile)} or ${relative(changelogFile)}`);
  }
  const manifest = readPackage(manifestFile);
  const version = nextVersion(manifest.version, how);
  const tag = `${pkg.tagPrefix}${version}`;
  if (git(root, ['tag', '--list', tag])) {
    throw new Error(`${tag} already exists`);
  }
  const { tag: previous, subjects } = commitsSince(root, name);
  if (subjects.length === 0) {
    throw new Error(`Nothing to release for ${name} since ${previous}`);
  }
  const changelog = fs.existsSync(changelogFile) ? fs.readFileSync(changelogFile, 'utf8') : '# Changelog\n';
  const plan = { name: manifest.name, version, tag, previous, subjects };
  if (dryRun) {
    return plan;
  }
  fs.writeFileSync(manifestFile, `${JSON.stringify({ ...manifest, version }, null, 2)}\n`);
  fs.writeFileSync(changelogFile, changelogWith(changelog, version, date, subjects));
  git(root, ['add', relative(manifestFile), relative(changelogFile)]);
  git(root, ['commit', '-m', `Release ${manifest.name} ${version}`]);
  git(root, ['tag', '-a', tag, '-m', `${manifest.name} ${version}`]);
  return plan;
}

export function releaseTarget(cwd, tag) {
  const found = packageForTag(tag);
  if (!found) {
    throw new Error(`${tag} is not a release tag such as reply-waiter-v1.2.3 or wake-engine-v1.2.3`);
  }
  const manifest = readPackage(path.join(cwd, found.dir, 'package.json'));
  if (manifest.version !== found.version) {
    throw new Error(`${tag} says ${found.version} but ${path.join(found.dir, 'package.json')} says ${manifest.version}`);
  }
  return { ...found, npmName: manifest.name };
}

const usage = [
  'usage:',
  '  node scripts/release.mjs <reply-waiter|wake-engine> <patch|minor|major|x.y.z> [--dry-run]',
  '  node scripts/release.mjs target <tag>',
  '  node scripts/release.mjs notes <tag>',
].join('\n');

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2).filter(arg => arg !== '--dry-run');
  const dryRun = process.argv.includes('--dry-run');
  const cwd = process.cwd();
  try {
    if (args[0] === 'target' && args[1]) {
      const target = releaseTarget(cwd, args[1]);
      process.stdout.write(`dir=${target.dir}\nname=${target.npmName}\nversion=${target.version}\n`);
    } else if (args[0] === 'notes' && args[1]) {
      const target = releaseTarget(cwd, args[1]);
      const notes = notesFor(fs.readFileSync(path.join(cwd, target.dir, 'CHANGELOG.md'), 'utf8'), target.version);
      if (!notes) {
        throw new Error(`No CHANGELOG.md section for ${target.version}`);
      }
      process.stdout.write(`${notes}\n`);
    } else if (args.length === 2) {
      const plan = release({ cwd, name: args[0], how: args[1], dryRun });
      process.stdout.write(
        [
          `${dryRun ? 'Would release' : 'Released'} ${plan.name} ${plan.version} as tag ${plan.tag}${plan.previous ? `, after ${plan.previous}` : ''}:`,
          ...plan.subjects.map(subject => `- ${subject}`),
          ...(dryRun ? [] : ['', `Nothing was pushed. To publish: git push origin HEAD ${plan.tag}`]),
        ].join('\n') + '\n',
      );
    } else {
      throw new Error(usage);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
