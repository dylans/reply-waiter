import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const longRunning = ['reply-waiter.mjs', 'codex-reply-waiter.mjs', 'codex-watchers.mjs', 'github-watcher.mjs', 'granola-watcher.mjs', 'slack-watcher.mjs', 'sentry-watcher.mjs', 'gitlab-watcher.mjs', 'deploy-watcher.mjs'];

for (const hook of longRunning) {
  test(`${hook} exits for new code: it watches its own files and frees its locks in the state folder`, () => {
    const text = fs.readFileSync(path.join(dir, hook), 'utf8');
    assert.match(text, /exitWhenCodeChanges\(import\.meta\.url, \{ lockDir: stateDir\(\) \}\);/);
    assert.ok(text.indexOf('exitWhenCodeChanges(import.meta.url') > text.indexOf('isMainModule(import.meta.url)'), 'called from the script entry');
  });
}
