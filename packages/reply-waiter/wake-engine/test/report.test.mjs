import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { errorReporter, parseDsn, reportUncaught, reportingDsn, scrub, sentryEvent } from '../index.mjs';

const dsn = 'https://public123@errors.example.com/7';
const names = { dsnEnv: 'MY_HOOKS_SENTRY_DSN', environmentEnv: 'MY_HOOKS_SENTRY_ENVIRONMENT', keychainService: 'my-hooks-sentry-dsn' };

const recordingFetch = (response = { ok: true }) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return response;
  };
  return { calls, fetchImpl };
};

const eventIn = body => JSON.parse(body.trim().split('\n')[2]);

test('a DSN turns into its envelope endpoint and public key, and anything else is refused', () => {
  assert.deepEqual(parseDsn(dsn), { dsn, publicKey: 'public123', endpoint: 'https://errors.example.com/api/7/envelope/' });
  assert.equal(parseDsn('not a dsn'), null);
  assert.equal(parseDsn('https://errors.example.com/7'), null);
});

test('scrub takes tokens, emails and the home folder out of text', () => {
  const text = scrub('Bearer abc.def lin_api_123 for ann@example.com in /Users/ann/x', '/Users/ann');
  assert.equal(text, 'Bearer [redacted] lin_api_[redacted] for [email] in ~/x');
});

test('the DSN comes from the named environment variable first, then the named Keychain item, and nothing without names', () => {
  const asked = [];
  const readKeychain = service => {
    asked.push(service);
    return 'https://k@errors.example.com/1';
  };
  assert.equal(reportingDsn(names, { MY_HOOKS_SENTRY_DSN: dsn }, readKeychain), dsn);
  assert.equal(reportingDsn(names, {}, readKeychain), 'https://k@errors.example.com/1');
  assert.deepEqual(asked, ['my-hooks-sentry-dsn']);
  assert.equal(reportingDsn({}, { MY_HOOKS_SENTRY_DSN: dsn }, readKeychain), undefined);
});

test('a report carries the hook, the logger and release it was given, and the named environment', async () => {
  const { calls, fetchImpl } = recordingFetch();
  const reporter = errorReporter({
    ...names,
    hook: 'answer-waiter',
    logger: 'my-hooks',
    release: 'my-hooks@1.2.3',
    env: { MY_HOOKS_SENTRY_DSN: dsn, MY_HOOKS_SENTRY_ENVIRONMENT: 'laptop' },
    readKeychain: () => undefined,
    fetchImpl,
  });

  assert.equal(await reporter.report(new Error('poll failed'), { service: 'livingspec' }), true);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://errors.example.com/api/7/envelope/');
  assert.match(calls[0].init.headers['X-Sentry-Auth'], /sentry_client=my-hooks@1\.2\.3, sentry_key=public123/);
  const event = eventIn(calls[0].init.body);
  assert.equal(event.logger, 'my-hooks');
  assert.equal(event.release, 'my-hooks@1.2.3');
  assert.equal(event.environment, 'laptop');
  assert.deepEqual(event.tags, { hook: 'answer-waiter', service: 'livingspec' });
});

test('without a DSN nothing is sent, a failed send never throws, and the same failure is reported once', async () => {
  const quiet = recordingFetch();
  const unset = errorReporter({ ...names, hook: 'h', env: {}, readKeychain: () => undefined, fetchImpl: quiet.fetchImpl });
  assert.equal(await unset.report(new Error('x')), false);
  assert.equal(quiet.calls.length, 0);

  let sends = 0;
  const failing = errorReporter({
    ...names,
    hook: 'h',
    env: { MY_HOOKS_SENTRY_DSN: dsn },
    readKeychain: () => undefined,
    fetchImpl: async () => {
      sends += 1;
      throw new Error('offline');
    },
  });
  assert.equal(await failing.reportOnce('poll:offline', new Error('offline')), false);
  assert.equal(await failing.reportOnce('poll:offline', new Error('offline')), false);
  assert.equal(sends, 1);
});

test('an event without a logger is labeled as an agent hook', () => {
  const event = sentryEvent({ error: new Error('x'), hook: 'h', release: 'r', eventId: 'e', now: new Date(0), home: '' });
  assert.equal(event.logger, 'agent-hook');
});

test('an uncaught error is reported, printed, and ends the process with 1', async () => {
  const reported = [];
  const fakeProcess = new EventEmitter();
  let printed = '';
  fakeProcess.stderr = { write: text => (printed += text) };
  fakeProcess.exit = code => (fakeProcess.exitCode = code);
  reportUncaught({ report: async (error, tags) => reported.push({ message: error.message, tags }) }, fakeProcess);

  fakeProcess.emit('uncaughtException', new Error('boom'));
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(reported, [{ message: 'boom', tags: { uncaught: 'true' } }]);
  assert.match(printed, /boom/);
  assert.equal(fakeProcess.exitCode, 1);
});
