import { providerFetch } from './proxy-client.mjs';

export async function gitlabFetch(url, token, fetchImpl = fetch, init = {}) {
  if (token?.provider) return providerFetch(token, fetchImpl)(url, { ...init, signal: AbortSignal.timeout(30000) });
  const send = auth => fetchImpl(url, { ...init, headers: { ...init.headers, ...auth }, signal: AbortSignal.timeout(30 * 1000) });
  const bearer = await send({ authorization: `Bearer ${token}` });
  return bearer.status === 401 ? send({ 'private-token': token }) : bearer;
}
