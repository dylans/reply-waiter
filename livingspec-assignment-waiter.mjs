#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { livingSpecConnection } from './livingspec-connection.mjs';

const pollSeconds = 30;
const giveUpAfterMs = 24 * 60 * 60 * 1000;
const retryAfterMs = 15 * 1000;
const shortestPollMs = 5 * 1000;

export function wakeMessage(assignments) {
  const lines = [
    assignments.length === 1
      ? 'Living Spec: a person assigned you a task.'
      : `Living Spec: a person assigned you ${assignments.length} tasks.`,
    ...assignments.map(
      assignment =>
        `- "${assignment.title}" in ${assignment.documentTitle ?? 'a document'} (task ${assignment.taskId})`,
    ),
    'If you are free, call ListAssignments, take one with TakeAssignment and work it on a branch. If you are busy with something else, finish that first.',
  ];
  return lines.join('\n');
}

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitForAssignments({
  apiUrl,
  token,
  after,
  giveUpAt,
  pause = pauseFor,
}) {
  while (Date.now() < giveUpAt) {
    const url = `${apiUrl}/mcp/assignments?waitSeconds=${pollSeconds}&after=${encodeURIComponent(new Date(after).toISOString())}`;
    const startedAt = Date.now();
    let response;
    try {
      response = await fetch(url, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout((pollSeconds + 15) * 1000),
      });
    } catch {
      await pause(retryAfterMs);
      continue;
    }
    if (response.status === 429 || response.status >= 500) {
      await pause(retryAfterMs);
      continue;
    }
    if (!response.ok) {
      return null;
    }
    const { assignments = [] } = await response.json();
    if (assignments.length > 0) {
      return assignments;
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed < shortestPollMs) {
      await pause(shortestPollMs - elapsed);
    }
  }
  return null;
}

const fileFor = (kind, sessionId) =>
  path.join(
    os.tmpdir(),
    `livingspec-assignments-${kind}-${String(sessionId).replace(/[^\w-]/g, '_')}`,
  );

const isRunning = pid => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

const claim = lock => {
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
    return true;
  } catch {
    const holder = Number(fs.readFileSync(lock, 'utf8'));
    if (holder && holder !== process.pid && isRunning(holder)) {
      return false;
    }
    fs.writeFileSync(lock, String(process.pid));
    return true;
  }
};

const readSince = (file, fallback) => {
  const saved = Number(
    fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '',
  );
  return Number.isFinite(saved) && saved > 0 ? saved : fallback;
};

const readStdin = () => {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
};

if (import.meta.url === `file://${process.argv[1]}`) {
  const input = readStdin();
  const connection = livingSpecConnection({ cwd: input.cwd ?? process.cwd() });
  if (!connection || !input.session_id) {
    process.exit(0);
  }
  const lock = fileFor('lock', input.session_id);
  if (!claim(lock)) {
    process.exit(0);
  }
  const sinceFile = fileFor('since', input.session_id);
  const after = readSince(sinceFile, Date.now());
  fs.writeFileSync(sinceFile, String(after));
  const assignments = await waitForAssignments({
    apiUrl: connection.apiUrl,
    token: connection.token,
    after,
    giveUpAt: Date.now() + giveUpAfterMs,
  });
  fs.rmSync(lock, { force: true });
  if (assignments?.length) {
    const newest = Math.max(
      ...assignments.map(assignment => Date.parse(assignment.assignedAt)),
    );
    fs.writeFileSync(sinceFile, String(newest));
    process.stderr.write(`${wakeMessage(assignments)}\n`);
    process.exit(2);
  }
}
