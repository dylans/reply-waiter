import { execFile, execFileSync } from 'node:child_process';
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

const stringsIn = value => {
  if (typeof value === 'string') {
    return [value];
  }
  if (value && typeof value === 'object') {
    return Object.values(value).flatMap(stringsIn);
  }
  return [];
};

const firstLine = text => String(text ?? '').trim().split('\n')[0] ?? '';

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
  const repo = verb[2].trim().split(/\s+/).find(word => repoArgument.test(word)) ?? lookup.repo(cwd);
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
    agentSession: session,
    postedAt: new Date(now - ownPostSlackMs).toISOString(),
    where: branch ? branchLink(hub, repo, branch) : discussionLink(hub, repo, discussion),
  };
}

export function runAmadan(args, { hub, env = process.env, run = execFile } = {}) {
  return new Promise(resolve => {
    run('amadan', args, { env: { ...env, AMADAN_HUB: hub }, encoding: 'utf8', timeout: cliTimeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : -1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') || (error && typeof error.code !== 'number' ? error.message : '') });
    });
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
  ...postReply(thread, String(discussion.id))({ ...discussion, id: 'opened', body: [discussion.title, discussion.body].filter(Boolean).join('\n') }),
  inThread: false,
});

const reviewOf = discussion =>
  discussion.review ? { id: String(discussion.id), review: discussion.review, reviewer: discussion.claimed_by || null, at: discussion.review_at ?? 0 } : null;

export async function amadanCi(thread, cli) {
  const result = await cli(['ci', 'status', thread.repo, '-branch', thread.branch]);
  const header = ciHeader.exec(result.stdout);
  if (!header) {
    throw failure(result);
  }
  const state = { 0: 'pass', 1: 'fail', 2: 'pending', 3: 'pending' }[result.code] ?? 'pending';
  return { head: header[1], state, label: header[2].trim(), summary: state === 'fail' ? failedUnit.exec(result.stdout)?.[0] ?? null : null };
}

export async function amadanActivity(thread, cli = args => runAmadan(args, { hub: thread.hub })) {
  if (!thread.branch) {
    const { discussion, posts = [] } = await readJson(cli, ['discuss', 'show', thread.repo, thread.discussion, '-json']);
    return { replies: posts.map(postReply(thread, thread.discussion)), discussions: [reviewOf(discussion)].filter(Boolean), ci: null };
  }
  const postedAt = Date.parse(thread.postedAt);
  const after = seconds => Number(seconds) * 1000 > postedAt;
  const listed = await readJson(cli, ['discuss', 'list', thread.repo, '-branch', thread.branch, '-state', 'all', '-json']);
  const opened = listed.filter(discussion => !discussion.status && after(discussion.created)).map(openedReply(thread));
  const answered = listed.filter(discussion => after(discussion.last_reply ?? 0)).slice(0, maxThreadReads);
  const threads = await Promise.all(answered.map(discussion => readJson(cli, ['discuss', 'show', thread.repo, String(discussion.id), '-json'])));
  const replies = threads.flatMap(({ discussion, posts = [] }) => posts.map(postReply(thread, String(discussion.id))));
  return {
    replies: [...opened, ...replies],
    discussions: listed.map(reviewOf).filter(Boolean),
    ci: await amadanCi(thread, cli),
  };
}

export function amadanEvents({ activity, seenDiscussions, ciSeen }) {
  const events = [];
  const reviews = activity.discussions ?? [];
  if (seenDiscussions) {
    for (const review of reviews) {
      if (review.id in seenDiscussions && seenDiscussions[review.id] !== review.review && verdictWords[review.review]) {
        const by = review.reviewer ? ` by ${review.reviewer}` : '';
        events.push({ kind: 'feedback', id: `review:${review.id}:${review.review}:${review.at}`, text: `review #${review.id} ${verdictWords[review.review]}${by}` });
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

export const amadanCiKey = thread => `${thread.hub}/${thread.repo}@${thread.branch ?? thread.discussion}`;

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
