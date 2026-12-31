import { removalDetails } from './merge-queue.mjs';
import { githubEyes } from './review-claims.mjs';
import { pollReader } from './review-poll.mjs';

export const login = item => item.user?.login ?? '';

const reviewThreadsQuery =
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
            ... on CheckRun { isRequired(pullRequestNumber:$number) name detailsUrl url status conclusion }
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

function cancellationJobs(runs, sha, repo) {
  const currentRuns = runs.filter(run => !run.head_sha || run.head_sha === sha);
  const jobs = currentRuns.map(run => {
    const url = run.details_url ?? run.html_url ?? '';
    const id = /\/actions\/runs\/(\d+)(?:[/?#]|$)/.exec(url)?.[1];
    const runUrl = `https://github.com/${repo}/actions/runs/${id}`;
    const current = run.head_sha === sha && run.app?.slug === 'github-actions';
    const jobId = current && id && url.startsWith(runUrl) && /^\/job\/(\d+)(?:[/?#]|$)/.exec(url.slice(runUrl.length))?.[1];
    return { name: run.name, result: run.conclusion ?? run.status, id, current, jobId, runUrl };
  });
  return { jobs, approval: approvalNotice(currentRuns) };
}

const hasLiveSibling = (gh, root, run, restarted) =>
  gh(`${root}/actions/runs?head_sha=${run.head_sha}&per_page=100`, { fresh: true }).flatMap(page => page.workflow_runs)
    .some(other => other.workflow_id === run.workflow_id && other.id !== run.id && (other.status !== 'completed' || restarted.has(other.id)));

async function retryJob(gh, client, root, pull, restarted, job, reserve) {
  const { sha, ref } = pull.head;
  const url = `${root}/actions/runs/${job.id}`;
  const [run] = gh(url);
  if (run?.status !== 'completed') return;
  if (!ref || ref.startsWith('gh-readonly-queue/') || run.head_sha !== sha || run.head_branch !== ref || String(run.id) !== job.id ||
      !['pull_request', 'push'].includes(run.event)) return;
  if (pull.head.repo?.id && run.head_repository?.id !== pull.head.repo.id) return;
  if (run.pull_requests?.length && !run.pull_requests.some(item => item.number === pull.number)) return;
  const jobs = gh(`${url}/jobs?filter=latest&per_page=100`).flatMap(page => page.jobs);
  if (!jobs.some(item => String(item.id) === job.jobId && String(item.run_id) === job.id && item.head_sha === sha &&
      item.name === job.name && item.conclusion === job.result)) return;
  if (hasLiveSibling(gh, root, run, restarted)) return;
  const [current] = gh(`${root}/pulls/${pull.number}`, { fresh: true });
  if (current?.state !== 'open' || current.draft || current.head?.sha !== sha || current.head.ref !== ref || !reserve()) return;
  restarted.add(run.id);
  await client.retryJob(`${root}/actions/jobs/${job.jobId}/rerun`);
  return job.runUrl;
}

export const needsApproval = check => check.conclusion?.toLowerCase() === 'action_required';

export function approvalNotice(checks) {
  const waiting = checks.filter(needsApproval).map(check => {
    const url = check.details_url || check.detailsUrl || check.html_url || check.url;
    return url ? `${check.name} (${url})` : check.name;
  });
  if (waiting.length) return `waiting for maintainer approval: ${waiting.join(', ')}`;
}

const passedConclusions = ['success', 'neutral', 'skipped'];

const replacedBy = run => other =>
  other.name === run.name && run.app?.id !== undefined && other.app?.id === run.app.id && other.id > run.id;

export function checkResult(allRuns, statuses) {
  const runs = allRuns.filter(run => !['cancelled', 'stale'].includes(run.conclusion) || !allRuns.some(replacedBy(run)));
  const waiting = run => !run.conclusion || needsApproval(run) || (run.status && run.status !== 'completed');
  const failures = [
    ...runs.filter(run => !waiting(run) && !passedConclusions.includes(run.conclusion)).map(run => run.name),
    ...statuses.filter(status => !['success', 'pending'].includes(status.state)).map(status => status.context),
  ];
  const pending = runs.length + statuses.length === 0 || runs.some(waiting) || statuses.some(status => status.state === 'pending');
  return { failures, pending };
}

function reviewChecks(host, sha) {
  const runs = host.checks(sha);
  const approval = approvalNotice(runs);
  if (approval) return { pending: true, approval };
  const { failures, pending } = checkResult(runs, host.statuses(sha));
  return pending ? { pending } : { failures };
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
      const restarted = new Set();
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
        reviewed: () => mine.some(review => review.commit_id === sha && ['PENDING', 'COMMENTED', 'APPROVED', 'CHANGES_REQUESTED'].includes(review.state)),
        cancellationJobs: () => cancellationJobs(this.checks(sha), sha, repo),
        retryJob: client.retryJob && ((job, reserve) => retryJob(gh, client, root, pull, restarted, job, reserve)),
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
