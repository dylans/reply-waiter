import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { turnedGreen } from './wake-engine/index.mjs';

const defaultHub = 'https://amadan.net';
const cliTimeoutMs = 30 * 1000;
const maxThreadReads = 10;
const ownPostSlackMs = 5 * 1000;
const amadanVerb = /\bamadan\s+(discuss\s+(?:reply|new|verdict)|branch\s+review-request)\b([^\n|;&]*)/;
const repoArgument = /^[\w.-]+\/[\w.-]+$/;
const postedLines = [
  { pattern: /Replied to discussion (\d+)\./, kind: 'discussion' },
  { pattern: /Discussion (\d+) created\./, kind: 'discussion' },
  { pattern: /Review (\d+): review pending\./, kind: 'discussion' },
  { pattern: /Review (\d+) requested on (\S+) (?:—|from )/, kind: 'branch' },
];
const ciHeader = /@ ([0-9a-f]*) \(branch [^)]*\): (.+)$/m;
const failedUnit = /^step ".*failed$/m;
const verdictWords = { approved: 'was approved', 'changes-requested': 'had changes requested' };
const lostAccessWords = /not found|status 40[134]|forbidden|unauthori[sz]ed|not logged in/i;
const missingBranch = result =>
  /no such branch|not found|\b404\b/i.test(result.stderr) && !/401|403|forbidden|unauthori[sz]ed/i.test(result.stderr);

const stringsIn = value => {
  if (typeof value === 'string') {
    return [value];
  }
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap(stringsIn);
  }
  return [];
};

const firstLine = text =>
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

export const discussionLink = (hub, repo, id) => `${hub.replace(/\/+$/, '')}/${repo}/-/discussion/${id}`;

export const branchLink = (hub, repo, branch) => `${hub.replace(/\/+$/, '')}/${repo}/-/branch/${branch}`;

export function amadanPost({ command = '', output, session = null, cwd, now = Date.now(), lookup = checkoutLookup }) {
  const verb = amadanVerb.exec(command);
  if (!verb) {
    return null;
  }
  const printed = stringsIn(output).join('\n');
  const posted = postedLines.map(line => ({ ...line, match: line.pattern.exec(printed) })).find(line => line.match);
  if (!posted) {
    return null;
  }
  const repo =
    verb[2]
      .trim()
      .split(/\s+/)
      .find(word => repoArgument.test(word)) ?? lookup.repo(cwd);
  if (!repo) {
    return null;
  }
  const hub = lookup.hub(cwd).replace(/\/+$/, '');
  const discussion = posted.match[1];
  const branch = posted.kind === 'branch' ? posted.match[2] : null;
  return {
    service: 'amadan',
    commentId: `${repo}#${discussion}`,
    threadId: branch ? `${repo}@${branch}` : `${repo}#${discussion}`,
    hub,
    repo,
    discussion,
    branch,
    ...(cwd && { cwd }),
    ...(branch && process.env.REPLY_WAITER_AMADAN_TARGET && { target: process.env.REPLY_WAITER_AMADAN_TARGET }),
    ...(branch && process.env.REPLY_WAITER_AMADAN_SQUASH === '1' && { squash: true }),
    agentSession: session,
    postedAt: new Date(now - ownPostSlackMs).toISOString(),
    where: branch ? branchLink(hub, repo, branch) : discussionLink(hub, repo, discussion),
  };
}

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

const failure = ({ stderr }) =>
  new Error(lostAccessWords.test(stderr) ? 'Amadan answered 404' : `Amadan CLI failed: ${firstLine(stderr) || 'no output'}`);

const readJson = async (cli, args) => {
  const result = await cli(args);
  if (result.code !== 0) {
    throw failure(result);
  }
  return JSON.parse(result.stdout);
};

const isoAt = seconds => new Date(Number(seconds) * 1000).toISOString();

const textOf = post => [post.body, post.human, post.summary, post.notes].filter(Boolean).join('\n');

const ownedBy = thread => agent => Boolean(thread.agentSession) && agent?.session === thread.agentSession;

const postReply = (thread, discussionId) => post => ({
  id: `${discussionId}:${post.id}`,
  body: textOf(post),
  createdAt: isoAt(post.created),
  author: post.author || 'Someone',
  byApp: ownedBy(thread)(post.agent),
  inThread: discussionId === thread.discussion,
});

const openedReply = thread => discussion => ({
  ...postReply(
    thread,
    String(discussion.id),
  )({ ...discussion, id: 'opened', body: [discussion.title, discussion.body].filter(Boolean).join('\n') }),
  inThread: false,
});

const reviewOf = discussion =>
  discussion.review
    ? { id: String(discussion.id), review: discussion.review, reviewer: discussion.claimed_by || null, at: discussion.review_at ?? 0 }
    : null;

export async function amadanCi(thread, cli) {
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
  return current ? state : { ...state, outcome: 'closed or abandoned' };
};

