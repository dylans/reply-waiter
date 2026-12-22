import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootDir = path.resolve(packageDir, '..', '..');
const readJson = file => JSON.parse(fs.readFileSync(path.join(rootDir, file), 'utf8'));
const packageNames = ['@dylans/reply-waiter', '@dylans/agent-wake-engine'];

test('the repository root is a private workspace whose workspaces are exactly the two packages', () => {
  const root = readJson('package.json');
  assert.equal(root.private, true);
  assert.deepEqual(
    root.workspaces.map(dir => readJson(path.join(dir, 'package.json')).name),
    packageNames,
  );
  assert.deepEqual(Object.keys(root.dependencies ?? {}), []);
  assert.deepEqual(Object.keys(root.devDependencies), ['@changesets/cli']);
  for (const dir of root.workspaces) {
    const manifest = readJson(path.join(dir, 'package.json'));
    assert.equal(manifest.dependencies, undefined, `${manifest.name} has no runtime dependencies`);
    assert.equal(manifest.publishConfig?.access, 'public', `${manifest.name} publishes publicly`);
    assert.equal(manifest.repository.directory, dir, `${manifest.name} names its folder for provenance`);
  }
});

test('changesets releases both packages from master, publicly, and ignores neither', () => {
  const config = readJson('.changeset/config.json');
  assert.equal(config.baseBranch, 'master');
  assert.equal(config.access, 'public');
  assert.equal(config.commit, false);
  assert.equal(config.changelog, '@changesets/cli/changelog');
  for (const name of packageNames) {
    assert.ok(!(config.ignore ?? []).includes(name), `${name} is not ignored`);
  }
});

test('the release workflow is hardened and tests before it can publish', () => {
  const workflow = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(workflow, /^on:\n {2}push:\n {4}branches:\n {6}- master\n/m);
  assert.match(workflow, /^permissions: \{\}$/m);
  assert.match(workflow, /^ {4}permissions:\n {6}contents: write\n {6}pull-requests: write\n {6}id-token: write\n/m);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /npm i -g npm@11\.\d+\.\d+\n/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN|_authToken/);
  assert.match(workflow, /NPM_CONFIG_PROVENANCE: true/);
  const test = workflow.indexOf('run: npm test');
  const pullRequest = workflow.indexOf('uses: changesets/action@');
  const publish = workflow.indexOf('npx changeset publish');
  assert.ok(test > 0 && test < pullRequest && pullRequest < publish, 'tests, then the release PR, then publish');
  assert.match(workflow, /if: steps\.changesets\.outputs\['has-changesets'\] == 'false'/);
});

test('every pull request runs the tests read-only on the oldest supported Node and on the one the release uses', () => {
  const ci = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'ci.yml'), 'utf8');
  const release = fs.readFileSync(path.join(rootDir, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(ci, /^on:\n {2}pull_request:\n/m);
  assert.match(ci, /^permissions:\n {2}contents: read\n/m);
  assert.match(ci, /persist-credentials: false/);
  assert.match(ci, /run: npm test/);
  const matrix = /node: \[([^\]]+)\]/.exec(ci)[1].split(',').map(version => Number(version.trim()));
  const floors = [readJson('package.json'), ...readJson('package.json').workspaces.map(dir => readJson(path.join(dir, 'package.json')))].map(
    manifest => Number(/^>=(\d+)$/.exec(manifest.engines.node)[1]),
  );
  assert.equal(new Set(floors).size, 1, 'every package promises the same Node floor');
  assert.ok(matrix.includes(floors[0]), `the PR check tests the Node ${floors[0]} floor`);
  assert.ok(matrix.includes(Number(/node-version: (\d+)/.exec(release)[1])), 'the PR check tests the release Node');
});
