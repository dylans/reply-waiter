import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const scan = (dir = root) => spawnSync(process.execPath, [
  '--experimental-vm-modules', '--no-warnings', 'scripts/unused-exports.mjs', dir,
], { cwd: root, encoding: 'utf8' });

test('every reply-waiter export has a consumer', () => {
  const result = scan();
  assert.equal(result.status, 0, result.stderr);
});

test('the export check reports symbols by module without executing CLI commands or hooks', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-exports-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, ...lines) => fs.writeFileSync(path.join(dir, name + '.mjs'), lines.join('\n'));
  fs.mkdirSync(path.join(dir, 'test'));
  write('cli', "throw new Error('must not run');", "export { run as start } from './hook.mjs';");
  write('hook', 'export async function run() {}', 'export const used = 1, unused = 2;', 'export default function () {}');
  write('other', 'export const used = 1;', 'export class Feature {}');
  write('test/example',
    "import { start as main } from '../cli.mjs';",
    "import * as other from '../other.mjs';",
    'new other.Feature();',
    "const { used: value } = await import('../hook.mjs');",
    "// import { unused } from '../hook.mjs';",
  );
  const broken = scan(dir);
  assert.equal(broken.status, 1);
  assert.deepEqual(broken.stderr.trim().split('\n'), ['hook.mjs: default', 'hook.mjs: unused', 'other.mjs: used']);
  write('consumer', 'import hook, {', '  unused as alias,', "} from './hook.mjs';", "import { used } from './other.mjs';");
  const clean = scan(dir);
  assert.equal(clean.status, 0, clean.stderr);
});
