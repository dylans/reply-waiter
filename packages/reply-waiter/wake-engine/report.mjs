import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

const sendTimeoutMs = 3 * 1000;

const packageVersion = () => {
  try {
    return JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
  } catch {
    return 'unknown';
  }
};

export function parseDsn(dsn) {
  let url;
  try {
    url = new URL(dsn);
  } catch {
    return null;
  }
  const segments = url.pathname.split('/').filter(Boolean);
  const projectId = segments.pop();
  if (!url.username || !projectId || !/^https?:$/.test(url.protocol)) {
    return null;
  }
  const prefix = segments.length > 0 ? `/${segments.join('/')}` : '';
  return {
    dsn,
    publicKey: decodeURIComponent(url.username),
    endpoint: `${url.protocol}//${url.host}${prefix}/api/${projectId}/envelope/`,
  };
}

const secretShapes = [
  [/\bBearer\s+[^\s"',]+/gi, 'Bearer [redacted]'],
  [/\b(lin_api_|lin_oauth_|secret_|ntn_|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|xox[abpr]-|ya29\.|figd_)[A-Za-z0-9._-]+/g, '$1[redacted]'],
  [/([?&](?:token|key|api_key|access_token|password)=)[^&\s"']+/gi, '$1[redacted]'],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]'],
];

export function scrub(text, home = os.homedir()) {
  const withoutSecrets = secretShapes.reduce((result, [shape, replacement]) => result.replace(shape, replacement), String(text ?? ''));
  return home ? withoutSecrets.split(home).join('~') : withoutSecrets;
}

const frameLine = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;

export function stackFrames(stack, home = os.homedir()) {
  return String(stack ?? '')
    .split('\n')
    .map(line => frameLine.exec(line))
    .filter(Boolean)
    .map(([, fn, file, line, column]) => ({
      function: fn ?? '<anonymous>',
      filename: scrub(file.replace(/^file:\/\//, ''), home),
      lineno: Number(line),
      colno: Number(column),
      in_app: !file.startsWith('node:') && !file.includes('/node_modules/'),
    }))
    .reverse();
}

export function sentryEvent({ error, hook, logger = 'agent-hook', tags = {}, release, environment, now = new Date(), eventId = randomUUID().replace(/-/g, ''), home = os.homedir() }) {
  const failure = error instanceof Error ? error : new Error(String(error));
  return {
    event_id: eventId,
    timestamp: now.getTime() / 1000,
    platform: 'node',
    level: 'error',
    logger,
    release,
    ...(environment ? { environment } : {}),
    tags: { hook, ...tags },
    contexts: { runtime: { name: 'node', version: process.version }, os: { name: os.platform() } },
    exception: {
      values: [
        {
          type: failure.name || 'Error',
          value: scrub(failure.message, home),
          stacktrace: { frames: stackFrames(failure.stack, home) },
        },
      ],
    },
  };
}

export function envelope(event, dsn, sentAt = new Date()) {
  return [
    JSON.stringify({ event_id: event.event_id, sent_at: sentAt.toISOString(), dsn }),
    JSON.stringify({ type: 'event' }),
    JSON.stringify(event),
  ].join('\n') + '\n';
}

export function keychainItem(service, run = execFileSync) {
  try {
    return run('security', ['find-generic-password', '-s', service, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5 * 1000,
    }).trim() || undefined;
  } catch {
    return undefined;
  }
}

export function reportingDsn({ dsnEnv, keychainService } = {}, env = process.env, readKeychain = keychainItem) {
  return (dsnEnv && env[dsnEnv]) || (keychainService && readKeychain(keychainService)) || undefined;
}

export function errorReporter({
  hook,
  logger = 'agent-hook',
  release = `@dylans/agent-wake-engine@${packageVersion()}`,
  dsnEnv,
  environmentEnv,
  keychainService,
  env = process.env,
  readKeychain = keychainItem,
  fetchImpl = globalThis.fetch,
  timeoutMs = sendTimeoutMs,
}) {
  let target;
  const reported = new Set();
  const destination = () => {
    if (target === undefined) {
      const dsn = reportingDsn({ dsnEnv, keychainService }, env, readKeychain);
      target = dsn ? parseDsn(dsn) : null;
    }
    return target;
  };
  const report = async (error, tags = {}) => {
    try {
      const where = destination();
      if (!where || !fetchImpl) {
        return false;
      }
      const environment = environmentEnv ? env[environmentEnv] : undefined;
      const event = sentryEvent({ error, hook, logger, tags, release, environment });
      const response = await fetchImpl(where.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-sentry-envelope',
          'X-Sentry-Auth': `Sentry sentry_version=7, sentry_client=${release}, sentry_key=${where.publicKey}`,
        },
        body: envelope(event, where.dsn),
        signal: AbortSignal.timeout(timeoutMs),
      });
      return Boolean(response?.ok);
    } catch {
      return false;
    }
  };
  const reportOnce = (key, error, tags) => {
    if (reported.has(key)) {
      return Promise.resolve(false);
    }
    reported.add(key);
    return report(error, tags);
  };
  return { report, reportOnce };
}

export function reportUncaught(reporter, processImpl = process) {
  const fail = async error => {
    await reporter.report(error, { uncaught: 'true' });
    processImpl.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    processImpl.exit(1);
  };
  processImpl.on('uncaughtException', fail);
  processImpl.on('unhandledRejection', fail);
}
