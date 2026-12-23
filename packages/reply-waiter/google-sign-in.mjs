#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { driveScope } from './drive-comments.mjs';
import { saveKeychainItem } from './keychain-save.mjs';
import { isMainModule } from './wake-engine/index.mjs';

const scopes = [
  'https://www.googleapis.com/auth/gmail.metadata',
  'https://www.googleapis.com/auth/calendar.events.readonly',
  driveScope,
];

function clientFrom(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const client = parsed.installed ?? parsed.web ?? parsed;
  if (!client.client_id || !client.client_secret) {
    throw new Error(`${file} has no client_id and client_secret; download the Desktop app client's JSON from Google Cloud`);
  }
  return { client_id: client.client_id, client_secret: client.client_secret };
}

export function signInAttempt() {
  const verifier = randomBytes(48).toString('base64url');
  return { state: randomBytes(24).toString('base64url'), verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

export function consentUrl(client, redirectUri, { state, challenge }) {
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })}`;
}

export const savedCredential = (client, { refresh_token, scope }) => ({ ...client, refresh_token, scope: scope ?? '' });

export const missingScopes = granted => scopes.filter(scope => !String(granted ?? '').split(/\s+/).includes(scope));

export const waitForCode = (server, state) =>
  new Promise((resolve, reject) => {
    server.on('request', (request, response) => {
      const params = URL.parse(request.url, 'http://127.0.0.1')?.searchParams;
      if (params?.get('state') !== state || !(params.has('code') || params.has('error'))) {
        response.writeHead(404).end();
        return;
      }
      const code = params.get('code');
      response.end(code ? 'Signed in. You can close this tab.' : 'Sign-in failed. Check the terminal.');
      if (code) {
        resolve(code);
      } else {
        reject(new Error(params.get('error') ?? 'no code in the redirect'));
      }
    });
  });

if (isMainModule(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    process.stderr.write('Usage: node google-sign-in.mjs <client_secret_….json>\n');
    process.exit(1);
  }
  const client = clientFrom(file);
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;
  const attempt = signInAttempt();
  const url = consentUrl(client, redirectUri, attempt);
  process.stdout.write(`Opening Google sign-in. If no browser opens, visit:\n${url}\n`);
  execFileSync('open', [url]);
  const code = await waitForCode(server, attempt.state).finally(() => server.close());
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...client, code, redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: attempt.verifier }),
  });
  const granted = await response.json();
  if (!granted.refresh_token) {
    process.stderr.write(`Google gave no refresh token (${granted.error ?? response.status}).\n`);
    process.exit(1);
  }
  saveKeychainItem({
    service: 'reply-waiter-google', label: 'Google (reply waiter)', account: process.env.USER,
    secret: JSON.stringify(savedCredential(client, granted)),
  });
  process.stdout.write('Saved to Keychain as reply-waiter-google.\n');
  const unchecked = missingScopes(granted.scope);
  if (unchecked.length > 0) {
    process.stdout.write(`Not granted, so those sources stay quiet: ${unchecked.join(', ')}. Run this again and keep every box checked to watch them.\n`);
  }
}
