import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nextReply } from '../codex-reply-waiter.mjs';
import {
  dsnEnv,
  dsnKeychainItem,
  envelope,
  errorReporter,
  parseDsn,
  reportUncaught,
  reportingDsn,
  scrub,
  sentryEvent,
  stackFrames,
} from '../error-report.mjs';
import { postedComment, runThreadHook } from '../reply-waiter.mjs';
import { markSeen, threadStore } from '../thread-routing.mjs';

const reportModule = fileURLToPath(new URL('../error-report.mjs', import.meta.url));
const dsn = 'https://public123@errors.example.com/7';

const recordingFetch = (response = { ok: true }) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  return { calls, fetchImpl };
};

const envelopeParts = body => body.trimEnd().split('\n').map(line => JSON.parse(line));

test('a GlitchTip or Sentry DSN turns into its envelope endpoint and public key', () => {
  assert.deepEqual(parseDsn(dsn), { dsn, publicKey: 'public123', endpoint: 'https://errors.example.com/api/7/envelope/' });
  assert.equal(parseDsn('https://k@host.example:8443/sentry/42').endpoint, 'https://host.example:8443/sentry/api/42/envelope/');
  assert.equal(parseDsn('https://errors.example.com/7'), null);
  assert.equal(parseDsn('https://k@errors.example.com/'), null);
  assert.equal(parseDsn('ftp://k@errors.example.com/7'), null);
  assert.equal(parseDsn('not a dsn'), null);
});

test('reports keep tokens, emails and the home folder out', () => {
  const home = '/Users/someone';
  const cleaned = scrub(
    'GET https://api.example.com/x?token=abc123&page=2 failed for sam@example.com with Bearer abc.def lin_api_XYZ123 ntn_456 ghp_789 glpat-AAA xoxp-1-2 in /Users/someone/.cache/reply-waiter',
    home,
  );
  assert.equal(
    cleaned,
    'GET https://api.example.com/x?token=[redacted]&page=2 failed for [email] with Bearer [redacted] lin_api_[redacted] ntn_[redacted] ghp_[redacted] glpat-[redacted] xoxp-[redacted] in ~/.cache/reply-waiter',
  );
});

test('stack frames read newest last, without file URLs or the home folder, and mark Node internals as not in the app', () => {
  const stack = [
    'Error: boom',
    '    at poll (file:///Users/someone/.claude/hooks/reply-waiter.mjs:12:5)',
    '    at async next (/Users/someone/.claude/hooks/thread-routing.mjs:40:9)',
    '    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)',
  ].join('\n');
  assert.deepEqual(stackFrames(stack, '/Users/someone'), [
    { function: 'process.processTicksAndRejections', filename: 'node:internal/process/task_queues', lineno: 95, colno: 5, in_app: false },
    { function: 'async next', filename: '~/.claude/hooks/thread-routing.mjs', lineno: 40, colno: 9, in_app: true },
    { function: 'poll', filename: '~/.claude/hooks/reply-waiter.mjs', lineno: 12, colno: 5, in_app: true },
  ]);
});

test('an event names the hook and service, carries the release, and leaves out the host name', () => {
  const event = sentryEvent({
    error: new TypeError('fetch failed for sam@example.com'),
    hook: 'reply-waiter',
    tags: { service: 'linear' },
    release: '@dylans/reply-waiter@1.2.3',
    now: new Date('2026-12-10T06:00:00Z'),
    eventId: 'a'.repeat(32),
  });
  assert.equal(event.event_id, 'a'.repeat(32));
  assert.equal(event.timestamp, Date.parse('2026-12-10T06:00:00Z') / 1000);
  assert.equal(event.release, '@dylans/reply-waiter@1.2.3');
  assert.deepEqual(event.tags, { hook: 'reply-waiter', service: 'linear' });
  assert.equal(event.exception.values[0].type, 'TypeError');
  assert.equal(event.exception.values[0].value, 'fetch failed for [email]');
  assert.equal('server_name' in event, false);
  assert.equal('user' in event, false);
  assert.equal('environment' in event, false);

  const [header, item, body] = envelopeParts(envelope(event, dsn, new Date('2026-12-10T06:00:01Z')));
  assert.deepEqual(header, { event_id: event.event_id, sent_at: '2026-12-10T06:00:01.000Z', dsn });
  assert.deepEqual(item, { type: 'event' });
  assert.deepEqual(body, event);
});

