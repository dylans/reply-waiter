import { stringsIn } from './hook-input.mjs';
import { reviewFeatures } from './review-features.mjs';
import { amadanAdapter, amadanCredential, amadanSignInProblem, checkoutLookup, discussionLink, fingerprint, repoArgument } from './amadan-adapter.mjs';
import { turnedGreen } from './wake-engine/index.mjs';

export { amadanCredential, amadanSignInProblem, runAmadan, sharedLists } from './amadan-adapter.mjs';

const maxThreadReads = 10;
const ownPostSlackMs = 5 * 1000;
const amadanVerb = /\bamadan\s+(discuss\s+(?:reply|new|verdict)|branch\s+review-request)\b([^\n|;&]*)/;
const postedLines = [
  { pattern: /Replied to discussion (\d+)\./, kind: 'discussion' },
  { pattern: /Discussion (\d+) created\./, kind: 'discussion' },
  { pattern: /Review (\d+): review pending\./, kind: 'discussion' },
  { pattern: /Review (\d+) requested on (\S+) (?:—|from )/, kind: 'branch' },
];
const verdictWords = { approved: 'was approved', 'changes-requested': 'had changes requested' };
const branchLink = (hub, repo, branch) => `${hub.replace(/\/+$/, '')}/${repo}/-/branch/${branch}`;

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

const replyMark = ({ last_reply, replies }) => `${last_reply}:${replies ?? ''}`;

const reviewOf = discussion =>
  discussion.review
    ? { id: String(discussion.id), review: discussion.review, reviewer: discussion.claimed_by || null, at: discussion.review_at ?? 0 }
    : null;

export function amadanInbox(repo, cwd, hub = checkoutLookup.hub(cwd)) {
  if (!repoArgument.test(repo)) throw new Error('Expected an Amadan namespace/repository');
  return { service: 'amadan', repo, hub, cwd, inbox: true, threadId: repo + ':inbox', where: `${hub}/${repo}` };
}

function changesSince({ thread, previous, features }, { branch, handoff, items = [], me, amadanInboxUnassigned, dependencies = true }) {
  const events = [];
  const snapshot = { branch };
  const mine = thread.inbox ? items.filter(item => item.state === 'open' && item.claimed_by === me) : [];
  const context = { thread, previous, items, mine };
  const apply = result => {
    Object.assign(snapshot, result.state);
    for (const { kind, key, text } of result.events ?? []) {
      const id = fingerprint([thread.hub, thread.repo, key]);
      events.push({ kind, id, claim: id, text });
    }
  };
  if (branch?.outcome) apply(features.landing({ previous, thread, branch }));
  if (handoff) apply(handoff);
  if (thread.inbox) apply(features.assignments({ ...context, me, amadanInboxUnassigned }));
  if (dependencies) apply(features.dependencies(context));
  return { snapshot, events };
}

