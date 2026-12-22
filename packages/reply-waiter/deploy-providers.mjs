import { configuredOrigin, proxyEnabled, proxyGithub } from './proxy-client.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { gitlabFetch } from './gitlab-fetch.mjs';

export const providerNames = {
  'github-deployments': 'GitHub Deployments',
  'github-actions': 'GitHub Actions',
  gitlab: 'GitLab',
  vercel: 'Vercel',
  netlify: 'Netlify',
  flux: 'Flux',
  kargo: 'Kargo',
  fly: 'Fly.io',
  render: 'Render',
  railway: 'Railway',
  'cloudflare-workers': 'Cloudflare Workers',
  'cloudflare-pages': 'Cloudflare Pages',
  carlos: 'CARLOS',
};

export const commandOnlyProviders = new Set(['fly', 'cloudflare-workers', 'carlos']);

export const shortSha = sha => (sha ? String(sha).slice(0, 7) : null);

const pending = { state: 'pending' };
const succeeded = (fields = {}) => ({ state: 'succeeded', ...fields });
const failed = (detail, fields = {}) => ({ state: 'failed', detail, ...fields });

export function githubDeploymentStatus(statuses) {
  const latest = [...(statuses ?? [])].sort((a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0))[0];
  if (!latest) {
    return pending;
  }
  const url = latest.environment_url || latest.log_url || latest.target_url || null;
  if (latest.state === 'success') {
    return succeeded({ url });
  }
  if (['failure', 'error'].includes(latest.state)) {
    return failed(latest.description || `deployment ${latest.state}`, { url });
  }
  return pending;
}

const failedConclusions = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure']);

export function githubActionsStatus(runs, workflow = null) {
  const chosen = (runs ?? []).filter(run => !workflow || run.workflowName === workflow || run.name === workflow);
  if (chosen.length === 0 || chosen.some(run => run.status !== 'completed')) {
    return pending;
  }
  const broken = chosen.find(run => failedConclusions.has(run.conclusion));
  if (broken) {
    return failed(`${broken.workflowName || broken.name} ${broken.conclusion.replace(/_/g, ' ')}`, { url: broken.url ?? null });
  }
  if (chosen.some(run => run.conclusion === 'action_required')) return pending;
  return succeeded({ url: chosen[0].url ?? null });
}

export function gitlabDeploymentStatus(deployments, { sha = null, pipeline = null, environment = null } = {}) {
  const match = (deployments ?? []).find(
    deployment =>
      (!environment || deployment.environment?.name === environment) &&
      (pipeline ? String(deployment.deployable?.pipeline?.id) === String(pipeline) : deployment.sha === sha),
  );
  if (!match) {
    return pending;
  }
  const fields = { url: match.deployable?.web_url ?? match.environment?.external_url ?? null, environment: match.environment?.name ?? null, sha: match.sha ?? null };
  if (match.status === 'success') {
    return succeeded(fields);
  }
  if (['failed', 'canceled'].includes(match.status)) {
    const reason = match.deployable?.failure_reason?.replace(/_/g, ' ');
    return failed(match.status === 'canceled' ? 'was canceled' : reason || `${match.deployable?.name ?? 'deploy job'} failed`, fields);
  }
  return pending;
}

export function vercelStatus(deployment) {
  if (!deployment) {
    return pending;
  }
  const state = deployment.readyState ?? deployment.state;
  const url = deployment.url ? `https://${deployment.url.replace(/^https?:\/\//, '')}` : null;
  const sha = deployment.meta?.githubCommitSha ?? deployment.meta?.gitlabCommitSha ?? null;
  if (state === 'READY') {
    return succeeded({ url, sha });
  }
  if (state === 'ERROR') {
    return failed(deployment.errorMessage || 'build failed', { url, sha });
  }
  if (state === 'CANCELED') {
    return failed('was canceled', { url, sha });
  }
  return pending;
}

export function netlifyStatus(deploy) {
  if (!deploy) {
    return pending;
  }
  const url = deploy.deploy_ssl_url || deploy.ssl_url || deploy.deploy_url || null;
  if (deploy.state === 'ready') {
    return succeeded({ url, sha: deploy.commit_ref ?? null });
  }
  if (['error', 'rejected'].includes(deploy.state)) {
    return failed(deploy.error_message || `deploy ${deploy.state}`, { url, sha: deploy.commit_ref ?? null });
  }
  return pending;
}

