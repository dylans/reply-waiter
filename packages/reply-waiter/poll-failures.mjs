import { ageOf, withFileLock } from './wake-engine/index.mjs';

const refusalLimit = 5;
const failureLimit = 10;
const dayMs = 24 * 60 * 60 * 1000;
const refusedSignIn = /\b401\b|sign-in answered 40[0-3]\b|gh auth token|\b(invalid_auth|not_authed|token_expired|token_revoked|account_inactive|invalid_grant)\b/;
const refusedThread = / (40[34]|channel_not_found|thread_not_found|not_in_channel)$/;
const rateLimitReason = /rateLimitExceeded|quotaExceeded|dailyLimitExceeded|RESOURCE_EXHAUSTED/i;

export async function answerError(service, response) {
  const reason = response.status === 403 && response.text ? await response.text().catch(() => '') : '';
  const retryable = Boolean(response.headers?.get?.('retry-after')) || rateLimitReason.test(reason);
  return Object.assign(new Error(`${service} answered ${response.status}`), { retryable });
}

export const signInRefused = error => refusedSignIn.test(error?.message ?? error ?? '');

const refusalOf = error => {
  if (error.retryable) return null;
  if (signInRefused(error)) return 'sign-in';
  return refusedThread.test(error.message) ? 'thread' : null;
};

export const lostAccess = error => refusalOf(error) === 'thread';

export function countFailure(previous, error) {
  const refused = refusalOf(error);
  const count = (previous?.count ?? 0) + 1;
  const refusals = refused ? (previous?.refused === refused ? previous.refusals : 0) + 1 : 0;
  const lost = refusals >= refusalLimit && refused === 'thread';
  const tell = !lost && (count >= failureLimit || refusals >= refusalLimit);
  return { count, refusals, refused, lost, tell };
}

export function tellOnceADay(json, session, service, now) {
  const id = `${session}-${service}`;
  return withFileLock(json.fileFor('told', id), () => {
    if (ageOf(json.readJson('told', id, {}).at, now) < dayMs) return false;
    json.writeJson('told', id, { at: new Date(now).toISOString() });
    return true;
  });
}
