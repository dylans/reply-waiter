import '../scripts/isolate-credentials.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { claimLock, releaseLock } from '../wake-engine/lock.mjs';

const lockModule = new URL('../wake-engine/lock.mjs', import.meta.url).href;

const withLockFile = async run => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-lock-'));
  try {
    await run(path.join(dir, 'worker.pid'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;

const claimant = (file, startAt) =>
  new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { claimLock } = await import(${JSON.stringify(lockModule)});
while (Date.now() < ${startAt}) {}
process.stdout.write(String(claimLock(${JSON.stringify(file)})));
await new Promise(done => setTimeout(done, 1500));`,
      ],
      { stdio: ['ignore', 'pipe', 'inherit'] },
    );
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.on('error', reject);
    child.on('exit', () => resolve(output === 'true'));
  });

const claimTogether = (file, count) => {
  const startAt = Date.now() + 1000;
  return Promise.all(Array.from({ length: count }, () => claimant(file, startAt)));
};

test('a claim landing between the stale check and the takeover leaves one owner', () =>
  withLockFile(file => {
    fs.writeFileSync(file, String(deadPid()));
    const competitorPid = process.ppid;
    const readFileSync = fs.readFileSync;
    let competitorClaim;
    fs.readFileSync = (...args) => {
      const content = readFileSync(...args);
      if (args[0] === file && competitorClaim === undefined) {
        competitorClaim = null;
        competitorClaim = claimLock(file, competitorPid);
      }
      return content;
    };
    let firstClaim;
    try {
      firstClaim = claimLock(file);
    } finally {
      fs.readFileSync = readFileSync;
    }
    assert.deepEqual(
      { owners: [firstClaim, competitorClaim].filter(Boolean).length, holder: Number(readFileSync(file, 'utf8')) },
      { owners: 1, holder: firstClaim ? process.pid : competitorPid },
    );
  }));

test('eight processes started at once leave exactly one owner', () =>
  withLockFile(async file => {
    const claims = await claimTogether(file, 8);
    assert.equal(claims.filter(Boolean).length, 1);
  }));

test('a dead holder lock is taken over by exactly one of eight claimants', () =>
  withLockFile(async file => {
    fs.writeFileSync(file, String(deadPid()));
    const claims = await claimTogether(file, 8);
    assert.equal(claims.filter(Boolean).length, 1);
  }));

test('a claimant that saw a dead holder never clobbers a lock that changed hands while it looked', () =>
  withLockFile(async file => {
    fs.writeFileSync(file, String(deadPid()));
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    const [first, second, third] = [process.pid, process.ppid, sleeper.pid];
    const { readFileSync, renameSync } = fs;
    const claims = {};
    let secondRan = false;
    let thirdRan = false;
    fs.readFileSync = (target, ...rest) => {
      const content = readFileSync(target, ...rest);
      if (target === file && !secondRan) {
        secondRan = true;
        fs.readFileSync = readFileSync;
        claims.second = claimLock(file, second);
        fs.readFileSync = patchedRead;
      }
      return content;
    };
    const patchedRead = fs.readFileSync;
    fs.renameSync = (from, to) => {
      if (to === file && !thirdRan) {
        thirdRan = true;
        claims.third = claimLock(file, third);
      }
      return renameSync(from, to);
    };
    try {
      claims.first = claimLock(file, first);
    } finally {
      fs.readFileSync = readFileSync;
      fs.renameSync = renameSync;
      sleeper.kill();
    }
    const owners = Object.entries(claims).filter(([, owns]) => owns).map(([name]) => name);
    assert.equal(owners.length, 1, `owners: ${owners.join(', ')}`);
    assert.equal(Number(fs.readFileSync(file, 'utf8')), { first, second, third }[owners[0]]);
  }));

test('a lock released during a claim is never removed from its next owner', () =>
  withLockFile(file => {
    fs.writeFileSync(file, String(deadPid()));
    const { readFileSync, rmSync } = fs;
    let released = false;
    let taken = false;
    fs.readFileSync = (target, ...rest) => {
      if (target === file && !released) {
        released = true;
        rmSync(file);
      }
      return readFileSync(target, ...rest);
    };
    fs.rmSync = (target, ...rest) => {
      if (target === file && !taken) {
        taken = true;
        fs.writeFileSync(file, String(process.ppid));
      }
      return rmSync(target, ...rest);
    };
    let claimed;
    try {
      claimed = claimLock(file);
    } finally {
      Object.assign(fs, { readFileSync, rmSync });
    }
    assert.deepEqual({ claimed, taken }, { claimed: true, taken: false });
  }));

test('release leaves a lock another process now holds', () =>
  withLockFile(file => {
    fs.writeFileSync(file, String(process.ppid));
    releaseLock(file);
    assert.equal(Number(fs.readFileSync(file, 'utf8')), process.ppid);
    fs.writeFileSync(file, String(process.pid));
    releaseLock(file);
    assert.equal(fs.existsSync(file), false);
  }));
