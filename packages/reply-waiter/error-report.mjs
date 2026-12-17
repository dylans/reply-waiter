import { proxyEnabled, proxyRequest } from './proxy-client.mjs';
import fs from 'node:fs';
import * as engine from './wake-engine/index.mjs';

export { parseDsn, scrub, stackFrames, envelope, reportUncaught } from './wake-engine/index.mjs';

export const dsnEnv = 'REPLY_WAITER_SENTRY_DSN';
const environmentEnv = 'REPLY_WAITER_SENTRY_ENVIRONMENT';
export const dsnKeychainItem = 'reply-waiter-sentry-dsn';
const logger = 'reply-waiter';
const names = { dsnEnv, environmentEnv, keychainService: dsnKeychainItem };

const packageVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'unknown';
  }
};

export const sentryEvent = options => engine.sentryEvent({ logger, ...options });

export const reportingDsn = (env = process.env, readKeychain = engine.keychainItem) =>
  proxyEnabled(env) ? undefined : engine.reportingDsn(names, env, readKeychain);

export const errorReporter = ({ release = `@dylans/reply-waiter@${packageVersion()}`, ...options }) => {
  const proxied = proxyEnabled(options.env) && {
    dsnEnv: null,
    readKeychain: () => 'https://proxy@localhost/1',
    fetchImpl: (_, { body, signal }) => proxyRequest({ provider: 'report', body }, signal),
  };
  return engine.errorReporter({ ...names, logger, release, ...options, ...proxied });
};
