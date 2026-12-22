import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const defaultHub = 'https://amadan.net';
const cliTimeoutMs = 30 * 1000;
export const repoArgument = /^[\w.-]+\/[\w.-]+$/;
const ciHeader = /@ ([0-9a-f]*) \(branch [^)]*\): (.+)$/m;
const failedUnit = /^step ".*failed$/m;
const signedOutWords = /not logged in|status 401|unauthori[sz]ed/i;
const lostAccessWords = /not found|status 40[34]|forbidden/i;
const missingBranch = result =>
  /no such branch|not found|\b404\b/i.test(result.stderr) && !/401|403|forbidden|unauthori[sz]ed/i.test(result.stderr);

export const firstLine = text =>
  String(text ?? '')
    .trim()
    .split('\n')[0] ?? '';

const readCli = (args, { cwd, env = process.env, run = execFileSync } = {}) => {
  try {
    return run('amadan', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: cliTimeoutMs }).trim();
  } catch {
    return '';
  }
};

export const checkoutLookup = {
  hub: (cwd, env = process.env) => {
    const found = firstLine(readCli(['hub'], { cwd, env })).split(' ')[0];
    return /^https?:\/\//.test(found) ? found : env.AMADAN_HUB || defaultHub;
  },
  repo: cwd => {
    const found = firstLine(readCli(['repo', 'default'], { cwd })).split(' ')[0];
    return repoArgument.test(found) ? found : null;
  },
};

export function runAmadan(args, { hub, cwd, env = process.env, run = execFile } = {}) {
  return new Promise(resolve => {
    run(
      'amadan',
      args,
      { cwd, env: { ...env, AMADAN_HUB: hub }, encoding: 'utf8', timeout: cliTimeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
        resolve({
          code,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || (error && typeof error.code !== 'number' ? error.message : ''),
        });
      },
    );
  });
}

const failure = ({ stderr }) => {
  if (signedOutWords.test(stderr)) return new Error('Amadan answered 401');
  return new Error(lostAccessWords.test(stderr) ? 'Amadan answered 404' : `Amadan CLI failed: ${firstLine(stderr) || 'no output'}`);
};

const readJson = async (cli, args) => {
  const result = await cli(args);
  if (result.code !== 0) {
    throw failure(result);
  }
  return JSON.parse(result.stdout);
};

async function amadanCi(thread, cli) {
  const result = await cli(['ci', 'status', thread.repo, '-branch', thread.branch]);
  const header = ciHeader.exec(result.stdout);
  if (!header && missingBranch(result)) return null;
  if (!header) {
    throw failure(result);
  }
  const state = { 0: 'pass', 1: 'fail', 2: 'pending', 3: 'pending' }[result.code] ?? 'pending';
  return {
    head: header[1],
    state,
    label: header[2].trim(),
    summary: state === 'fail' ? (failedUnit.exec(result.stdout)?.[0] ?? null) : null,
  };
}

