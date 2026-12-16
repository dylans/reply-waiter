import { removalDetails } from './merge-queue.mjs';
import { githubEyes } from './review-claims.mjs';
import { pollReader } from './review-poll.mjs';

export const login = item => item.user?.login ?? '';

export const reviewThreadsQuery =
  'query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { nodes { id isResolved path } } } } }';

export const readinessQuery = `query($owner:String!, $name:String!, $number:Int!, $after:String) {
  repository(owner:$owner,name:$name) {
    pullRequest(number:$number) {
      state isDraft headRefOid reviewDecision isInMergeQueue
      latestOpinionatedReviews(first:100,writersOnly:true) { nodes { state author { __typename login } } }
      reviewRequests(first:100) { nodes { requestedReviewer { ... on Team { slug } } } }
      commits(last:1) { nodes { commit {
        oid statusCheckRollup { contexts(first:100, after:$after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            ... on CheckRun { isRequired(pullRequestNumber:$number) status conclusion }
            ... on StatusContext { isRequired(pullRequestNumber:$number) state }
          }
        } }
      } } }
    }
  }
}`;

const statusQuery = `query($owner:String!, $name:String!, $sha:String!) {
  repository(owner:$owner, name:$name) {
    object(expression:$sha) { ... on Commit { statusCheckRollup { state } } }
  }
}`;

function approvals(gh, owner, name, pull, detail) {
  const sha = pull.head.sha;
  const required = [];
  const variables = { owner, name, number: pull.number };
  let pr;
  let head;
  for (;;) {
    const response = gh.graphql(readinessQuery, variables);
    pr = response?.data?.repository?.pullRequest;
    if (response?.errors?.length || !pr) throw new Error('Readiness unavailable');
    head = pr.commits.nodes[0]?.commit;
    if (pr.isDraft || pr.state !== 'OPEN' || pr.headRefOid !== sha || head?.oid !== sha || detail?.head?.sha !== sha) return null;
    if (pr.isInMergeQueue) break;
    const contexts = head.statusCheckRollup?.contexts;
    if (!contexts) break;
    required.push(...contexts.nodes.filter(check => check.isRequired));
    if (!contexts.pageInfo.hasNextPage) break;
    const cursor = contexts.pageInfo.endCursor;
    if (!cursor || cursor === variables.after) throw new Error('Missing readiness cursor');
    variables.after = cursor;
  }
  return { pr, required };
}

function cancellationJobs(runs, sha) {
  const jobs = runs.filter(run => !run.head_sha || run.head_sha === sha).map(run => ({
    name: run.name, result: run.conclusion ?? run.status,
    id: /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(run.details_url ?? run.html_url)?.[1],
  }));
  return { jobs };
}

function reviewChecks(host, sha) {
  const runs = host.checks(sha);
  const statuses = host.statuses(sha);
  if ((!runs.length && !statuses.length) || runs.some(run => run.status !== 'completed' || !run.conclusion) ||
      statuses.some(status => status.state === 'pending')) return { pending: true };
  const failures = runs.filter(run => ['failure', 'cancelled', 'timed_out', 'action_required', 'startup_failure', 'stale'].includes(run.conclusion)).map(run => run.name);
  failures.push(...statuses.filter(status => status.state !== 'success').map(status => status.context));
  return { failures };
}

