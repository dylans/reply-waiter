import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkDeploy } from '../deploy-providers.mjs';
import { resolveGitlabMerge } from '../deploy-watcher.mjs';
import { gitlabFetch } from '../gitlab-fetch.mjs';
import { claimReview, parseTarget, readClaims } from '../review-claims.mjs';

const gitlabConfig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-gitlab-hosts-')), 'gitlab.json');
fs.writeFileSync(gitlabConfig, JSON.stringify({ projects: [{ host: 'gitlab.example.com' }] }));
process.env.REPLY_WAITER_GITLAB_CONFIG = gitlabConfig;

const answer = (status, body = null) => ({ ok: status < 300, status, headers: new Headers(), json: async () => body });

const oauthOnly = (token, bodyFor) => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : null });
    return init.headers?.authorization === `Bearer ${token}` ? answer(init.method === 'POST' ? 201 : 200, bodyFor(url, init)) : answer(401);
  };
  return { fetchImpl, calls };
};

test('every GitLab call goes through one helper: Bearer first, then a private token once on a 401', async () => {
  const sent = [];
  const privateOnly = async (url, init) => {
    sent.push(Object.keys(init.headers).filter(name => name !== 'content-type'));
    return init.headers['private-token'] === 'pat-1' ? answer(200, {}) : answer(401);
  };
  const response = await gitlabFetch('https://gitlab.example.com/api/v4/user', 'pat-1', privateOnly, { method: 'POST', headers: { 'content-type': 'application/json' } });
  assert.equal(response.status, 200);
  assert.deepEqual(sent, [['authorization'], ['private-token']]);
});

test('the deploy watcher reads GitLab deployments with an OAuth token from glab', async () => {
  const sha = 'abc123';
  const { fetchImpl, calls } = oauthOnly('oauth-deploy', () => [{ sha, status: 'success', environment: { name: 'staging' }, deployable: { web_url: 'https://gitlab.example.com/acme/api/-/jobs/1' } }]);
  const status = await checkDeploy(
    { provider: 'gitlab', sha, target: { host: 'https://gitlab.example.com', repo: 'acme/api', environment: 'staging' } },
    { fetchImpl, credentialFor: () => 'oauth-deploy' },
  );
  assert.equal(status.state, 'succeeded');
  assert.match(calls[0].url, /^https:\/\/gitlab\.example\.com\/api\/v4\/projects\/acme%2Fapi\/deployments\?/);
});

test('the deploy watcher finds a merged GitLab merge request with an OAuth token from glab', async () => {
  const { fetchImpl } = oauthOnly('oauth-merge', () => ({ state: 'merged', merge_commit_sha: 'm1', target_branch: 'main', merged_at: '2026-12-14T12:00:00Z' }));
  const merge = await resolveGitlabMerge({ via: 'gitlab', host: 'https://gitlab.example.com', repo: 'acme/api', pull: '12' }, { fetchImpl, credentialFor: () => 'oauth-merge' });
  assert.deepEqual(merge, { state: 'merged', sha: 'm1', branch: 'main', mergedAt: '2026-12-14T12:00:00Z' });
});

test('the 👀 review claim reads, adds and sends JSON to GitLab with an OAuth token from glab', async () => {
  const target = parseTarget('https://gitlab.example.com/acme/app/-/merge_requests/7');
  const { fetchImpl, calls } = oauthOnly('oauth-eyes', (url, init) => {
    if (url.endsWith('/api/v4/user')) return { username: 'me' };
    if (init.method === 'POST') return { id: 9 };
    return /[?&]page=1(&|$)/.test(url) ? [] : [];
  });
  assert.deepEqual((await readClaims(target, { token: 'oauth-eyes', fetchImpl, now: '2026-12-14T12:00:00Z' })).claims, []);
  assert.equal(await claimReview(target, { token: 'oauth-eyes', fetchImpl }), 'claimed');
  const post = calls.find(call => call.method === 'POST');
  assert.deepEqual(post.body, { name: 'eyes' });
  assert.equal(post.headers['content-type'], 'application/json');
});