const readyCondition = resource => (resource?.status?.conditions ?? []).find(condition => condition.type === 'Ready') ?? null;

const stillWorking = new Set(['Progressing', 'ProgressingWithRetry', 'DependencyNotReady', 'Reconciling']);

const fluxSnapshot = resource => {
  const ready = readyCondition(resource);
  return {
    ready: ready?.status ?? 'Unknown',
    applied: resource?.status?.lastAppliedRevision ?? null,
    attempted: resource?.status?.lastAttemptedRevision ?? null,
  };
};

export function fluxStatus(resource, { sha = null, baseline = null } = {}) {
  const ready = readyCondition(resource);
  const now = fluxSnapshot(resource);
  const working = !ready || ready.status === 'Unknown' || stillWorking.has(ready.reason);
  const brokenDetail = ready?.message || ready?.reason || 'not ready';
  if (sha) {
    if (now.ready === 'True' && now.applied?.includes(sha)) {
      return succeeded({ ref: now.applied });
    }
    if (now.ready === 'False' && !working && now.attempted?.includes(sha)) {
      return failed(brokenDetail, { ref: now.attempted });
    }
    return pending;
  }
  if (!baseline) {
    return { state: 'pending', baseline: now };
  }
  if (now.ready === 'True' && (now.applied !== baseline.applied || baseline.ready !== 'True')) {
    return succeeded({ ref: now.applied });
  }
  if (now.ready === 'False' && !working && (now.attempted !== baseline.attempted || baseline.ready !== 'False')) {
    return failed(brokenDetail, { ref: now.attempted });
  }
  return pending;
}

const promotionCommits = promotion => [
  ...(promotion?.status?.freight?.commits ?? []),
  ...Object.values(promotion?.status?.freightCollection?.items ?? {}).flatMap(item => item.commits ?? []),
];

export function chooseKargoPromotion(promotions, { name = null, stage = null, sha = null, since = null } = {}) {
  const startedAt = since ? Date.parse(since) - 60 * 1000 : 0;
  return (
    (promotions ?? [])
      .filter(promotion => !name || promotion.metadata?.name === name)
      .filter(promotion => !stage || promotion.spec?.stage === stage)
      .filter(promotion => name || Date.parse(promotion.metadata?.creationTimestamp ?? 0) >= startedAt)
      .filter(promotion => !sha || promotionCommits(promotion).some(commit => commit.id === sha))
      .sort((a, b) => Date.parse(b.metadata?.creationTimestamp ?? 0) - Date.parse(a.metadata?.creationTimestamp ?? 0))[0] ?? null
  );
}

export function kargoStatus(promotion) {
  if (!promotion) {
    return pending;
  }
  const fields = { environment: promotion.spec?.stage ?? null, ref: promotion.spec?.freight ?? null };
  const phase = promotion.status?.phase;
  if (phase === 'Succeeded') {
    return succeeded(fields);
  }
  if (['Failed', 'Errored'].includes(phase)) {
    return failed(promotion.status?.message || `promotion ${phase.toLowerCase()}`, fields);
  }
  if (phase === 'Aborted') {
    return failed(promotion.status?.message || 'was aborted', fields);
  }
  return pending;
}

const fluxKinds = {
  kustomization: 'kustomizations.kustomize.toolkit.fluxcd.io',
  helmrelease: 'helmreleases.helm.toolkit.fluxcd.io',
};

const kargoPromotions = 'promotions.kargo.akuity.io';

export const clusterArgs = target => [
  ...(target.kubeconfig ? ['--kubeconfig', target.kubeconfig] : []),
  ...(target.context ? ['--context', target.context] : []),
];

export class KubectlProblem extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export function kubectlProblem(error) {
  const text = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
  if (error?.code === 'ENOENT') {
    return new KubectlProblem('missing', 'kubectl is not installed or not on PATH');
  }
  if (/doesn't have a resource type|no matches for kind|could not find the requested resource/i.test(text)) {
    return new KubectlProblem('no-crd', 'the cluster has no such resource type installed');
  }
  if (/NotFound|not found/.test(text) && !/context/i.test(text)) {
    return new KubectlProblem('not-found', 'the resource was not found');
  }
  return new KubectlProblem('unreachable', 'the cluster could not be reached with that kubeconfig and context');
}