export function amadanInbox(repo, cwd, hub = checkoutLookup.hub(cwd)) {
  if (!repoArgument.test(repo)) throw new Error('Expected an Amadan namespace/repository');
  return { service: 'amadan', repo, hub, cwd, inbox: true, threadId: repo + ':inbox', where: `${hub}/${repo}` };
}

const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const handoffKeys = ['state', 'next', 'blocked', 'decided'];

function changesSince(thread, previous, { branch, handoff, items = [], me, amadanInboxUnassigned, dependencies = true }) {
  const events = [];
  const snapshot = { branch };
  const add = (kind, key, text) => {
    const id = fingerprint([thread.hub, thread.repo, key]);
    events.push({ kind, id, claim: id, text });
  };
  if (branch?.outcome && (previous?.branch?.tip !== branch.tip || previous?.branch?.outcome !== branch.outcome)) {
    add(
      'closed',
      [thread.branch, branch.tip, branch.outcome],
      `${thread.branch} ${branch.outcome}${branch.outcome.startsWith('merged') ? ' into ' + branch.target : ''}`,
    );
  }
  if (handoff) {
    snapshot.handoff = Object.fromEntries(handoffKeys.map(key => [key, fingerprint(handoff[key] ?? '')]));
    const changed = handoffKeys.filter(key => previous?.handoff && previous.handoff[key] !== snapshot.handoff[key]);
    snapshot.handoffRevision = (previous?.handoffRevision ?? 0) + Number(changed.length > 0);
    if (changed.length)
      add(
        'feedback',
        [thread.branch, snapshot.handoffRevision, snapshot.handoff, previous.handoff],
        'handoff changed: ' + changed.map(key => `${key} = ${firstLine(handoff[key]).slice(0, 150) || '(cleared)'}`).join('; '),
      );
  }
  const mine = thread.inbox ? items.filter(item => item.state === 'open' && item.claimed_by === me) : [];
  if (thread.inbox) {
    snapshot.identity = fingerprint(me);
    snapshot.assignments = {};
    const unassigned = items.filter(
      item =>
        amadanInboxUnassigned &&
        item.state === 'open' &&
        item.branch &&
        item.review === 'pending' &&
        !item.claimed_by &&
        item.author !== me,
    );
    for (const item of [...mine, ...unassigned]) {
      if (item.review && item.review !== 'pending') continue;
      const version = fingerprint([me, item.id, item.claimed_at, item.assigned_by, item.review, item.review_at]);
      snapshot.assignments[item.id] = version;
      if (previous?.identity === snapshot.identity && previous.assignments[item.id] !== version) {
        const action = !item.claimed_by
          ? 'unassigned review requested'
          : item.review
            ? 'review requested'
            : item.assigned_by
              ? 'assigned to you'
              : 'claimed by you';
        add('review', version, `${action}${item.branch ? ' on ' + item.branch : ''}: ${discussionLink(thread.hub, thread.repo, item.id)}`);
      }
    }
  }
  if (!dependencies) return { snapshot, events };
  const byId = new Map(items.map(item => [String(item.id), item]));
  snapshot.dependencies = {};
  for (const item of thread.inbox
    ? mine
    : items.filter(item => (thread.branch ? item.branch === thread.branch : String(item.id) === thread.discussion))) {
    if (item.state !== 'open') continue;
    for (const id of item.blocked_on ?? []) {
      const blocker = byId.get(String(id));
      const key = item.id + ':' + id;
      const prior = previous?.dependencies?.[key];
      const closed = prior?.state === 'open' && blocker?.state === 'closed';
      const revision = (prior?.revision ?? 0) + Number(closed);
      snapshot.dependencies[key] = { state: blocker?.state ?? prior?.state, revision };
      if (closed) {
        add('feedback', [key, revision], `dependency #${id} closed for discussion #${item.id}`);
      }
    }
  }
  return { snapshot, events };
}