test('without a DSN nothing is sent, and Keychain is read only when there is something to report', async () => {
  const { calls, fetchImpl } = recordingFetch();
  let keychainReads = 0;
  const reporter = errorReporter({
    hook: 'reply-waiter',
    env: {},
    readKeychain: () => {
      keychainReads += 1;
      return undefined;
    },
    fetchImpl,
  });
  assert.equal(keychainReads, 0);
  assert.equal(await reporter.report(new Error('boom')), false);
  assert.equal(await reporter.report(new Error('again')), false);
  assert.equal(keychainReads, 1);
  assert.equal(calls.length, 0);
});

test('the DSN comes from the environment first, then Keychain', () => {
  const asked = [];
  const keychain = item => {
    asked.push(item);
    return 'https://fromkeychain@errors.example.com/1';
  };
  assert.equal(reportingDsn({ [dsnEnv]: dsn }, keychain), dsn);
  assert.deepEqual(asked, []);
  assert.equal(reportingDsn({}, keychain), 'https://fromkeychain@errors.example.com/1');
  assert.deepEqual(asked, [dsnKeychainItem]);
  assert.equal(reportingDsn({ SENTRY_DSN: dsn }, () => undefined), undefined);
});

test('a report posts one envelope with the Sentry auth header', async () => {
  const { calls, fetchImpl } = recordingFetch();
  const reporter = errorReporter({ hook: 'github-watcher', env: { [dsnEnv]: dsn, REPLY_WAITER_SENTRY_ENVIRONMENT: 'laptop' }, fetchImpl, release: '@dylans/reply-waiter@9.9.9' });
  assert.equal(await reporter.report(new Error('check failed'), { service: 'github' }), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://errors.example.com/api/7/envelope/');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-sentry-envelope');
  assert.equal(calls[0].init.headers['X-Sentry-Auth'], 'Sentry sentry_version=7, sentry_client=@dylans/reply-waiter@9.9.9, sentry_key=public123');
  const [, , event] = envelopeParts(calls[0].init.body);
  assert.deepEqual(event.tags, { hook: 'github-watcher', service: 'github' });
  assert.equal(event.environment, 'laptop');
  assert.equal(event.exception.values[0].value, 'check failed');
});

test('a failed or refused send never throws, and the same failure is reported once', async () => {
  const failing = errorReporter({ hook: 'reply-waiter', env: { [dsnEnv]: dsn }, fetchImpl: async () => { throw new Error('offline'); } });
  assert.equal(await failing.report(new Error('boom')), false);
  const refused = errorReporter({ hook: 'reply-waiter', env: { [dsnEnv]: dsn }, fetchImpl: async () => ({ ok: false, status: 429 }) });
  assert.equal(await refused.report(new Error('boom')), false);

  const { calls, fetchImpl } = recordingFetch();
  const reporter = errorReporter({ hook: 'reply-waiter', env: { [dsnEnv]: dsn }, fetchImpl });
  await reporter.reportOnce('linear:fetch failed', new Error('fetch failed'), { service: 'linear' });
  await reporter.reportOnce('linear:fetch failed', new Error('fetch failed'), { service: 'linear' });
  await reporter.reportOnce('notion:fetch failed', new Error('fetch failed'), { service: 'notion' });
  assert.equal(calls.length, 2);
});

test('an uncaught error is reported, then printed, and the hook still exits with 1', async () => {
  const fakeProcess = Object.assign(new EventEmitter(), { stderr: { text: '', write(chunk) { this.text += chunk; } }, exitCode: null, exit(code) { this.exitCode = code; } });
  const seen = [];
  reportUncaught({ report: async (error, tags) => seen.push({ message: error.message, tags }) }, fakeProcess);
  const failure = new Error('hook crashed');
  fakeProcess.emit('uncaughtException', failure);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [{ message: 'hook crashed', tags: { uncaught: 'true' } }]);
  assert.match(fakeProcess.stderr.text, /^Error: hook crashed\n\s+at /);
  assert.equal(fakeProcess.exitCode, 1);
});