export function makeKubectl(run = execFileSync) {
  return (target, args) => {
    try {
      return JSON.parse(
        run('kubectl', [...clusterArgs(target), ...args, '-o', 'json'], {
          encoding: 'utf8',
          maxBuffer: 64 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 20 * 1000,
        }),
      );
    } catch (error) {
      throw kubectlProblem(error);
    }
  };
}

function githubDeployRead(args) {
  const gh = proxyGithub();
  if (args[0] === 'api') return gh.page(args[1]);
  const repo = args[args.indexOf('--repo') + 1];
  if (args[0] === 'run') {
    const sha = args[args.indexOf('--commit') + 1];
    const runs = gh(`repos/${repo}/actions/runs?head_sha=${encodeURIComponent(sha)}&per_page=100`);
    return runs.flatMap(page => page.workflow_runs.map(run => ({ ...run, workflowName: run.name, url: run.html_url })));
  }
  const ref = args[2];
  const pulls = /^\d+$/.test(ref) ? gh(`repos/${repo}/pulls/${ref}`)
    : gh(`repos/${repo}/pulls?state=all&head=${encodeURIComponent(repo.split('/')[0] + ':' + ref)}`);
  const pull = pulls[0];
  if (!pull) throw new Error('Cannot read pull request');
  return { state: pull.merged_at ? 'MERGED' : pull.state.toUpperCase(), mergeCommit: { oid: pull.merge_commit_sha }, baseRefName: pull.base.ref };
}

