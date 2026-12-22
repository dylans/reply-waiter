import { ageOf, withFileLock } from './wake-engine/index.mjs';

const refusalLimit = 5;
const failureLimit = 10;
const dayMs = 24 * 60 * 60 * 1000;
const refusal = / 40([134])$/;
const rateLimitReason = /rateLimitExceeded|quotaExceeded|dailyLimitExceeded|RESOURCE_EXHAUSTED/i;

export async function answerError(service, response) {
  const reason = response.status === 403 && response.text ? await response.text().catch(() => '') : '';
  const retryable = Boolean(response.headers?.get?.('retry-after')) || rateLimitReason.test(reason);
  return Object.assign(new Error(`${service} answered ${response.status}`), { retryable });
}

export function countFailure(previous, error) {
  const refused = error.retryable ? null : refusal.exec(error.message)?.[1];
  const count = (previous?.count ?? 0) + 1;
  const refusals = refused ? (previous?.refusals ?? 0) + 1 : 0;
  const lost = refusals >= refusalLimit && refused !== '1';
  const tell = !lost && (count >= failureLimit || refusals >= refusalLimit);
  return { count, refusals, lost, tell };
}

export function tellOnceADay(json, session, service, now) {
  const id = `${session}-${service}`;
  return withFileLock(json.fileFor('told', id), () => {
    if (ageOf(json.readJson('told', id, {}).at, now) < dayMs) return false;
    json.writeJson('told', id, { at: new Date(now).toISOString() });
    return true;
  });
}