test('a hook process that crashes sends its report before it exits', async () => {
  const received = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => (body += chunk));
    request.on('end', () => {
      received.push({ url: request.url, auth: request.headers['x-sentry-auth'], body });
      response.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-report-'));
  const script = path.join(dir, 'crash.mjs');
  fs.writeFileSync(
    script,
    `import { errorReporter, reportUncaught } from ${JSON.stringify(reportModule)};\nreportUncaught(errorReporter({ hook: 'test-hook', readKeychain: () => undefined }));\nsetTimeout(() => { throw new Error('crashed in the hook'); }, 0);\n`,
  );
  const child = spawn(process.execPath, [script], { env: { ...process.env, [dsnEnv]: `http://local@127.0.0.1:${port}/3` }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => (stderr += chunk));
  const code = await new Promise(resolve => child.on('exit', resolve));
  server.close();
  assert.equal(code, 1);
  assert.match(stderr, /crashed in the hook/);
  assert.equal(received.length, 1);
  assert.equal(received[0].url, '/api/3/envelope/');
  assert.match(received[0].auth, /sentry_key=local/);
  const [, , event] = envelopeParts(received[0].body);
  assert.deepEqual(event.tags, { hook: 'test-hook', uncaught: 'true' });
  assert.equal(event.exception.values[0].value, 'crashed in the hook');
});

const glabNote = {
  session_id: 'a',
  tool_name: 'Bash',
  tool_input: { command: 'glab mr note 12 -m "Ready?"' },
  tool_response: { stdout: 'https://gitlab.com/acme/widgets/-/merge_requests/12#note_501\n' },
};

const quietActivity = { replies: [], own: true, pipeline: { head: 'h1', status: 'running' }, discussions: [] };

const clockFrom = start => {
  let time = start;
  return { now: () => time, pause: async ms => (time += ms) };
};

test('a thread poll that fails for a reason other than lost access is reported with its service, and lost access is not', async () => {
  const thread = postedComment(glabNote);
  const run = async failure => {
    const store = threadStore(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-report-hook-')));
    const clock = clockFrom(Date.parse(thread.postedAt) + 60 * 1000);
    markSeen(store, 'a', clock.now());
    const reported = [];
    let polls = 0;
    await runThreadHook({
      session: 'a',
      thread,
      store,
      now: clock.now,
      pause: clock.pause,
      credentialFor: () => 'token',
      agentCommentIds: () => [],
      fetchActivity: async () => {
        polls += 1;
        if (polls === 1) {
          throw failure;
        }
        return {
          ...quietActivity,
          replies: [{ id: '900', body: 'Looks good', createdAt: new Date(clock.now()).toISOString(), author: 'Sam', byApp: false, inThread: true }],
        };
      },
      onPollError: (error, service) => reported.push({ message: error.message, service }),
    });
    return reported;
  };
  assert.deepEqual(await run(new Error('socket hang up')), [{ message: 'socket hang up', service: 'gitlab' }]);
  assert.deepEqual(await run(new Error('GitLab answered 401')), []);
});

test('the Codex hook reports a failed reply fetch with its service and keeps waiting', async () => {
  const clock = clockFrom(Date.parse('2026-12-01T10:01:00Z'));
  const reported = [];
  let fetches = 0;
  const found = await nextReply({
    threads: [{ service: 'notion', commentId: 'mine', threadId: 'd1', postedAt: '2026-12-01T10:00:00Z', where: 'Page' }],
    credentialFor: () => 'key',
    fetchReplies: async () => {
      fetches += 1;
      if (fetches === 1) {
        throw new Error('fetch failed');
      }
      return [{ id: 'theirs', body: 'yes', author: 'Sam', createdAt: '2026-12-01T10:02:00Z', byApp: false }];
    },
    agentCommentIds: () => [],
    deadline: clock.now() + 10 * 60 * 1000,
    pause: clock.pause,
    now: clock.now,
    onFetchError: (error, service) => reported.push({ message: error.message, service }),
  });
  assert.equal(found.reply.id, 'theirs');
  assert.deepEqual(reported, [{ message: 'fetch failed', service: 'notion' }]);
});
