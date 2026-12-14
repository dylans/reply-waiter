import { execFileSync } from 'node:child_process';

export const providerNames = {
  'github-deployments': 'GitHub Deployments',
  'github-actions': 'GitHub Actions',
  gitlab: 'GitLab',
  vercel: 'Vercel',
  netlify: 'Netlify',
  flux: 'Flux',
  kargo: 'Kargo',
};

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

const failedConclusions = new Set(['failure', 'timed_out', 'cancelled', 'startup_failure', 'action_required']);

export function githubActionsStatus(runs, workflow = null) {
  const chosen = (runs ?? []).filter(run => !workflow || run.workflowName === workflow || run.name === workflow);
  if (chosen.length === 0 || chosen.some(run => run.status !== 'completed')) {
    return pending;
  }
  const broken = chosen.find(run => failedConclusions.has(run.conclusion));
  if (broken) {
    return failed(`${broken.workflowName || broken.name} ${broken.conclusion.replace(/_/g, ' ')}`, { url: broken.url ?? null });
  }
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

export const fluxSnapshot = resource => {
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

export const fluxKinds = {
  kustomization: 'kustomizations.kustomize.toolkit.fluxcd.io',
  helmrelease: 'helmreleases.helm.toolkit.fluxcd.io',
};

export const kargoPromotions = 'promotions.kargo.akuity.io';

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

export function makeGhJson(run = execFileSync) {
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

export const gitlabBase = target => `${(target.host ?? 'https://gitlab.com').replace(/\/+$/, '')}/api/v4/projects/${encodeURIComponent(target.repo)}`;

async function gitlabCheck(watch, { fetchImpl, credentialFor }) {
  const { target } = watch;
  const query = new URLSearchParams({ order_by: 'created_at', sort: 'desc', per_page: '50', ...(target.environment ? { environment: target.environment } : {}) });
  const deployments = await jsonFrom(
    await fetchImpl(`${gitlabBase(target)}/deployments?${query}`, {
      headers: { 'private-token': credentialFor('gitlab', target) },
      signal: AbortSignal.timeout(30 * 1000),
    }),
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

const checks = {
  'github-deployments': githubDeploymentsCheck,
  'github-actions': githubActionsCheck,
  gitlab: gitlabCheck,
  vercel: vercelCheck,
  netlify: netlifyCheck,
  flux: fluxCheck,
  kargo: kargoCheck,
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
