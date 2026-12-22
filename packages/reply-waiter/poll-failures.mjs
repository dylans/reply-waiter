const refusalLimit = 5;
const failureLimit = 10;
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
  const told = previous?.told === true;
  const lost = refusals >= refusalLimit && refused !== '1';
  const tell = !lost && !told && (count >= failureLimit || refusals >= refusalLimit);
  return { count, refusals, told: told || tell, lost, tell };
}