export function makeGhJson(run) {
  if (!run && proxyEnabled()) return githubDeployRead;
  run ??= execFileSync;
  return args =>
    JSON.parse(
      run('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30 * 1000 }) || 'null',
    );
}

const namespaceArgs = namespace => (namespace ? ['-n', namespace] : ['-A']);

const byName = (list, name) => (list?.items ?? []).find(item => item.metadata?.name === name) ?? null;

async function fluxCheck(watch, { kubectl }) {
  const { target } = watch;
  const kind = fluxKinds[target.kind] ?? fluxKinds.kustomization;
  const resource = byName(kubectl(target, ['get', kind, ...namespaceArgs(target.namespace)]), target.name);
  if (!resource) {
    throw new KubectlProblem('not-found', `${target.kind ?? 'kustomization'} ${target.name} was not found`);
  }
  return fluxStatus(resource, { sha: watch.sha, baseline: watch.baseline });
}

async function kargoCheck(watch, { kubectl }) {
  const { target } = watch;
  const promotions = kubectl(target, ['get', kargoPromotions, ...namespaceArgs(target.project)]);
  const promotion = chooseKargoPromotion(promotions?.items, { name: target.promotion, stage: target.stage, sha: watch.sha, since: watch.startedAt });
  if (!promotion && target.promotion) {
    throw new KubectlProblem('not-found', `promotion ${target.promotion} was not found`);
  }
  return kargoStatus(promotion);
}

async function githubDeploymentsCheck(watch, { gh }) {
  const { target } = watch;
  const query = new URLSearchParams({ sha: watch.sha, ...(target.environment ? { environment: target.environment } : {}) });
  const deployments = gh(['api', `repos/${target.repo}/deployments?${query}`]) ?? [];
  const newest = [...deployments].sort((a, b) => Date.parse(b.created_at ?? 0) - Date.parse(a.created_at ?? 0))[0];
  if (!newest) {
    return pending;
  }
  const status = githubDeploymentStatus(gh(['api', `repos/${target.repo}/deployments/${newest.id}/statuses`]));
  return { ...status, environment: newest.environment ?? null };
}

async function githubActionsCheck(watch, { gh }) {
  const { target } = watch;
  const runs = gh(['run', 'list', '--repo', target.repo, '--commit', watch.sha, '--json', 'databaseId,name,workflowName,status,conclusion,url']);
  return githubActionsStatus(runs, target.workflow ?? null);
}

const jsonFrom = async (response, service) => {
  if (!response.ok) {
    throw new Error(`${service} answered ${response.status}`);
  }
  return response.json();
};

export function gitlabBase(target) {
  const host = target.host ?? 'https://gitlab.com';
  const proxied = proxyEnabled();
  const origin = proxied ? configuredOrigin(host, true) : host.replace(/\/+$/, '');
  if (proxied && !origin) throw new SetupProblem('invalid-host', 'Invalid GitLab deploy host in deploy.json');
  return `${origin}/api/v4/projects/${encodeURIComponent(target.repo)}`;
}

async function gitlabCheck(watch, { fetchImpl, credentialFor }) {
  const { target } = watch;
  const query = new URLSearchParams({ order_by: 'created_at', sort: 'desc', per_page: '50', ...(target.environment ? { environment: target.environment } : {}) });
  const deployments = await jsonFrom(
    await gitlabFetch(`${gitlabBase(target)}/deployments?${query}`, credentialFor('gitlab', target), fetchImpl),
    'GitLab',
  );
  return gitlabDeploymentStatus(deployments, { sha: watch.sha, pipeline: target.pipeline ?? null, environment: target.environment ?? null });
}

const vercelApi = 'https://api.vercel.com';

const vercelTeam = target => (target.team ? (target.team.startsWith('team_') ? { teamId: target.team } : { slug: target.team }) : {});

async function vercelCheck(watch, { fetchImpl, credentialFor }) {
  const { target } = watch;
  const headers = { authorization: `Bearer ${credentialFor('vercel', target)}` };
  if (target.deployment) {
    const query = new URLSearchParams(vercelTeam(target));
    const url = `${vercelApi}/v13/deployments/${encodeURIComponent(target.deployment)}${query.size ? `?${query}` : ''}`;
    return vercelStatus(await jsonFrom(await fetchImpl(url, { headers, signal: AbortSignal.timeout(30 * 1000) }), 'Vercel'));
  }
  const query = new URLSearchParams({ projectId: target.project, 'meta-githubCommitSha': watch.sha, limit: '5', ...vercelTeam(target) });
  const { deployments = [] } = await jsonFrom(await fetchImpl(`${vercelApi}/v6/deployments?${query}`, { headers, signal: AbortSignal.timeout(30 * 1000) }), 'Vercel');
  return vercelStatus(deployments[0]);
}

const netlifyApi = 'https://api.netlify.com/api/v1';

async function netlifyCheck(watch, { fetchImpl, credentialFor }) {
  const { target } = watch;
  const headers = { authorization: `Bearer ${credentialFor('netlify', target)}` };
  if (target.deployment) {
    return netlifyStatus(await jsonFrom(await fetchImpl(`${netlifyApi}/deploys/${encodeURIComponent(target.deployment)}`, { headers, signal: AbortSignal.timeout(30 * 1000) }), 'Netlify'));
  }
  const deploys = await jsonFrom(
    await fetchImpl(`${netlifyApi}/sites/${encodeURIComponent(target.site)}/deploys?per_page=20`, { headers, signal: AbortSignal.timeout(30 * 1000) }),
    'Netlify',
  );
  return netlifyStatus(deploys.find(deploy => deploy.commit_ref === watch.sha));
}

export const signedInCli = 'signed-in-cli';

export class SetupProblem extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const signedOutText = /auth login|wrangler login|not authenticated|not logged in|no access token|unauthorized|CLOUDFLARE_API_TOKEN/i;

export function makeCli(run = execFileSync) {
  return (command, args, { cwd, env = {} } = {}) => {
    let text;
    try {
      text = run(command, args, {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60 * 1000,
        ...(cwd ? { cwd } : {}),
        env: { ...process.env, ...env },
      });
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new SetupProblem('missing', `${path.basename(command)} is not installed or not on PATH`);
      }
      if (signedOutText.test(`${error?.stderr ?? ''} ${error?.stdout ?? ''}`)) {
        throw new SetupProblem('signed-out', `${path.basename(command)} is not signed in`);
      }
      throw new Error(`${path.basename(command)} ${args[0]} failed: ${String(error?.stderr ?? error?.message ?? '').trim().split('\n').at(-1)}`);
    }
    return JSON.parse(text || 'null');
  };
}