export function githubAdapter(client, repo) {
  const gh = pollReader(client);
  if (client.page) gh.page = pollReader(url => client.page(url));
  if (client.graphql) gh.graphql = (...args) => client.graphql(...args);
  const [owner, name] = repo.split('/');
  const root = `repos/${repo}`;
  const pull = number => `${root}/pulls/${number}`;
  const issue = number => `${root}/issues/${number}`;
  const comparison = (from, to) => `${root}/compare/${from}...${to}`;
  return {
    capabilities: new Set([
      'openRequests', 'request', 'reviewEvidence', 'cancellationJobs', 'reviews', 'comments', 'reviewComments', 'reactions', 'checks', 'statuses', 'files', 'compare', 'timeline',
      ...(gh.graphql ? ['approvals', 'threads', 'statusRollup', 'removal'] : []),
    ]),
    openRequests: () => gh(`${root}/pulls?state=open&per_page=100`),
    request: (number, options) => gh(pull(number), options)[0],
    reviewEvidence(pull, reviews, me) {
      const { number, head: { sha } } = pull;
      const mine = reviews.filter(review => review.user?.login === me);
      return {
        sha, ref: `#${number}`, target: { service: 'github', repo, number },
        holdEvidence(isHuman) {
          const latest = new Map();
          for (const review of reviews) {
            if (review.commit_id === sha && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) latest.set(review.user?.login, review);
          }
          if (latest.has(me) && latest.get(me).state !== 'DISMISSED') return { decided: true };
          const blocker = [...latest.values()].find(item => item.state === 'CHANGES_REQUESTED' && isHuman(item.user));
          return { reviewer: blocker?.user.login };
        },
        own: pull.user?.login === me,
        reviewer: mine.some(review => review.commit_id === sha),
        cancellationJobs: () => cancellationJobs(this.checks(sha), sha),
        reviewing: mine.some(review => review.commit_id === sha && ['PENDING', 'COMMENTED'].includes(review.state)),
        approvedSince: time => mine.some(review => review.state === 'APPROVED' && Date.parse(review.submitted_at) >= time),
        reactions: () => this.reactions(number),
        checks: () => reviewChecks(this, sha),
        currentHead: () => this.request(number, { fresh: true })?.head?.sha,
      };
    },
    reviews: number => gh(`${pull(number)}/reviews?per_page=100`),
    comments: number => gh(`${issue(number)}/comments?per_page=100`),
    reviewComments: number => gh(`${pull(number)}/comments?per_page=100`),
    timeline: number => gh(`${issue(number)}/timeline?per_page=100`),
    reactions: number => githubEyes(gh(`${issue(number)}/reactions?content=eyes&per_page=100`)),
    files: number => gh(`${pull(number)}/files?per_page=100`),
    checks: sha => gh(`${root}/commits/${sha}/check-runs?filter=latest&per_page=100`).flatMap(page => page.check_runs ?? [page]),
    statuses: sha => gh(`${root}/commits/${sha}/status?per_page=100`).flatMap(page => page.statuses ?? [page]).filter(status => status.context),
    statusRollup: sha => gh.graphql(statusQuery, { owner, name, sha }),
    approvals: (request, detail) => approvals(gh, owner, name, request, detail),
    threads: gh.graphql && (number => gh.graphql(reviewThreadsQuery, { owner, name, number })?.data?.repository?.pullRequest?.reviewThreads?.nodes ?? []),
    removal: (request, event) => removalDetails(gh, repo, request, event),
    compare(from, to) {
      const url = comparison(from, to);
      return gh.page ? gh.page(url) : gh(url)[0];
    },
    commitRange(previous, head, base) {
      let page;
      try {
        page = this.compare(previous, head);
      } catch (error) {
        if (error.status === 1 && /404/.test(String(error.stderr))) return { rewritten: true };
        throw error;
      }
      if (!page) throw new Error('Missing comparison');
      const commits = page.commits.map(item => ({
        id: item.sha, parents: item.parents.map(parent => parent.sha), subject: item.commit.message,
      }));
      const own = commits.some(item => item.parents.length > 1) ? this.baseCommits(base, head) : commits.map(item => item.id);
      return {
        previous, head, base, commits, own: new Set(own),
        rewritten: (page.merge_base_commit && page.merge_base_commit.sha !== previous) || ['behind', 'diverged'].includes(page.status),
        incomplete: page.total_commits > commits.length, fileCount: page.files.length === 300 ? '300+' : page.files.length,
      };
    },
    commits: (from, to) => gh(comparison(from, to)).flatMap(page => page.commits ?? []),
    baseCommits: (base, to) => gh(comparison(encodeURIComponent(base), to) + '?per_page=100').flatMap(page => page.commits.map(item => item.sha)),
  };
}
