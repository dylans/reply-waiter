import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { claimLock, isMainModule, releaseLock } from './wake-engine/index.mjs';
import { checkDirectory, proxyDir, proxyRequest, readSecret, responseSignature, signature } from './proxy-client.mjs';
import { forward, originPolicy } from './proxy-providers.mjs';

function installationSecret(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  checkDirectory(dir);
  const file = path.join(dir, 'secret');
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
  return readSecret(dir);
}

function authenticated(secret, body, header, seen) {
  if (!/^[a-f0-9]{64}$/.test(header) || !timingSafeEqual(Buffer.from(header), Buffer.from(signature(secret, body)))) return;
  const { nonce, at, request } = JSON.parse(body);
  const now = Date.now();
  if (!Number.isSafeInteger(at) || Math.abs(now - at) > 30000 || typeof nonce !== 'string' || seen.has(nonce)) return;
  for (const [key, expiry] of seen) if (expiry < now) seen.delete(key);
  seen.set(nonce, at + 30000);
  return request;
}

export async function listen(dir = proxyDir(), options) {
  const secret = installationSecret(dir);
  const policy = originPolicy(dir);
  const portFile = path.join(dir, 'port');
  const lock = path.join(dir, 'daemon.lock');
  if (!claimLock(lock)) throw new Error('Proxy already running');
  const seen = new Map();
  const server = http.createServer({ requestTimeout: 10000, headersTimeout: 5000 }, async (req, res) => {
    let verified;
    const finish = (status, headers = new Headers(), data = Buffer.alloc(0)) => {
      if (verified) res.setHeader('x-reply-proof', responseSignature(secret, verified, status, headers, data));
      res.writeHead(status, Object.fromEntries(headers)).end(data);
    };
    try {
      if (
        req.method !== 'POST' ||
        req.url !== '/request' ||
        req.headers.origin ||
        req.headers.host !== '127.0.0.1:' + server.address()?.port
      )
        return finish(403);
      const chunks = [];
      let length = 0;
      for await (const chunk of req) {
        length += chunk.length;
        if (length > 1024 * 1024) return finish(413);
        chunks.push(chunk);
      }
      const request = authenticated(secret, Buffer.concat(chunks).toString('utf8'), req.headers['x-reply-signature'], seen);
      if (!request) return finish(401);
      verified = req.headers['x-reply-signature'];
      if (request.control === 'status') {
        if (!request.origins) return finish(204);
        return finish(200, new Headers({ 'content-type': 'application/json' }), Buffer.from(JSON.stringify(policy().custom)));
      }
      if (request.control === 'stop') {
        finish(204);
        server.close();
        return;
      }
      const response = await forward(request, { ...options, policy });
      const data = Buffer.from(await response.arrayBuffer());
      finish(response.status, response.headers, data);
    } catch {
      finish(502);
    }
  });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    fs.writeFileSync(portFile, String(server.address().port), { mode: 0o600 });
  } catch (error) {
    server.close();
    releaseLock(lock);
    throw error;
  }
  server.once('close', () => {
    fs.rmSync(portFile, { force: true });
    releaseLock(lock);
  });
  return server;
}

const proxyStatus = async () => {
  try {
    const response = await proxyRequest({ control: 'status', origins: true }, AbortSignal.timeout(800));
    if (response.status === 204) return 'Credential proxy running.';
    if (response.ok) {
      const origins = await response.json();
      return ['Credential proxy running.', ...origins.map(origin => 'Allowed custom origin: ' + origin)].join('\n');
    }
  } catch {
    return null;
  }
};

export async function proxyCommand(args) {
  if (args.length !== 1 || !['status', 'stop', 'start'].includes(args[0]))
    throw new Error('usage: reply-waiter proxy start|stop|status');
  const [action] = args;
  const active = await proxyStatus();
  if (action === 'stop' && active) {
    const result = await proxyRequest({ control: 'stop' }, AbortSignal.timeout(3000));
    if (result.status !== 204) throw new Error('Could not stop the credential proxy.');
    for (let i = 0; i < 100 && fs.existsSync(path.join(proxyDir(), 'daemon.lock')); i++) await wait(30);
    if (fs.existsSync(path.join(proxyDir(), 'daemon.lock'))) throw new Error('Proxy is finishing a request. Check status again.');
    return 'Credential proxy stopped.';
  }
  if (action !== 'start' || active) return active ?? 'Credential proxy stopped.';
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve'], {
    detached: true,
    stdio: 'ignore',
    env: { HOME: homedir(), PATH: '/usr/bin:/bin', USER: process.env.USER },
  });
  child.unref();
  for (let i = 0; i < 100; i++) {
    await wait(40);
    if (await proxyStatus()) return 'Credential proxy running. Set REPLY_WAITER_PROXY=1 in the hook environment.';
    if (child.exitCode !== null) break;
  }
  throw new Error('Proxy did not start. Check the proxy directory permissions and local network access.');
}

const escapeXml = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
export function loginItem(home, dir, dryRun) {
  const label = 'com.reply-waiter.credential-proxy';
  const file = path.join(home, 'Library', 'LaunchAgents', label + '.plist');
  const params = [process.execPath, path.join(dir, 'credential-proxy.mjs'), 'serve'].map(
    arg => '<string>' + escapeXml(arg) + '</string>'
  );
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    '<key>Label</key><string>' + label + '</string>',
    '<key>ProgramArguments</key><array>' + params.join('') + '</array>',
    '<key>RunAtLoad</key><true/>',
    '</dict></plist>',
    '',
  ].join('\n');
  if (!dryRun) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, plist, { mode: 0o600, flag: 'wx' });
    else if (fs.readFileSync(file, 'utf8') !== plist) throw new Error('Existing login item differs. Review ' + file);
  }
  return (dryRun ? 'Would register' : 'Registered') + ' credential proxy for next macOS login at ' + file;
}

if (isMainModule(import.meta.url) && process.argv[2] === 'serve') {
  try {
    const server = await listen();
    process.once('SIGTERM', () => server.close());
    process.once('SIGINT', () => server.close());
  } catch {
    process.stderr.write('Credential proxy could not start.\n');
    process.exitCode = 1;
  }
}