const gitRead = async (cwd, args) => {
  try {
    const { stdout } = await promisify(execFile)('git', args, {
      cwd,
      timeout: cliTimeoutMs,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    return stdout.trim();
  } catch (error) {
    if (args[0] === 'cat-file' && error.code === 128) return null;
    if (args[0] === 'merge-base' && error.code === 1) return null;
    throw new Error(`Git ${args[0]} unavailable for Amadan branch`);
  }
};

const branchState = async (thread, cli, previous, git) => {
  const { cwd, branch, repo, hub } = thread;
  const read = args => git(cwd, args);
  const url = await read(['remote', 'get-url', 'origin']);
  if (url.replace(/\.git$/, '').replace(/\/$/, '') !== `${hub}/${repo}`) return null;
  const target = thread.target || 'HEAD';
  const ref = target === 'HEAD' ? target : 'refs/heads/' + target;
  const watched = 'refs/heads/' + branch;
  const lines = (await read(['ls-remote', '--symref', 'origin', ref, watched])).split('\n');
  const refs = new Map(lines.map(line => line.split('\t').reverse()));
  const base = refs.get(ref);
  const name = target === 'HEAD' ? /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(lines.join('\n'))?.[1] : target;
  const current = refs.get(watched);
  const tip = current ?? previous?.tip;
  if (!base || !name || branch === name) return null;
  if (!tip) return { outcome: 'closed or abandoned', target: name };
  if (!current && previous?.outcome) return previous;
  const host = new URL(hub).host;
  if (!repoArgument.test(repo) || [host, ...repo.split('/')].some(part => !part || part === '.' || part === '..'))
    throw new Error('Invalid mirror path');
  const root = process.env.REPLY_WAITER_STATE_DIR ?? path.join(os.homedir(), '.cache', 'reply-waiter');
  const mirror = path.join(root, 'amadan', host, repo + '.git');
  const inspect = args => git(mirror, args);
  const ancestor = async sha => (await inspect(['merge-base', '--is-ancestor', sha, base])) !== null;
  const state = { tip, base, target: name };
  if (previous?.tip === tip && previous.base === base && current && !previous.outcome && !thread.squash) return state;
  await read(['init', '--bare', '--quiet', mirror]);
  for (const sha of new Set([tip, base])) {
    if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error('Invalid Amadan branch ref');
    if ((await inspect(['cat-file', '-e', sha + '^{commit}'])) === null) {
      await inspect(['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', url, sha]);
    }
  }
  if (await ancestor(tip)) return { ...state, outcome: 'merged' };
  if (thread.squash) {
    const ledger = await cli(['ledger', 'show', branch]);
    if (ledger.code !== 0) throw new Error('Amadan ledger unavailable');
    const markers = ledger.stdout.matchAll(
      /^type: merge-marker\nsha: [^\n]+\nts: [^\n]+\nlanded_sha: ([a-f0-9]{7,64})\ntarget: ([^\n]+)\nvia: squash\nbranch_tip: ([a-f0-9]+)$/gm,
    );
    for (const [, landed, into, source] of markers) {
      if (source === tip && into === name && (await ancestor(landed))) return { ...state, outcome: 'merged via squash' };
    }
  }
  if (current) return state;
  const line = `Squashed from ${branch} into ${name}`;
  const shared = await inspect(['merge-base', tip, base]);
  const landed = shared && (await inspect(['log', '--format=%B', '--fixed-strings', '--grep=' + line, shared + '..' + base]));
  const squashed = landed?.split('\n').some(text => text.trim().replace(/\.$/, '') === line);
  return { ...state, outcome: squashed ? 'merged via squash' : 'closed or abandoned' };
};

export function amadanSignInProblem(env = process.env, run = execFileSync) {
  try {
    const name = run('amadan', ['auth', 'whoami'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: cliTimeoutMs });
    return name.trim() ? null : 'signed-out';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    return signedOutWords.test(`${error.stderr ?? ''} ${error.message}`) ? 'signed-out' : 'unreachable';
  }
}

export const amadanCredential = (env, run) => (['missing', 'signed-out'].includes(amadanSignInProblem(env, run)) ? undefined : 'amadan-cli');

const amadanCli = thread => args => runAmadan(args, { hub: thread.hub, cwd: args[0] === 'ledger' ? thread.cwd : undefined });

export function sharedLists(cliFor = amadanCli) {
  const lists = new Map();
  return {
    clear: () => lists.clear(),
    cli: thread => {
      const cli = cliFor(thread);
      return args => {
        if (args[0] !== 'discuss' || args[1] !== 'list') return cli(args);
        const key = JSON.stringify([thread.hub, args]);
        if (!lists.has(key)) lists.set(key, cli(args));
        return lists.get(key);
      };
    },
  };
}

export const discussionLink = (hub, repo, id) => `${hub.replace(/\/+$/, '')}/${repo}/-/discussion/${id}`;

export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function amadanAdapter(thread, cli = amadanCli(thread), git = gitRead) {
  const { repo, branch } = thread;
  const all = () => readJson(cli, ['discuss', 'list', repo, '-state', 'all', '-json']);
  const capabilities = new Set(['discussions', 'comments', 'identity']);
  if (branch) {
    capabilities.add('checks');
    capabilities.add('handoff');
    if (thread.cwd) capabilities.add('ancestry');
  }
  return {
    capabilities,
    async identity() {
      const result = await cli(['auth', 'whoami']);
      if (result.code !== 0 || !result.stdout.trim()) throw failure(result);
      return result.stdout.trim();
    },
    discussions: all,
    comments: id => readJson(cli, ['discuss', 'show', repo, id, '-json']),
    async branchDiscussions(wholeRepo) {
      const scoped = wholeRepo ? null : await cli(['discuss', 'list', repo, '-branch', branch, '-state', 'all', '-json']);
      if (scoped?.code && !missingBranch(scoped)) throw failure(scoped);
      if (scoped && !scoped.code) {
        const listed = JSON.parse(scoped.stdout);
        return { listed, items: listed, scoped: true };
      }
      const items = await all();
      return { listed: items.filter(item => item.branch === branch), items, scoped: false };
    },
    async handoff(onError) {
      const result = await cli(['branch', 'handoff', repo, branch, '-json']);
      if (result.code === 0) return JSON.parse(result.stdout);
      onError(failure(result), 'amadan');
    },
    ancestry: previous => branchState(thread, cli, previous, git),
    checks: () => amadanCi(thread, cli),
  };
}