export async function amadanActivity(
  thread,
  cli = args => runAmadan(args, { hub: thread.hub, cwd: args[0] === 'ledger' ? thread.cwd : undefined }),
  {
    previous,
    git = gitRead,
    amadanInboxUnassigned = process.env.REPLY_WAITER_AMADAN_INBOX_UNASSIGNED === '1',
    handoffs = process.env.REPLY_WAITER_AMADAN_HANDOFFS === '1',
    dependencies = process.env.REPLY_WAITER_AMADAN_DEPENDENCIES === '1',
    onError = () => {},
  } = {},
) {
  const all = () => readJson(cli, ['discuss', 'list', thread.repo, '-state', 'all', '-json']);
  if (thread.inbox) {
    const identity = await cli(['auth', 'whoami']);
    if (identity.code !== 0 || !identity.stdout.trim()) throw failure(identity);
    const me = identity.stdout.trim();
    const items = await all();
    return { replies: [], ...changesSince(thread, previous, { items, me, dependencies, amadanInboxUnassigned }) };
  }
  if (!thread.branch) {
    const { discussion, posts = [] } = await readJson(cli, ['discuss', 'show', thread.repo, thread.discussion, '-json']);
    const extras = dependencies ? changesSince(thread, previous, { items: [discussion, ...(discussion.blockers ?? [])] }) : {};
    return {
      replies: posts.map(postReply(thread, thread.discussion)),
      discussions: [reviewOf(discussion)].filter(Boolean),
      ci: null,
      ...extras,
    };
  }
  if (thread.branch.startsWith('-')) throw new Error('Invalid branch name');
  let branch;
  let gitFailed = false;
  if (thread.cwd) {
    try {
      branch = await branchState(thread, cli, previous?.branch, git);
    } catch (error) {
      onError(error, 'amadan');
      gitFailed = true;
      branch = previous?.branch;
    }
  }
  if (branch?.outcome) return { replies: [], terminal: true, ...changesSince(thread, previous, { branch }) };
  const postedAt = Date.parse(thread.postedAt);
  const after = seconds => Number(seconds) * 1000 > postedAt;
  const scoped = dependencies ? null : await cli(['discuss', 'list', thread.repo, '-branch', thread.branch, '-state', 'all', '-json']);
  if (scoped?.code && !missingBranch(scoped)) throw failure(scoped);
  const items = !scoped || scoped.code ? await all() : JSON.parse(scoped.stdout);
  const listed = !scoped || scoped.code ? items.filter(item => item.branch === thread.branch) : items;
  let handoff;
  if (handoffs) {
    const result = await cli(['branch', 'handoff', thread.repo, thread.branch, '-json']);
    if (result.code === 0) handoff = JSON.parse(result.stdout);
    else onError(failure(result), 'amadan');
  }
  const opened = listed.filter(discussion => !discussion.status && after(discussion.created)).map(openedReply(thread));
  const answered = listed.filter(discussion => after(discussion.last_reply ?? 0)).slice(0, maxThreadReads);
  const threads = await Promise.all(
    answered.map(discussion => readJson(cli, ['discuss', 'show', thread.repo, String(discussion.id), '-json'])),
  );
  const replies = threads.flatMap(({ discussion, posts = [] }) => posts.map(postReply(thread, String(discussion.id))));
  const ci = await amadanCi(thread, cli);
  if (!ci && !branch && !gitFailed) {
    const visible = !scoped || scoped.code ? items : await all();
    if (!Array.isArray(visible)) throw new Error('Could not verify Amadan repository');
    branch = { tip: previous?.branch?.tip, outcome: 'closed or abandoned' };
  }
  const extras = changesSince(thread, previous, { branch, handoff, items: dependencies ? items : [] });
  if (handoffs && !handoff) {
    extras.snapshot.handoff = previous?.handoff;
    extras.snapshot.handoffRevision = previous?.handoffRevision;
  }
  return {
    ...extras,
    terminal: Boolean(branch?.outcome),
    replies: [...opened, ...replies],
    discussions: listed.map(reviewOf).filter(Boolean),
    ci,
  };
}

export function amadanEvents({ activity, seenDiscussions, ciSeen }) {
  const events = [...(activity.events ?? [])];
  const reviews = activity.discussions ?? [];
  if (seenDiscussions) {
    for (const review of reviews) {
      if (review.id in seenDiscussions && seenDiscussions[review.id] !== review.review && verdictWords[review.review]) {
        const by = review.reviewer ? ` by ${review.reviewer}` : '';
        events.push({
          kind: 'feedback',
          id: `review:${review.id}:${review.review}:${review.at}`,
          text: `review #${review.id} ${verdictWords[review.review]}${by}`,
        });
      }
    }
  }
  let ci = ciSeen ?? null;
  if (activity.ci?.head) {
    const { head, state, summary } = activity.ci;
    const green = turnedGreen(ciSeen, { head, failing: state === 'fail', pending: state === 'pending', passed: state === 'pass' });
    const redBefore = ciSeen?.head === head && Boolean(ciSeen.red);
    ci = { ...green.next, red: redBefore || state === 'fail' };
    if (green.report) {
      events.push({ kind: 'green', id: `green:${head}`, head, text: `CI passed on ${head} after a failing or pending run` });
    }
    if (state === 'fail' && ciSeen && !redBefore) {
      events.push({ kind: 'attention', id: `red:${head}`, head, text: `CI failed on ${head}${summary ? `: ${summary}` : ''}` });
    }
  }
  return { events, discussions: Object.fromEntries(reviews.map(review => [review.id, review.review])), ci };
}

export const amadanCiKey = thread =>
  thread.inbox ? `${thread.hub}/${thread.repo}:inbox` : `${thread.hub}/${thread.repo}@${thread.branch ?? thread.discussion}`;

export function amadanCredential(env = process.env, run = execFileSync) {
  return readCli(['auth', 'whoami'], { env, run }) ? 'amadan-cli' : undefined;
}

export const amadanServices = {
  names: { amadan: 'Amadan' },
  credentials: { amadan: { read: env => amadanCredential(env) } },
  help: {
    amadan:
      'No Amadan sign-in: install the amadan CLI (`go install amadan.net/amadan/amadan/cmd/amadan@latest`), connect it with `amadan agent connect` or `amadan auth login`, and for a self-hosted hub set AMADAN_HUB or run `amadan hub <url>`',
  },
};
