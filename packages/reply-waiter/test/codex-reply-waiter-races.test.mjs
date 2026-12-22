import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
const { addPending, claimWorker, deliverReply, readPending } = await import(
  new URL('../codex-reply-waiter.mjs', import.meta.url).href
);
function withIsolatedState(run) {
  const previousState = process.env.REPLY_WAITER_STATE_DIR;
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-repro-'));
  process.env.REPLY_WAITER_STATE_DIR = stateDir;
  try {
    run(stateDir);
  } finally {
    if (previousState === undefined) delete process.env.REPLY_WAITER_STATE_DIR;
    else process.env.REPLY_WAITER_STATE_DIR = previousState;
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
}
function watchFixture() {
  const thread = { service: 'linear', threadId: randomUUID(), commentId: randomUUID(), postedAt: '2026-12-04T10:00:00Z', where: 'TEST-1' };
  const reply = { id: randomUUID(), author: 'Test reader', body: 'Proceed.', createdAt: '2026-12-04T10:01:00Z' };
  return { sessionId: randomUUID(), thread, reply };
}
test('overlapping worker claims allow just one queue submission', () => {
  withIsolatedState(stateDir => {
    const watch = watchFixture();
    const { sessionId, thread } = watch;
    addPending(sessionId, thread);
    const lock = path.join(stateDir, `codex-worker-${sessionId}.pid`);
    const competitorPid = process.ppid;
    assert.notEqual(competitorPid, process.pid);
    process.kill(competitorPid, 0);
    const existsSync = fs.existsSync;
    let competitorClaim;
    let firstClaim;
    let injected = false;
    fs.existsSync = file => {
      const exists = existsSync(file);
      if (file === lock && !exists && !injected) {
        injected = true;
        competitorClaim = claimWorker(sessionId, competitorPid);
      }
      return exists;
    };
    try {
      firstClaim = claimWorker(sessionId);
    } finally {
      fs.existsSync = existsSync;
    }
    if (!injected) competitorClaim = claimWorker(sessionId, competitorPid);
    const deliveries = [];
    const submissions = [];
    const fakeAccept = args => {
      submissions.push(args);
      return { status: 0, stderr: '' };
    };
    if (firstClaim) {
      const result = deliverReply({
        ...watch,
        runQueue: args => {
          const accepted = fakeAccept(args);
          if (competitorClaim) {
            deliveries.push(deliverReply({ ...watch, runQueue: fakeAccept }));
          }
          return accepted;
        },
      });
      deliveries.push(result);
    } else if (competitorClaim) {
      deliveries.push(deliverReply({ ...watch, runQueue: fakeAccept }));
    }
    assert.deepEqual(
      { successfulClaims: Number(firstClaim) + Number(competitorClaim), queueSubmissions: submissions.length, deliveries },
      { successfulClaims: 1, queueSubmissions: 1, deliveries: ['accepted'] },
    );
  });
});
test('accepting a reply preserves a newer watch on the same thread', () => {
  withIsolatedState(() => {
    const watch = watchFixture();
    const { sessionId, thread } = watch;
    const newerWatch = { ...thread, commentId: randomUUID(), postedAt: '2026-12-04T10:02:00Z' };
    addPending(sessionId, thread);
    const result = deliverReply({
      ...watch,
      runQueue: () => {
        addPending(sessionId, newerWatch);
        return { status: 0, stderr: '' };
      },
    });
    assert.equal(result, 'accepted');
    assert.deepEqual(readPending(sessionId), [{ ...newerWatch, delivered: [watch.reply.id] }]);
  });
});
