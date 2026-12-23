import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { recordUsage, routingReport, usageRouter } from '../usage-routing.mjs';
import { install } from '../cli.mjs';

const now = Date.parse('2026-01-24T12:00Z');
const day = 86400000;
const review = { tool_name: 'Bash', tool_input: { command: 'gh pr review 7 --approve' }, tool_response: { stdout: 'private' } };

function setup(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'routing-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.cache/reply-waiter');
  const sessions = { a: { agent: 'claude', seenAt: now }, b: { agent: 'codex', seenAt: now } };
  const configure = config => {
    const folder = path.join(home, '.config/reply-waiter');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'github.json'), JSON.stringify(config));
  };
  const router = (at = now, provider = 'github') => usageRouter(provider, { dir, home, sessions, now: at });
  const act = (agent, at = now) => recordUsage(review, agent, { dir, home, now: at });
  return { home, dir, sessions, configure, router, act };
}

test('routing is symmetric, provider-specific, windowed and stores only the latest minimal records', t => {
  const { dir, act, router, configure } = setup(t);
  assert.deepEqual(router().agents, ['claude']);
  act('codex', now - day);
  act('codex');
  assert.deepEqual(router().agents, ['codex']);
  assert.deepEqual(router(now, 'gitlab').agents, ['claude']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'))), [
    { agent: 'codex', provider: 'github', kind: 'review', timestamp: now },
  ]);
  act('claude');
  assert.deepEqual(router().agents, ['claude']);
  act('codex', now + 1);
  assert.deepEqual(router(now + 2).agents, ['codex']);
  act('claude', now + 3);
  assert.deepEqual(router(now + 4).agents, ['claude']);
  act('codex', now + 5);
  assert.deepEqual(router(now + 13 * day).agents, ['codex']);
  assert.deepEqual(router(now + 15 * day).agents, ['claude']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'usage.json'))), []);
  configure({ usageWindowDays: 1 });
  act('codex');
  assert.deepEqual(router(now + 2 * day).agents, ['claude']);
});

test('an absent agent holds its work once, fallback is opt-in, overrides win', t => {
  const { sessions, act, router, configure } = setup(t);
  act('codex');
  const first = live => Object.keys(live)[0];
  delete sessions.b;
  const pending = router();
  assert.equal(pending.choose(first), null);
  pending.hold([{ id: 1 }]);
  assert.deepEqual(router().take('a'), []);
  configure({ fallbackToOtherAgent: true });
  assert.equal(router().choose(first), 'a');
  sessions.b = { agent: 'codex', seenAt: now };
  assert.deepEqual(router().take('b').map(x => x.id), [1]);
  assert.deepEqual(router().take('b'), []);
  configure({ agents: ['claude'] });
  assert.equal(router().choose(first), 'a');
  configure({ agents: [] });
  assert.equal(router().choose(first), null);
});

test('fresh installs default per provider, both prefer Claude, upgrades preserve unmarked installs', t => {
  const { home, dir, act, router, configure, sessions } = setup(t);
  const codex = { home, dir: path.join(home, '.codex/hooks'), codex: true, only: ['github'] };
  install({ ...codex, dryRun: true });
  assert.equal(fs.existsSync(dir), false);
  install(codex);
  assert.deepEqual(router().agents, ['codex']);
  assert.deepEqual(router(now, 'gitlab').agents, ['claude']);
  install({ home, dir: path.join(home, '.claude/hooks'), only: ['github'] });
  assert.deepEqual(router().agents, ['claude']);
  fs.writeFileSync(path.join(dir, 'github-sessions.json'), JSON.stringify(sessions));
  assert.match(routingReport({ home, dir, now }), /github\/review.*claude.*install default.*claude.*codex/);
  act('codex');
  assert.match(routingReport({ home, dir, now }), /github\/review.*codex.*learned from review on 2026-01-24/);
  configure({ agents: ['claude'] });
  assert.match(routingReport({ home, dir, now }), /github\/review.*claude.*override/);
  const legacy = setup(t);
  const old = path.join(legacy.home, '.codex/hooks');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'codex-reply-waiter.mjs'), '');
  install({ ...codex, dir: old, home: legacy.home });
  assert.deepEqual(legacy.router().agents, ['claude']);
});