export function makeCarlos(run = execFileSync) {
  return (args, { cwd, env = {} } = {}) => {
    try {
      const stdout = run('carlos', args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60 * 1000,
        ...(cwd && fs.existsSync(cwd) ? { cwd } : {}),
        env: { ...process.env, ...env },
      });
      return { code: 0, stdout, stderr: '' };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new SetupProblem('missing', 'carlos is not installed or not on PATH');
      }
      return { code: error?.status ?? null, stdout: String(error?.stdout ?? ''), stderr: String(error?.stderr ?? '') };
    }
  };
}

export class StatusUnread extends Error {}

const carlosStates = { 0: ['succeeded'], 1: ['untracked'], 3: ['running', 'unknown'], 4: ['not_current'], 5: ['failed'] };

const carlosStatusArgs = ({ app, channel, build, console: origin, destination, account, accountId, host }) => [
  'rollout', 'status', '--json', '--app', app, '--channel', channel,
  ...Object.entries({ '--console': origin, '--destination': destination, '--account': account, '--account-id': accountId, '--host': host })
    .filter(([, value]) => value)
    .flat(),
  build,
];

const jsonLine = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const seenPromoted = watch => watch.target.result !== 'proposed' || ['running', 'unknown'].includes(watch.progress);

function carlosCheck(watch, { carlos }) {
  const { target } = watch;
  const { code, stdout, stderr } = carlos(carlosStatusArgs(target), { cwd: target.cwd, env: target.env });
  const said = stderr.trim().split('\n').at(-1);
  if (code === 2) {
    throw new SetupProblem('usage', 'this carlos did not accept `carlos rollout status`');
  }
  const status = jsonLine(stdout);
  if (!status && code === 1) {
    if (signedOutText.test(stderr)) {
      throw new SetupProblem('signed-out', 'carlos is not signed in to that console');
    }
    if (!seenPromoted(watch) && /serves no build yet/.test(stderr)) {
      return { ...pending, progress: 'not_current' };
    }
  }
  if (!carlosStates[code]?.includes(status?.state)) {
    throw new StatusUnread(said || `carlos rollout status gave no usable answer (exit ${code ?? 'unknown'})`);
  }
  if (code === 0) {
    return succeeded();
  }
  if (code === 5) {
    return failed(status.reason || 'the rollout failed');
  }
  if (code === 3 || (code === 4 && !seenPromoted(watch))) {
    return { ...pending, progress: status.state };
  }
  const reason = status.reason ? `: ${status.reason}` : '';
  return {
    state: 'unresolved',
    detail: code === 4 ? `is no longer the current build${reason}` : `can't be followed by CARLOS${reason}`,
  };
}

const startedSince = since => (since ? Date.parse(since) - 60 * 1000 : 0);

const newestSince = (items, createdOf, since) =>
  (items ?? [])
    .filter(item => Date.parse(createdOf(item) ?? 0) >= startedSince(since))
    .sort((a, b) => Date.parse(createdOf(b) ?? 0) - Date.parse(createdOf(a) ?? 0))[0] ?? null;

const tokenEnv = (name, credential) => (credential && credential !== signedInCli ? { [name]: credential } : {});

function chooseFlyRelease(releases, since) {
  return newestSince(releases, release => release.CreatedAt, since);
}

export function flyStatus(release, app) {
  if (!release) {
    return pending;
  }
  const fields = { ref: `${app} v${release.Version}`, url: `https://fly.io/apps/${app}` };
  if (release.Status === 'complete') {
    return succeeded(fields);
  }
  if (release.Status === 'failed') {
    return failed(release.Metadata?.PostDeploymentInfo?.Error || release.Description || 'release failed', fields);
  }
  if (release.Status === 'interrupted') {
    return failed('was interrupted', fields);
  }
  return pending;
}

async function flyCheck(watch, { cli, credentialFor }) {
  const { target } = watch;
  const releases = cli(target.cli ?? 'flyctl', ['releases', '--app', target.app, '--json'], { env: tokenEnv('FLY_API_TOKEN', credentialFor('fly', target)) });
  return flyStatus(chooseFlyRelease(releases, watch.startedAt), target.app);
}

const renderFailures = {
  build_failed: 'build failed',
  update_failed: 'update failed',
  pre_deploy_failed: 'pre-deploy command failed',
  canceled: 'was canceled',
};

