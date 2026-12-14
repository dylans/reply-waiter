#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMainModule } from './wake-engine/index.mjs';
import { defaultTenant, graphUrl, loginUrl, microsoftKeychainItem, microsoftScopes, sharepointScope } from './microsoft-graph.mjs';

export const microsoftConfigPath = (env = process.env) =>
  env.REPLY_WAITER_MICROSOFT_CONFIG ?? path.join(os.homedir(), '.config', 'reply-waiter', 'microsoft.json');

const readConfigFile = file => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
};

const flagValue = (argv, name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};

export function microsoftClient({ argv = [], env = process.env, readConfig = readConfigFile } = {}) {
  const config = readConfig(microsoftConfigPath(env));
  const clientId = flagValue(argv, '--client-id') ?? env.MICROSOFT_CLIENT_ID ?? config.clientId;
  const tenant = flagValue(argv, '--tenant') ?? env.MICROSOFT_TENANT ?? config.tenant ?? defaultTenant;
  if (!clientId) {
    throw new Error(
      `No Entra app client id. Pass --client-id, set MICROSOFT_CLIENT_ID, or put {"clientId": "…", "tenant": "…"} in ${microsoftConfigPath(env)}.`,
    );
  }
  return { client_id: clientId, tenant };
}

export function sharepointHostOf({ argv = [], env = process.env, readConfig = readConfigFile } = {}) {
  const host = flagValue(argv, '--sharepoint') ?? env.MICROSOFT_SHAREPOINT_HOST ?? readConfig(microsoftConfigPath(env)).sharepointHost;
  if (!host) {
    return null;
  }
  const bare = host.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!/^[\w-]+\.sharepoint\.com$/i.test(bare)) {
    throw new Error(`${host} is not a SharePoint Online host such as acme.sharepoint.com.`);
  }
  return bare.toLowerCase();
}


const formPost = (url, fields, fetchImpl) =>
  fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
    signal: AbortSignal.timeout(30 * 1000),
  });

export async function requestDeviceCode(client, fetchImpl = fetch, scope = microsoftScopes.join(' ')) {
  const response = await formPost(`${loginUrl(client.tenant)}/devicecode`, { client_id: client.client_id, scope }, fetchImpl);
  const device = await response.json();
  if (!response.ok || !device.device_code) {
    throw new Error(`Microsoft refused the sign-in request: ${device.error_description ?? device.error ?? response.status}`);
  }
  return device;
}

const pauseFor = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitForSignIn(client, device, { fetchImpl = fetch, pause = pauseFor, now = Date.now } = {}) {
  let intervalMs = (device.interval ?? 5) * 1000;
  const giveUpAt = now() + (device.expires_in ?? 900) * 1000;
  while (now() < giveUpAt) {
    await pause(intervalMs);
    const response = await formPost(
      `${loginUrl(client.tenant)}/token`,
      { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: client.client_id, device_code: device.device_code },
      fetchImpl,
    );
    const answer = await response.json();
    if (answer.refresh_token) {
      return answer;
    }
    if (answer.error === 'slow_down') {
      intervalMs += 5 * 1000;
    } else if (answer.error !== 'authorization_pending') {
      throw new Error(`Microsoft sign-in stopped: ${answer.error_description ?? answer.error ?? response.status}`);
    }
  }
  throw new Error('The sign-in code expired before it was used. Run this again.');
}

export async function signedInAs(accessToken, fetchImpl = fetch) {
  const response = await fetchImpl(`${graphUrl}/me?$select=mail,userPrincipalName`, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw new Error(`Microsoft Graph answered ${response.status} when reading your profile`);
  }
  const me = await response.json();
  return me.mail ?? me.userPrincipalName;
}

if (isMainModule(import.meta.url)) {
  try {
    const argv = process.argv.slice(2);
    const client = microsoftClient({ argv });
    const sharepointHost = sharepointHostOf({ argv });
    const device = await requestDeviceCode(client);
    process.stdout.write(`${device.message ?? `Visit ${device.verification_uri} and enter ${device.user_code}.`}\n`);
    let signIn = await waitForSignIn(client, device);
    const account = await signedInAs(signIn.access_token);
    if (sharepointHost) {
      const sharepointDevice = await requestDeviceCode(client, fetch, sharepointScope(sharepointHost));
      process.stdout.write(`Now allow SharePoint on ${sharepointHost}. ${sharepointDevice.message ?? `Visit ${sharepointDevice.verification_uri} and enter ${sharepointDevice.user_code}.`}\n`);
      signIn = await waitForSignIn(client, sharepointDevice);
    }
    execFileSync('security', [
      'add-generic-password', '-U', '-a', process.env.USER, '-s', microsoftKeychainItem,
      '-l', 'Microsoft (reply waiter)', '-w', JSON.stringify({ ...client, refresh_token: signIn.refresh_token }),
    ]);
    process.stdout.write(`Signed in as ${account}. Saved to Keychain as ${microsoftKeychainItem}.\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
