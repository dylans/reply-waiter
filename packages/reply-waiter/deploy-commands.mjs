import { execFileSync } from 'node:child_process';
import path from 'node:path';

export const commandSegments = command =>
  String(command ?? '')
    .split(/\n|&&|\|\||;|\|/)
    .map(segment => segment.trim())
    .filter(Boolean);

export const wordsOf = segment =>
  (segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(word => word.replace(/^(["'])([\s\S]*)\1$/, '$2'));

const launchers = new Set(['npx', 'pnpx', 'bunx', 'sudo', 'env', 'command', 'exec', 'time']);

export const programWords = segment => {
  const words = wordsOf(segment);
  while (words.length > 0 && (launchers.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
    words.shift();
  }
  if (words.length > 0) {
    words[0] = path.basename(words[0]);
  }
  return words;
};

export function flagValue(words, names) {
  for (let index = 0; index < words.length; index += 1) {
    for (const name of names) {
      if (words[index] === name && index + 1 < words.length) {
        return words[index + 1];
      }
      if (name.startsWith('--') && words[index].startsWith(`${name}=`)) {
        return words[index].slice(name.length + 1);
      }
    }
  }
  return null;
}

export const hasFlag = (words, names) => words.some(word => names.includes(word) || names.some(name => name.startsWith('--') && word.startsWith(`${name}=`)));

export function positionals(words, valueFlags = []) {
  const found = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (valueFlags.includes(word)) {
      index += 1;
    } else if (!word.startsWith('-')) {
      found.push(word);
    }
  }
  return found;
}

export function remoteOf(url) {
  const text = String(url ?? '').trim();
  if (!text) {
    return null;
  }
  const scp = /^(?:[^@\s/]+@)?([^:\s/]+):(?!\/\/)(.+?)(?:\.git)?\/?$/.exec(text);
  if (scp && !text.includes('://')) {
    return { host: scp[1], path: scp[2] };
  }
  try {
    const parsedUrl = new URL(text);
    return { host: parsedUrl.hostname, path: parsedUrl.pathname.replace(/^\/+/, '').replace(/\.git\/?$/, '').replace(/\/+$/, '') };
  } catch {
    return null;
  }
}

const gitText = (cwd, args, run) => {
  try {
    return run('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5 * 1000 }).trim() || null;
  } catch {
    return null;
  }
};

export const gitTools = (run = execFileSync) => ({
  remote: (cwd, name = 'origin') => remoteOf(gitText(cwd, ['remote', 'get-url', name], run)),
  revParse: (cwd, ref) => gitText(cwd, ['rev-parse', '--verify', `${ref}^{commit}`], run),
  branch: cwd => {
    const branch = gitText(cwd, ['rev-parse', '--abbrev-ref', 'HEAD'], run);
    return branch && branch !== 'HEAD' ? branch : null;
  },
});

const gitValueFlags = ['-o', '--push-option', '--repo', '--receive-pack', '--exec'];

function gitPush(words, { cwd, git, output }) {
  const pushAt = words.indexOf('push');
  const directory = flagValue(words.slice(0, pushAt), ['-C']);
  const where = directory ? path.resolve(cwd, directory) : cwd;
  const args = words.slice(pushAt + 1);
  if (hasFlag(args, ['--delete', '-d', '--tags', '--dry-run', '-n', '--mirror']) || /\[rejected\]|failed to push|^fatal:/m.test(output)) {
    return [];
  }
  const [remoteName = 'origin', ...refspecs] = positionals(args, gitValueFlags);
  const remote = remoteName.includes('/') || remoteName.includes(':') ? remoteOf(remoteName) : git.remote(where, remoteName);
  if (!remote) {
    return [];
  }
  const pushes = refspecs.length > 0 ? refspecs : [git.branch(where)].filter(Boolean);
  return pushes.flatMap(refspec => {
    const [source, destination = source] = refspec.replace(/^\+/, '').split(':');
    const sha = source ? git.revParse(where, source) : null;
    const branch = destination.replace(/^refs\/heads\//, '');
    return sha && branch && branch !== 'HEAD' ? [{ type: 'push', host: remote.host, repo: remote.path, branch, sha }] : [];
  });
}

const githubPullUrl = /https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/;

function ghMerge(words, { cwd, git }) {
  const args = words.slice(3);
  const [selector] = positionals(args, ['-R', '--repo', '-t', '--subject', '-b', '--body', '-F', '--body-file', '-A', '--author-email', '--match-head-commit']);
  const fromUrl = githubPullUrl.exec(selector ?? '');
  const repoFlag = flagValue(args, ['-R', '--repo']);
  const repo = fromUrl?.[1] ?? (repoFlag ? repoFlag.split('/').slice(-2).join('/') : git.remote(cwd)?.path);
  const pull = fromUrl?.[2] ?? selector ?? git.branch(cwd);
  return repo && pull ? [{ type: 'merge', via: 'github', repo, pull: String(pull) }] : [];
}

const gitlabRepoOf = (value, fallbackHost) => {
  if (!value) {
    return null;
  }
  if (/^https?:\/\//.test(value)) {
    const remote = remoteOf(value);
    return remote ? { host: remote.host, path: remote.path } : null;
  }
  const parts = value.split('/');
  return parts.length > 2 && parts[0].includes('.') ? { host: parts[0], path: parts.slice(1).join('/') } : { host: fallbackHost, path: value };
};

function glabCommand(words, { cwd, git, output }) {
  const origin = git.remote(cwd);
  const repo = gitlabRepoOf(flagValue(words, ['-R', '--repo']), origin?.host ?? 'gitlab.com') ?? origin;
  if (!repo) {
    return [];
  }
  if (words[1] === 'mr' && words[2] === 'merge') {
    const [selector] = positionals(words.slice(3), ['-R', '--repo', '-m', '--message', '--squash-message', '--sha']);
    const request = selector ?? git.branch(cwd);
    return request ? [{ type: 'merge', via: 'gitlab', host: repo.host, repo: repo.path, pull: String(request) }] : [];
  }
  if (words[1] === 'ci' && ['run', 'retry', 'trigger'].includes(words[2])) {
    const pipeline = /pipeline[^\n]*?\bid:?\s*#?(\d+)/i.exec(output)?.[1] ?? /\/-\/pipelines\/(\d+)/.exec(output)?.[1];
    const branch = flagValue(words, ['-b', '--branch']) ?? git.branch(cwd);
    return pipeline ? [{ type: 'pipeline', host: repo.host, repo: repo.path, pipeline, branch }] : [];
  }
  return [];
}

const clusterFlags = words => ({
  context: flagValue(words, ['--context']),
  kubeconfig: flagValue(words, ['--kubeconfig']),
});

const fluxKindNames = { kustomization: 'kustomization', ks: 'kustomization', helmrelease: 'helmrelease', hr: 'helmrelease' };

function fluxReconcile(words) {
  const kind = fluxKindNames[words[2]];
  const [name] = positionals(words.slice(3), ['-n', '--namespace', '--context', '--kubeconfig', '--timeout']);
  if (!kind || !name) {
    return [];
  }
  return [{ type: 'flux', kind, name, namespace: flagValue(words, ['-n', '--namespace']), ...clusterFlags(words) }];
}

const appliedResource = /^(kustomization\.kustomize\.toolkit\.fluxcd\.io|helmrelease\.helm\.toolkit\.fluxcd\.io|promotion\.kargo\.akuity\.io)\/(\S+)\s+(created|configured)/gm;

function kubectlApply(words, { output }) {
  const namespace = flagValue(words, ['-n', '--namespace']);
  const found = [];
  for (const [, resource, name] of output.matchAll(appliedResource)) {
    if (resource.startsWith('promotion.')) {
      found.push({ type: 'kargo', promotion: name, project: namespace, ...clusterFlags(words) });
    } else {
      found.push({ type: 'flux', kind: resource.split('.')[0], name, namespace, ...clusterFlags(words) });
    }
  }
  return found;
}

function kargoPromote(words, { output }) {
  if (hasFlag(words, ['--abort'])) {
    return [];
  }
  const project = flagValue(words, ['--project']);
  const stage = flagValue(words, ['--stage']);
  const names = [...output.matchAll(/promotion\.kargo\.akuity\.io\/(\S+)/g)].map(match => match[1]);
  if (names.length > 0) {
    return names.map(promotion => ({ type: 'kargo', promotion, project, stage }));
  }
  return stage ? [{ type: 'kargo', promotion: null, project, stage }] : [];
}

const vercelUrl = /https:\/\/[A-Za-z0-9.-]+\.vercel\.app/g;

function vercelDeploy(words, { output }) {
  if (words[1] && !words[1].startsWith('-') && words[1] !== 'deploy') {
    return [];
  }
  const url = [...output.matchAll(vercelUrl)].map(match => match[0]).at(-1);
  if (!url) {
    return [];
  }
  const production = hasFlag(words, ['--prod']) || flagValue(words, ['--target']) === 'production';
  return [{ type: 'vercel', deployment: new URL(url).host, team: flagValue(words, ['--scope']), environment: production ? 'production' : 'preview' }];
}

function netlifyDeploy(words, { output }) {
  if (words[1] !== 'deploy') {
    return [];
  }
  const deployment = /"deploy_id"\s*:\s*"([0-9a-f]{24})"/.exec(output)?.[1] ?? /https:\/\/([0-9a-f]{24})--[A-Za-z0-9-]+\.netlify\.app/.exec(output)?.[1];
  if (!deployment) {
    return [];
  }
  return [{ type: 'netlify', deployment, environment: hasFlag(words, ['--prod', '-p']) ? 'production' : 'draft' }];
}

export function deployRequests(command, { cwd, git, output = '' }) {
  return commandSegments(command).flatMap(segment => {
    const words = programWords(segment);
    const context = { cwd, git, output };
    if (words[0] === 'git' && words.includes('push')) {
      return gitPush(words, context);
    }
    if (words[0] === 'gh' && words[1] === 'pr' && words[2] === 'merge') {
      return ghMerge(words, context);
    }
    if (words[0] === 'glab') {
      return glabCommand(words, context);
    }
    if (words[0] === 'flux' && words[1] === 'reconcile') {
      return fluxReconcile(words);
    }
    if (words[0] === 'kubectl' && words.includes('apply')) {
      return kubectlApply(words, context);
    }
    if (words[0] === 'kargo' && words[1] === 'promote') {
      return kargoPromote(words, context);
    }
    if (words[0] === 'vercel') {
      return vercelDeploy(words, context);
    }
    if (words[0] === 'netlify') {
      return netlifyDeploy(words, context);
    }
    return [];
  });
}