export function renderStatus(deploy) {
  if (!deploy) {
    return pending;
  }
  const fields = { sha: deploy.commit?.id ?? null, ref: deploy.id ?? null };
  if (deploy.status === 'live') {
    return succeeded(fields);
  }
  if (deploy.status === 'deactivated') {
    return succeeded({ ...fields, detail: 'went live, then a newer deploy replaced it' });
  }
  if (renderFailures[deploy.status]) {
    return failed(renderFailures[deploy.status], fields);
  }
  return pending;
}

const renderApi = 'https://api.render.com/v1';

async function renderCheck(watch, { fetchImpl, credentialFor }) {
  const { target } = watch;
  const headers = { authorization: `Bearer ${credentialFor('render', target)}`, accept: 'application/json' };
  const service = `${renderApi}/services/${encodeURIComponent(target.service)}/deploys`;
  if (target.deployment) {
    return renderStatus(await jsonFrom(await fetchImpl(`${service}/${encodeURIComponent(target.deployment)}`, { headers, signal: AbortSignal.timeout(30 * 1000) }), 'Render'));
  }
  const listed = await jsonFrom(await fetchImpl(`${service}?limit=20`, { headers, signal: AbortSignal.timeout(30 * 1000) }), 'Render');
  const deploys = (listed ?? []).map(item => item.deploy).filter(Boolean);
  const chosen = watch.sha ? deploys.find(deploy => deploy.commit?.id === watch.sha) : newestSince(deploys, deploy => deploy.createdAt, watch.startedAt);
  return renderStatus(chosen);
}

export function railwayStatus(deployment) {
  if (!deployment) {
    return pending;
  }
  const fields = { sha: deployment.meta?.commitHash ?? null, url: deployment.staticUrl ? `https://${deployment.staticUrl}` : null };
  if (['SUCCESS', 'SLEEPING'].includes(deployment.status)) {
    return succeeded(fields);
  }
  if (deployment.status === 'SKIPPED') {
    return succeeded({ ...fields, detail: 'skipped, nothing new to deploy' });
  }
  if (deployment.status === 'FAILED') {
    return failed('build or deploy failed', fields);
  }
  if (deployment.status === 'CRASHED') {
    return failed('crashed after it started', fields);
  }
  if (['REMOVED', 'REMOVING'].includes(deployment.status)) {
    return failed('was removed before it went live', fields);
  }
  return pending;
}

const railwayApi = 'https://backboard.railway.com/graphql/v2';

const railwayFields = 'id status createdAt staticUrl meta';

export const railwayQueries = {
  one: `query deployment($id: String!) { deployment(id: $id) { ${railwayFields} } }`,
  list: `query deployments($input: DeploymentListInput!, $first: Int) { deployments(input: $input, first: $first) { edges { node { ${railwayFields} } } } }`,
};

async function railwayQuery(query, variables, { fetchImpl, credentialFor }, target) {
  const response = await fetchImpl(railwayApi, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...credentialFor('railway', target) },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(30 * 1000),
  });
  const { data, errors } = await jsonFrom(response, 'Railway');
  if (errors?.length) {
    if (errors.some(error => /not authorized|unauthorized|unauthenticated/i.test(error.message ?? ''))) {
      throw new Error('Railway answered 403');
    }
    throw new Error(`Railway answered ${errors[0].message}`);
  }
  return data;
}

async function railwayCheck(watch, tools) {
  const { target } = watch;
  if (target.deployment) {
    return railwayStatus((await railwayQuery(railwayQueries.one, { id: target.deployment }, tools, target))?.deployment);
  }
  const input = { serviceId: target.service, ...(target.environmentId ? { environmentId: target.environmentId } : {}) };
  const data = await railwayQuery(railwayQueries.list, { input, first: 20 }, tools, target);
  const deployments = (data?.deployments?.edges ?? []).map(edge => edge.node);
  const chosen = watch.sha ? deployments.find(deployment => deployment.meta?.commitHash === watch.sha) : newestSince(deployments, deployment => deployment.createdAt, watch.startedAt);
  return railwayStatus(chosen);
}

function chooseWorkerDeployment(deployments, since) {
  return newestSince(deployments, deployment => deployment.created_on, since);
}