export async function amadanActivity(
  thread,
  cli,
  {
    previous,
    git,
    amadanInboxUnassigned = process.env.REPLY_WAITER_AMADAN_INBOX_UNASSIGNED === '1',
    handoffs = process.env.REPLY_WAITER_AMADAN_HANDOFFS === '1',
    dependencies = process.env.REPLY_WAITER_AMADAN_DEPENDENCIES === '1',
    sharedList = false,
    onError = () => {},
  } = {},
) {
  const host = amadanAdapter(thread, cli, git);
  const features = reviewFeatures(host, { handoffs }, 'amadan');
  const context = { thread, previous, features };
  if (thread.inbox) {
    const me = await host.identity();
    const items = await host.discussions();
    return { replies: [], ...changesSince(context, { items, me, dependencies, amadanInboxUnassigned }) };
  }
  if (!thread.branch) {
    const { discussion, posts = [] } = await host.comments(thread.discussion);
    const extras = dependencies ? changesSince(context, { items: [discussion, ...(discussion.blockers ?? [])] }) : {};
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
  if (host.capabilities.has('ancestry')) {
    try {
      branch = await host.ancestry(previous?.branch);
    } catch (error) {
      onError(error, 'amadan');
      gitFailed = true;
      branch = previous?.branch;
    }
  }
  if (branch?.outcome) return { replies: [], terminal: true, ...changesSince(context, { branch }) };
  const postedAt = Date.parse(thread.since ?? thread.postedAt);
  const after = seconds => Number(seconds) * 1000 > postedAt;
  const { scoped, listed, items } = await host.branchDiscussions(dependencies || sharedList);
  const handoff = await features.handoff?.({ host, thread, previous, onError });
  const opened = listed.filter(discussion => !discussion.status && after(discussion.created)).map(openedReply(thread));
  const answered = listed.filter(discussion => after(discussion.last_reply ?? 0));
  const unread = answered.filter(discussion => thread.read?.[discussion.id] !== replyMark(discussion));
  const reading = unread.sort((a, b) => a.last_reply - b.last_reply).slice(0, maxThreadReads);
  const threads = await Promise.all(
    reading.map(discussion => host.comments(String(discussion.id))),
  );
  const replies = threads.flatMap(({ discussion, posts = [] }) => posts.map(postReply(thread, String(discussion.id))));
  const kept = answered.filter(({ id }) => thread.read?.[id]).map(({ id }) => [id, thread.read[id]]);
  const read = Object.fromEntries([...kept, ...reading.map(discussion => [discussion.id, replyMark(discussion)])]);
  const ci = await host.checks();
  if (!ci && !branch && !gitFailed) {
    const visible = scoped ? await host.discussions() : items;
    if (!Array.isArray(visible)) throw new Error('Could not verify Amadan repository');
    branch = { tip: previous?.branch?.tip, outcome: 'closed or abandoned' };
  }
  const extras = changesSince(context, { branch, handoff, items: dependencies ? items : [] });
  return {
    ...extras,
    terminal: Boolean(branch?.outcome),
    replies: [...opened, ...replies],
    read,
    discussions: listed.map(reviewOf).filter(Boolean),
    ci,
  };
}

export function amadanEvents({ activity, seenDiscussions, ciSeen, since }) {
  const events = [...(activity.events ?? [])];
  const reviews = activity.discussions ?? [];
  const decidedSince = review => review.at * 1000 > Date.parse(since) + ownPostSlackMs;
  for (const review of reviews) {
    const seen = seenDiscussions?.[review.id];
    const changed = seen ? seen !== review.review : decidedSince(review);
    if (changed && verdictWords[review.review]) {
      const by = review.reviewer ? ` by ${review.reviewer}` : '';
      events.push({
        kind: 'feedback',
        id: `review:${review.id}:${review.review}:${review.at}`,
        text: `review #${review.id} ${verdictWords[review.review]}${by}`,
      });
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

const amadanHelp = {
  missing: {
    text: "amadan isn't on the PATH this hook runs with",
    fix: 'Install it with `go install amadan.net/amadan/amadan/cmd/amadan@latest`. If it already works in your terminal, add its folder to the PATH that Claude Code, Codex or opencode starts with. Then restart the session.',
  },
  'signed-out': {
    text: 'amadan is installed but not signed in',
    fix: 'Run `amadan agent connect` or `amadan auth login`. For a self-hosted hub, first set AMADAN_HUB or run `amadan hub <url>`.',
  },
};

export const amadanProblem = (problem = amadanSignInProblem()) => (amadanHelp[problem] ? { id: `amadan-${problem}`, ...amadanHelp[problem] } : null);

const hubEnv = (thread, env) => (thread?.hub ? { ...env, AMADAN_HUB: thread.hub } : env);

export const amadanThreadProblem = (thread, env = process.env) => amadanProblem(amadanSignInProblem(hubEnv(thread, env)));

export const amadanServices = {
  names: { amadan: 'Amadan' },
  credentials: { amadan: { read: env => amadanCredential(env) } },
};
