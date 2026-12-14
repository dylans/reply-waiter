export async function gitlabFetch(url, token, fetchImpl = fetch, init = {}) {
  const send = auth => fetchImpl(url, { ...init, headers: { ...init.headers, ...auth }, signal: AbortSignal.timeout(30 * 1000) });
  const bearer = await send({ authorization: `Bearer ${token}` });
  return bearer.status === 401 ? send({ 'private-token': token }) : bearer;
}
