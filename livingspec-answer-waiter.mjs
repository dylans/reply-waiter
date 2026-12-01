#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  livingSpecConnection,
  serverNameOf,
} from './livingspec-connection.mjs';

const pollSeconds = 30;
const giveUpAfterMs = 24 * 60 * 60 * 1000;
const retryAfterMs = 15 * 1000;
const shortestPollMs = 5 * 1000;

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const askedQuestionIn = value => {
  if (typeof value === 'string') {
    return value.trim().startsWith('{') ? askedQuestionIn(parsed(value)) : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = askedQuestionIn(item);
      if (found) {
        return found;
      }
    }
    return null;
  }
  if (!value || typeof value !== 'object') {
    return null;
  }
  if (typeof value.question?.id === 'string' && value.question.status) {
    return value.question;
  }
  return askedQuestionIn(Object.values(value));
};

export function askedQuestion(input) {
  if (!/__AskQuestion$/.test(input.tool_name ?? '')) {
    return null;
  }
  return askedQuestionIn(input.tool_response);
}

export function wakeMessage(question) {
  const lines = [
    `Living Spec: your question "${question.text}" was answered: ${question.answerLabel ?? 'no answer text'}.`,
  ];
  if (question.taskIds?.length) {
    lines.push(
      `Tasks made from the answer are already on the page, so don't create them again: ${question.taskIds.join(', ')}.`,
    );
  }
  lines.push(
    `Question ${question.id}. Carry on with the work that was waiting on it. If GetQuestion already gave you this answer, ignore this.`,
  );
  return lines.join('\n');
}

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitForAnswer({
  apiUrl,
  token,
  questionId,
  giveUpAt,
  pause = pauseFor,
}) {
  const url = `${apiUrl}/mcp/questions/${encodeURIComponent(questionId)}?waitSeconds=${pollSeconds}`;
  while (Date.now() < giveUpAt) {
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
    const question = await response.json();
    if (question.status !== 'open') {
      return question;
    }
    const elapsed = Date.now() - startedAt;
    if (elapsed < shortestPollMs) {
      await pause(shortestPollMs - elapsed);
    }
  }
  return null;
}

const lockFor = (sessionId, questionId) =>
  path.join(
    os.tmpdir(),
    `livingspec-answer-${`${sessionId}-${questionId}`.replace(/[^\w-]/g, '_')}`,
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

const readStdin = () => parsed(fs.readFileSync(0, 'utf8') || '{}') ?? {};

if (import.meta.url === `file://${process.argv[1]}`) {
  const input = readStdin();
  const question = askedQuestion(input);
  const connection = livingSpecConnection({
    cwd: input.cwd ?? process.cwd(),
    serverName: serverNameOf(input.tool_name),
  });
  if (!connection || !question || question.status !== 'open') {
    process.exit(0);
  }
  const lock = lockFor(input.session_id ?? 'session', question.id);
  if (!claim(lock)) {
    process.exit(0);
  }
  const settled = await waitForAnswer({
    apiUrl: connection.apiUrl,
    token: connection.token,
    questionId: question.id,
    giveUpAt: Date.now() + giveUpAfterMs,
  });
  fs.rmSync(lock, { force: true });
  if (settled?.status === 'answered') {
    process.stderr.write(`${wakeMessage(settled)}\n`);
    process.exit(2);
  }
}