export function workersStatus(deployment, worker) {
  if (!deployment) {
    return pending;
  }
  const version = deployment.versions?.[0]?.version_id;
  return succeeded({ ref: version ? `${worker} version ${version.slice(0, 8)}` : worker });
}

const localWrangler = (cwd, exists) => {
  const local = cwd ? path.join(cwd, 'node_modules', '.bin', 'wrangler') : null;
  return local && exists(local) ? local : 'wrangler';
};

async function workersCheck(watch, { cli, credentialFor, exists = fs.existsSync }) {
  const { target } = watch;
  const env = { ...tokenEnv('CLOUDFLARE_API_TOKEN', credentialFor('cloudflare-workers', target)), ...(target.account ? { CLOUDFLARE_ACCOUNT_ID: target.account } : {}) };
  const deployments = cli(localWrangler(target.cwd, exists), ['deployments', 'list', '--name', target.worker, '--json'], { cwd: target.cwd, env });
  return workersStatus(chooseWorkerDeployment(deployments, watch.startedAt), target.worker);
}

export function pagesStatus(deployment) {
  if (!deployment) {
    return pending;
  }
  const stage = deployment.latest_stage ?? {};
  const fields = { url: deployment.url ?? null, sha: deployment.deployment_trigger?.metadata?.commit_hash ?? null, environment: deployment.environment ?? null };
  if (stage.status === 'failure') {
    return failed(`${stage.name ?? 'deploy'} stage failed`, fields);
  }
  if (stage.status === 'canceled') {
    return failed('was canceled', fields);
  }
  if (stage.name === 'deploy' && stage.status === 'success') {
    return succeeded(fields);
  }
  if (stage.status === 'skipped') {
    return succeeded({ ...fields, detail: `${stage.name ?? 'deploy'} stage skipped` });
  }
  return pending;
}

const cloudflareApi = 'https://api.cloudflare.com/client/v4';

async function pagesCheck(watch, { fetchImpl, credentialFor }) {
  const { target } = watch;
  if (!target.account) {
    throw new SetupProblem('no-account', 'it needs the Cloudflare account id: set `account` on the cloudflare-pages target in deploy.json');
  }
  const headers = { authorization: `Bearer ${credentialFor('cloudflare-pages', target)}` };
  const base = `${cloudflareApi}/accounts/${encodeURIComponent(target.account)}/pages/projects/${encodeURIComponent(target.project)}/deployments`;
  if (target.deployment) {
    const { result } = await jsonFrom(await fetchImpl(`${base}/${encodeURIComponent(target.deployment)}`, { headers, signal: AbortSignal.timeout(30 * 1000) }), 'Cloudflare');
    return pagesStatus(result);
  }
  const { result = [] } = await jsonFrom(await fetchImpl(`${base}?per_page=25`, { headers, signal: AbortSignal.timeout(30 * 1000) }), 'Cloudflare');
  const forCommit = watch.sha ? (result ?? []).filter(deployment => deployment.deployment_trigger?.metadata?.commit_hash === watch.sha) : result;
  return pagesStatus(newestSince(forCommit, deployment => deployment.created_on, watch.sha ? null : watch.startedAt));
}

const checks = {
  'github-deployments': githubDeploymentsCheck,
  'github-actions': githubActionsCheck,
  gitlab: gitlabCheck,
  vercel: vercelCheck,
  netlify: netlifyCheck,
  flux: fluxCheck,
  kargo: kargoCheck,
  fly: flyCheck,
  render: renderCheck,
  railway: railwayCheck,
  'cloudflare-workers': workersCheck,
  'cloudflare-pages': pagesCheck,
  carlos: carlosCheck,
};

const findsDeployBySha = {
  'github-deployments': () => true,
  'github-actions': () => true,
  gitlab: target => !target.pipeline,
  vercel: target => !target.deployment,
  netlify: target => !target.deployment,
};

export const needsSha = watch => findsDeployBySha[watch.provider]?.(watch.target) ?? false;

export function checkDeploy(watch, tools) {
  const check = checks[watch.provider];
  if (!check) {
    return Promise.reject(new Error(`unknown deploy provider ${watch.provider}`));
  }
  return check(watch, tools);
}
