#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { isMainModule } from './wake-engine/index.mjs';

const scopes = [
  'https://www.googleapis.com/auth/gmail.metadata',
  'https://www.googleapis.com/auth/calendar.events.readonly',
];

export function clientFrom(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const client = parsed.installed ?? parsed.web ?? parsed;
  if (!client.client_id || !client.client_secret) {
    throw new Error(`${file} has no client_id and client_secret; download the Desktop app client's JSON from Google Cloud`);
  }
  return { client_id: client.client_id, client_secret: client.client_secret };
}

export function consentUrl(client, redirectUri) {
  return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
    client_id: client.client_id,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: scopes.join(' '),
    access_type: 'offline',
    prompt: 'consent',
  })}`;
}

const waitForCode = server =>
  new Promise((resolve, reject) => {
    server.on('request', (request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      const code = url.searchParams.get('code');
      response.end(code ? 'Signed in. You can close this tab.' : 'Sign-in failed. Check the terminal.');
      if (code) {
        resolve(code);
      } else {
        reject(new Error(url.searchParams.get('error') ?? 'no code in the redirect'));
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
  const url = consentUrl(client, redirectUri);
  process.stdout.write(`Opening Google sign-in. If no browser opens, visit:\n${url}\n`);
  execFileSync('open', [url]);
  const code = await waitForCode(server).finally(() => server.close());
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...client, code, redirect_uri: redirectUri, grant_type: 'authorization_code' }),
  });
  const { refresh_token: refreshToken, error } = await response.json();
  if (!refreshToken) {
    process.stderr.write(`Google gave no refresh token (${error ?? response.status}).\n`);
    process.exit(1);
  }
  execFileSync('security', [
    'add-generic-password', '-U', '-a', process.env.USER, '-s', 'reply-waiter-google',
    '-l', 'Google (reply waiter)', '-w', JSON.stringify({ ...client, refresh_token: refreshToken }),
  ]);
  process.stdout.write('Saved to Keychain as reply-waiter-google.\n');
}
