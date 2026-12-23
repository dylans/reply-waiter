import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const commandSegments = command =>
  String(command ?? '')
    .split(/\n|&&|\|\||;|\|/)
    .map(segment => segment.trim())
    .filter(Boolean);

const redirect = /^([^<>"'\\]*?)&?(?:>>|>\||>&|<<<|<<|<&|<>|>|<)(.*)$/;

function withoutRedirects(words) {
  const kept = [];
  for (let index = 0; index < words.length; index += 1) {
    const [, before, target] = redirect.exec(words[index]) ?? [];
    if (before === undefined) {
      kept.push(words[index]);
      continue;
    }
    if (before && !/^\d+$/.test(before)) {
      kept.push(before);
    }
    if (!target) {
      index += 1;
    }
  }
  return kept;
}

const wordsOf = segment =>
  withoutRedirects(segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map(word => word.replace(/^(["'])([\s\S]*)\1$/, '$2'));

const packageRunner = { valueFlags: ['-p', '--package'] };
const timeLimit = { valueFlags: ['-k', '--kill-after', '-s', '--signal'], operands: 1 };

const launchers = {
  npx: packageRunner,
  pnpx: packageRunner,
  bunx: packageRunner,
  npm: { needs: ['exec', 'x'], valueFlags: ['-w', '--workspace', '--prefix', '-p', '--package'] },
  pnpm: { subcommands: ['exec', 'dlx', 'run'], valueFlags: ['-C', '--dir', '-F', '--filter', '--package'] },
  yarn: { subcommands: ['exec', 'dlx', 'run'], valueFlags: ['--cwd', '-p', '--package'] },
  bun: { subcommands: ['x', 'run'], valueFlags: ['--cwd'] },
  sudo: { valueFlags: ['-u', '--user', '-g', '--group'] },
  env: { valueFlags: ['-u', '--unset', '-C', '--chdir'] },
  nice: { valueFlags: ['-n', '--adjustment'] },
  timeout: timeLimit,
  gtimeout: timeLimit,
  command: {},
  exec: { valueFlags: ['-a'] },
  nohup: {},
  time: {},
};

const packagePrograms = { '@railway/cli': 'railway', 'netlify-cli': 'netlify' };

const programName = word => {
  const unversioned = word.replace(/(?!^)@[^/@]*$/, '');
  return packagePrograms[unversioned] ?? path.basename(unversioned);
};

function skipFlags(words, valueFlags = []) {
  let index = 0;
  while (words[index]?.startsWith('-')) {
    index += valueFlags.includes(words[index]) ? 2 : 1;
  }
  return words.slice(index);
}

function launched(words) {
  const { needs, subcommands = needs ?? [], valueFlags, operands = 0 } = launchers[words[0]];
  const rest = skipFlags(words.slice(1), valueFlags);
  if (subcommands.includes(rest[0])) {
    return skipFlags(rest.slice(1), valueFlags);
  }
  return needs ? [] : rest.slice(operands);
}

const programWords = segment => {
  let words = wordsOf(segment);
  while (words.length > 0) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      words = words.slice(1);
    } else if (Object.hasOwn(launchers, words[0])) {
      words = launched(words);
    } else {
      return [programName(words[0]), ...words.slice(1)];
    }
  }
  return words;
};

function flagValue(words, names) {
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

const hasFlag = (words, names) => words.some(word => names.includes(word) || names.some(name => name.startsWith('--') && word.startsWith(`${name}=`)));

function positionals(words, valueFlags = []) {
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

const gitGlobalValueFlags = ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'];

const gitCommandAt = words => words.length - skipFlags(words.slice(1), gitGlobalValueFlags).length;

const pushedNothing = output => /^Everything up-to-date/m.test(output) && !/^To /m.test(output);

const gitValueFlags = ['-o', '--push-option', '--repo', '--receive-pack', '--exec'];

function gitPush(words, { cwd, git, output }) {
  const pushAt = gitCommandAt(words);
  const directory = flagValue(words.slice(0, pushAt), ['-C']);
  const where = directory ? path.resolve(cwd, directory) : cwd;
  const args = words.slice(pushAt + 1);
  if (hasFlag(args, ['--delete', '-d', '--tags', '--dry-run', '-n', '--mirror']) || /\[rejected\]|failed to push|^fatal:/m.test(output) || pushedNothing(output)) {
    return [];
  }
  const [remoteName = 'origin', ...refspecs] = positionals(args, gitValueFlags);
  const remote = remoteName.includes('/') || remoteName.includes(':') ? remoteOf(remoteName) : git.remote(where, remoteName);
  if (!remote) {
    return [];
  }
  const pushes = refspecs.length > 0 ? refspecs : [git.branch(where)].filter(Boolean);
  return pushes.flatMap(refspec => {
    const [source, target] = refspec.replace(/^\+/, '').split(':');
    const destination = target ?? (['HEAD', '@'].includes(source) ? (git.branch(where) ?? '') : source);
    const sha = source ? git.revParse(where, source) : null;
    const branch = destination.replace(/^refs\/heads\//, '');
    return sha && branch ? [{ type: 'push', host: remote.host, repo: remote.path, branch, sha }] : [];
  });
}

const githubPullUrl = /https?:\/\/[^/\s]+\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/;

const mergeRefused = /^GraphQL:|^gh: |^HTTP \d{3}|^failed to (?!delete)|^no pull requests found|^Could not resolve|^\S+ Cannot use /m;

function ghRefused(output, pull) {
  const blocked = [...output.matchAll(/#(\d+)\b.* is not mergeable/g)].map(match => match[1]);
  return blocked.length > 0 ? blocked.includes(pull) || !/^\d+$/.test(pull) : mergeRefused.test(output);
}

function ghMerge(words, { cwd, git, output }) {
  const args = words.slice(3);
  if (hasFlag(args, ['--disable-auto'])) {
    return [];
  }
  const [selector] = positionals(args, ['-R', '--repo', '-t', '--subject', '-b', '--body', '-F', '--body-file', '-A', '--author-email', '--match-head-commit']);
  const fromUrl = githubPullUrl.exec(selector ?? '');
  const repoFlag = flagValue(args, ['-R', '--repo']);
  const repo = fromUrl?.[1] ?? (repoFlag ? repoFlag.split('/').slice(-2).join('/') : git.remote(cwd)?.path);
  const pull = fromUrl?.[2] ?? selector ?? git.branch(cwd);
  return repo && pull && !ghRefused(output, String(pull)) ? [{ type: 'merge', via: 'github', repo, pull: String(pull) }] : [];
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
    if (/Cannot perform merge action|^\s*ERROR\b/m.test(output)) {
      return [];
    }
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

const fluxAnswered = output => /applied revision |reconciliation failed|resource is suspended/.test(output) && !/context deadline exceeded|timed out/.test(output);

function fluxReconcile(words, { output }) {
  const kind = fluxKindNames[words[2]];
  const [name] = positionals(words.slice(3), ['-n', '--namespace', '--context', '--kubeconfig', '--timeout']);
  if (!kind || !name || fluxAnswered(output)) {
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
      found.push({ type: 'flux', kind: resource.split('.')[0], name, namespace, applied: true, ...clusterFlags(words) });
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

const readTextFile = file => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
};

const topLevelToml = text => String(text ?? '').split(/^\s*\[/m)[0];

export const tomlString = (text, key) => new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, 'm').exec(topLevelToml(text))?.[1] ?? null;

export function jsonName(text) {
  if (!text) {
    return null;
  }
  const withoutComments = text.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/,(\s*[}\]])/g, '$1');
  try {
    const name = JSON.parse(withoutComments).name;
    return typeof name === 'string' ? name : null;
  } catch {
    return /"name"\s*:\s*"([^"]+)"/.exec(text)?.[1] ?? null;
  }
}

const wranglerConfigs = ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml'];

function wranglerName(words, { cwd, readText }) {
  const named = flagValue(words, ['--config', '-c']);
  for (const file of named ? [named] : wranglerConfigs) {
    const text = readText(path.resolve(cwd, file));
    if (text) {
      return file.endsWith('.toml') ? tomlString(text, 'name') : jsonName(text);
    }
  }
  return null;
}

const flyValueFlags = ['-a', '--app', '-c', '--config', '--image', '-i', '--strategy', '--region', '-r', '--build-arg', '--env', '-e', '--dockerfile', '--label', '--wait-timeout', '--vm-size', '--file-local', '--file-literal', '--file-secret', '--build-secret', '--build-target', '--image-label', '--release-command-timeout', '--primary-region', '--ha', '--exclude-regions', '--only-regions', '--process-groups'];

function flyDeploy(words, { cwd, output, readText }) {
  if (words[1] !== 'deploy' || /Visit your newly deployed app|^Error:? /m.test(output)) {
    return [];
  }
  const [directory] = positionals(words.slice(2), flyValueFlags);
  const where = directory ? path.resolve(cwd, directory) : cwd;
  const config = flagValue(words, ['-c', '--config']);
  const app = flagValue(words, ['-a', '--app']) ?? tomlString(readText(config ? path.resolve(cwd, config) : path.join(where, 'fly.toml')), 'app');
  return app ? [{ type: 'fly', app, cli: words[0] }] : [];
}

function renderDeploy(words, { output }) {
  if (words[1] !== 'deploys' || words[2] !== 'create' || (hasFlag(words, ['--wait']) && output.trim())) {
    return [];
  }
  const [named] = positionals(words.slice(3), ['--commit', '--image', '-o', '--output']);
  const service = named ?? /\bsrv-[a-z0-9]+/.exec(output)?.[0];
  if (!service) {
    return [];
  }
  return [{ type: 'render', service, deployment: /\bdep-[a-z0-9]+/.exec(output)?.[0] ?? null }];
}

const railwayFinished = /Deploy complete|Deploy crashed|Deploy failed|"status"\s*:\s*"(success|failed|crashed)"/;

function railwayUp(words, { output }) {
  if (words[1] !== 'up' || (!hasFlag(words, ['--detach', '-d']) && railwayFinished.test(output))) {
    return [];
  }
  const deployment = /"deploymentId"\s*:\s*"([^"]+)"/.exec(output)?.[1] ?? null;
  const service = /\/service\/([A-Za-z0-9-]+)/.exec(output)?.[1] ?? null;
  return deployment || service ? [{ type: 'railway', deployment, service }] : [];
}

const pagesDashboard = /dash\.cloudflare\.com\/([0-9a-f]{32})\/pages\/view\/[^/\s]+\/([0-9a-f-]{36})/;

function wranglerCommand(words, { cwd, git, output, readText }) {
  const env = flagValue(words, ['--env', '-e']);
  if (words[1] === 'deploy') {
    if (/Current Version ID|\[ERROR\]|✘/.test(output)) {
      return [];
    }
    const name = flagValue(words, ['--name']) ?? wranglerName(words, { cwd, readText });
    return name ? [{ type: 'cloudflare-workers', worker: env ? `${name}-${env}` : name, cwd }] : [];
  }
  if (words[1] === 'pages' && ['deploy', 'publish'].includes(words[2])) {
    if (/Deployment complete! Take a peek|Deployment failed!|\[ERROR\]|✘/.test(output)) {
      return [];
    }
    const project = flagValue(words, ['--project-name']) ?? wranglerName(words, { cwd, readText });
    if (!project) {
      return [];
    }
    const [, account = null, deployment = null] = pagesDashboard.exec(output) ?? [];
    const sha = deployment ? null : flagValue(words, ['--commit-hash']) ?? git.revParse(cwd, 'HEAD');
    return [{ type: 'cloudflare-pages', project, account, deployment, sha }];
  }
  return [];
}

const carlosEnvironment = segment =>
  Object.fromEntries(
    wordsOf(segment)
      .map(word => /^(CARLOS_CONSOLE|CARLOS_DESTINATION)=([^$`]+)$/.exec(word))
      .filter(Boolean)
      .map(([, name, value]) => [name, value.replace(/^(["'])(.*)\1$/, '$2')]),
  );

const ansiColor = /\u001b\[[0-9;]*m/g;

const carlosAnswer = line => {
  if (!line.startsWith('{')) {
    return null;
  }
  try {
    const answer = JSON.parse(line);
    return ['promoted', 'held', 'proposed'].includes(answer.result) ? answer : null;
  } catch {
    return null;
  }
};

function carlosAnnouncements(output, flags) {
  const found = new Map();
  let shipped = {};
  let latest = null;
  const announce = ({ app, channel, ...fields }) => {
    const key = JSON.stringify([app, channel]);
    latest = { app, channel, ...found.get(key) };
    for (const [name, value] of Object.entries(fields)) {
      if (!latest.answered || fields.answered) {
        latest[name] = value;
      }
    }
    found.set(key, latest);
  };
  for (const line of output.replace(ansiColor, '').split('\n').map(text => text.trim())) {
    const answer = carlosAnswer(line);
    const ship = /^(?:already )?shipped (\S+) (\S+)/.exec(line);
    const promoted = /^promoted (\S+) (\S+) -> (\S+)$/.exec(line);
    const proposed = /promoting (\S+) to (\S+) is proposed and needs /.exec(line);
    if (answer) {
      const { app, build, channel, result, held_until: heldUntil = null } = answer;
      announce({ app, channel, build, result, heldUntil, answered: true });
    } else if (ship) {
      shipped = { app: ship[1], build: ship[2] };
    } else if (promoted) {
      const [, app, build, channel] = promoted;
      announce({ app, channel, build: shipped.app === app ? shipped.build : build, result: 'promoted' });
    } else if (proposed) {
      const [, build, channel] = proposed;
      announce({ app: shipped.app ?? flags.app, channel, build: shipped.build ?? build, result: 'proposed' });
    } else if (latest && / bake window (?:until about|applies)/.test(line)) {
      announce({ ...latest, answered: undefined, result: 'held' });
    } else if (latest && /^not watching the rollout\. Check on it|timed out waiting for /.test(line)) {
      latest.unfinished = true;
    } else if (latest && /^no instance follows |^not watching the rollout\. Open the site/.test(line)) {
      latest.untracked = true;
    }
  }
  return [...found.values()];
}

const carlosBuild = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

function carlosDeploy(segment, words, { output, directory }) {
  if (words[1] !== 'deploy') {
    return [];
  }
  const args = words.slice(2).map(word => word.replace(/^-(?=[a-z])/, '--'));
  const flag = (...names) => {
    const value = flagValue(args, names);
    return value && !/[$`]/.test(value) ? value : null;
  };
  const flags = { app: flag('--app', '--a'), channel: flag('--channel', '--c') };
  const returnsAtOnce = hasFlag(args, ['--no-wait']);
  return carlosAnnouncements(output, flags)
    .filter(deploy => !deploy.untracked && (deploy.result !== 'promoted' || deploy.unfinished || returnsAtOnce))
    .filter(deploy => ['app', 'channel'].every(name => deploy[name] && (!flags[name] || flags[name] === deploy[name])))
    .filter(deploy => carlosBuild.test(deploy.build ?? ''))
    .map(({ app, channel, build, result, heldUntil = null }) => ({
      type: 'carlos',
      app,
      channel,
      build,
      result,
      heldUntil,
      console: flag('--console'),
      destination: flag('--destination', '--d'),
      account: flag('--account'),
      accountId: flag('--account-id'),
      host: flag('--host'),
      env: carlosEnvironment(segment),
      cwd: directory,
    }));
}

function requestsIn(words, context) {
  const [program, action, verb] = words;
  if (program === 'git' && words[gitCommandAt(words)] === 'push') {
    return gitPush(words, context);
  }
  if (program === 'gh' && action === 'pr' && verb === 'merge') {
    return ghMerge(words, context);
  }
  if (program === 'glab') {
    return glabCommand(words, context);
  }
  if (program === 'flux' && action === 'reconcile') {
    return fluxReconcile(words, context);
  }
  if (program === 'kubectl' && words.includes('apply')) {
    return kubectlApply(words, context);
  }
  if (program === 'kargo' && action === 'promote') {
    return kargoPromote(words, context);
  }
  if (program === 'vercel') {
    return vercelDeploy(words, context);
  }
  if (program === 'netlify') {
    return netlifyDeploy(words, context);
  }
  if (program === 'fly' || program === 'flyctl') {
    return flyDeploy(words, context);
  }
  if (program === 'render') {
    return renderDeploy(words, context);
  }
  if (program === 'railway') {
    return railwayUp(words, context);
  }
  if (program === 'wrangler') {
    return wranglerCommand(words, context);
  }
  return [];
}

const homeFolder = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/;

function followCd(from, words, home) {
  const target = (words[1] ?? '~').replace(homeFolder, () => home);
  if (/^[-~]|[$`]/.test(target)) {
    return from;
  }
  return { directory: path.resolve(from.directory, target), exact: from.exact || path.isAbsolute(target) };
}

function foldersFor({ directory, exact }, { cwd, exists }) {
  if (exact || directory === cwd) {
    return [directory];
  }
  const onlyWentUp = /^\.\.(?:\/\.\.)*$/.test(path.relative(cwd, directory));
  return onlyWentUp || (exists(cwd) && !exists(directory)) ? [cwd, directory] : [directory, cwd];
}

const countOf = (text, character) => text.split(character).length - 1;

function subshell(segment, depth) {
  const opened = /^(?:\(\s*)*/.exec(segment)[0];
  const opens = countOf(opened, '(');
  let text = segment.slice(opened.length).replace(/^\{\s+/, '');
  let closes = 0;
  while (closes < depth + opens && text.endsWith(')') && countOf(text, ')') > countOf(text, '(')) {
    text = text.slice(0, -1).trimEnd();
    closes += 1;
  }
  return { text, opens, closes };
}

export function deployRequests(command, { cwd, git, output = '', readText = readTextFile, home = os.homedir(), exists = fs.existsSync }) {
  let here = { directory: cwd, exact: false };
  const outer = [];
  return commandSegments(command).flatMap(segment => {
    const { text, opens, closes } = subshell(segment, outer.length);
    outer.push(...Array(opens).fill(here));
    const words = programWords(text);
    if (words[0] === 'cd') {
      here = followCd(here, words, home);
    }
    const { directory } = here;
    const folders = foldersFor(here, { cwd, exists });
    if (closes > 0) {
      here = outer.splice(-closes)[0];
    }
    if (words[0] === 'carlos') {
      return carlosDeploy(text, words, { output, directory });
    }
    for (const folder of folders) {
      const requests = requestsIn(words, { cwd: folder, git, output, readText });
      if (requests.length > 0) {
        return requests;
      }
    }
    return [];
  });
}
