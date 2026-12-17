import { gitlabEyes } from './review-claims.mjs';
import { allPages, pollReader, trackedRequests } from './review-poll.mjs';

export const projectKey = project => `${project.host}/${project.project}`;

export const projectOrigin = project => project.host.startsWith('http://') ? project.host : 'https://' + project.host;

export const usernamesOf = people => (people ?? []).map(person => person?.username).filter(Boolean);

export const after = (stamp, since) => Date.parse(stamp ?? 0) > Date.parse(since);

const versionAt = (versions, comment) => versions.filter(item => Date.parse(item.created_at) <= Date.parse(comment.created_at))
  .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];

async function latestComment(source, first, me, before) {
  let notes = first;
  for (let page = 2; ; page++) {
    const comment = notes.find(note => !note.system && note.author?.username === me);
    if (comment) return { id: comment.id, created_at: comment.created_at };
    if (notes.length < 100 || (before?.searchedNotes && notes.some(note => before.notes.includes(note.id)))) return before?.comment;
    const next = await source.comments('desc', page);
    if (next[0]?.id === notes[0].id) throw new Error('GitLab notes page did not advance');
    notes = next;
  }
}

async function blockingReviewer(source, me, comment, isHuman) {
  const reviewers = await source.reviews();
  if (reviewers.some(item => item.user.username === me && item.state === 'approved')) return { decided: true };
  const others = reviewers.filter(item => isHuman(item.user));
  const request = others.find(item => item.state === 'requested_changes');
  if (request || !others.length) return { reviewer: request?.user.username };
  for (const thread of await source.threads()) {
    const first = thread.notes?.[0];
    if (first?.resolvable && !first.resolved && Date.parse(first.created_at ?? 0) > Date.parse(comment.created_at) &&
        isHuman(first.author) && others.some(item => item.user.username === first.author.username)) return { reviewer: first.author.username };
  }
  return {};
}

export function gitlabRequest(get, url, capabilities = new Set(['approvalRules'])) {
  return {
    request: options => get(url, options),
    reviews: () => get(`${url}/reviewers`),
    approvals: () => get(`${url}/approvals`),
    async approvalRules() {
      if (!capabilities.has('approvalRules')) return undefined;
      try {
        return (await get(`${url}/approval_state`)).rules ?? [];
      } catch (error) {
        if (error.status !== 404) throw error;
        capabilities.delete('approvalRules');
        return undefined;
      }
    },
    async blockedByDiscussion(detail) {
      const resolved = detail.blocking_discussions_resolved;
      if (typeof resolved === 'boolean') return !resolved;
      for (let page = 1; ; page++) {
        const threads = await this.threads(page);
        if (threads.some(thread => thread.notes.some(note => note.resolvable && !note.resolved && note.blocking !== false))) return true;
        if (threads.length < 100) return false;
      }
    },
    threads: page => get(`${url}/discussions?per_page=100` + (page ? '&page=' + page : '')),
    files: page => get(`${url}/diffs?per_page=100&page=${page}`),
    comments: (sort, page) => get(`${url}/notes?sort=${sort}&order_by=created_at&per_page=100` + (page ? '&page=' + page : '')),
    reactions: async () => gitlabEyes(await allPages(get, `${url}/award_emoji`)),
    checks: () => allPages(get, `${url}/pipelines`),
    recentPipelines: () => get(`${url}/pipelines?per_page=5`),
    versions: () => get(`${url}/versions?per_page=100`),
    version: id => get(`${url}/versions/${id}`),
  };
}

const pipelinePending = item => !['success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled'].includes(item.status);

async function cancellationJobs(host, source, { sha, iid, source_branch: branch }) {
  const pipelines = (await source.checks()).filter(item => item.sha === sha);
  const latest = Math.max(...pipelines.map(item => item.id));
  const jobs = [];
  for (const pipeline of pipelines) {
    if (pipeline.status === 'canceled' && pipeline.id < latest) continue;
    const rows = await host.jobs(pipeline.id);
    const current = pipeline.ref === `refs/merge-requests/${iid}/head` ||
      (branch && !branch.startsWith('refs/') && pipeline.ref === branch);
    for (const job of rows) {
      const eligible = current && (!job.commit || job.commit.id === sha) && Number.isSafeInteger(job.id);
      jobs.push({ name: job.name, id: job.id, result: job.status, current: eligible, jobId: eligible ? String(job.id) : undefined });
    }
  }
  return { jobs, pending: pipelines.some(pipelinePending) };
}

async function reviewPipelines(host, source, sha) {
  const recent = new Map();
  for (const item of await source.checks()) {
    const key = JSON.stringify([item.ref, item.source]);
    if (item.sha === sha && (!recent.has(key) || item.id > recent.get(key).id)) recent.set(key, item);
  }
  const pipelines = [...recent.values()];
  const detail = await source.request();
  if (detail.sha !== sha) return { moved: true };
  if (detail.head_pipeline && !pipelines.some(item => item.id === detail.head_pipeline.id)) pipelines.push(detail.head_pipeline);
  if (!pipelines.length || pipelines.some(pipelinePending)) return { pending: true };
  const failures = [];
  for (const pipeline of pipelines.filter(item => ['failed', 'canceled'].includes(item.status))) {
    const jobs = await host.jobs(pipeline.id);
    const failed = jobs.filter(job => ['failed', 'canceled'].includes(job.status)).map(job => job.name);
    failures.push(...(failed.length ? failed : [`pipeline ${pipeline.id}`]));
  }
  return { failures };
}

export function gitlabAdapter(read, project) {
  const get = pollReader(read);
  const capabilities = new Set(['openRequests', 'request', 'reviewEvidence', 'cancellationJobs', 'reviews', 'approvals', 'approvalRules', 'comments', 'reactions', 'checks', 'threads', 'files', 'compare', 'versions', 'issues', 'jobs']);
  const origin = projectOrigin(project);
  const base = `${origin}/api/v4/projects/${encodeURIComponent(project.project)}`;
  const ref = id => gitlabRequest(get, `${base}/merge_requests/${id}`, capabilities);
  const opened = async (kind, field, since) => {
    const query = new URLSearchParams({ state: 'opened', per_page: '100', order_by: field, sort: 'desc' });
    if (since) query.set(field === 'updated_at' ? 'updated_after' : 'created_after', since);
    return (await get(`${base}/${kind}?${query}`)) ?? [];
  };
  return {
    capabilities,
    openRequests: since => opened('merge_requests', 'updated_at', since),
    issues: since => opened('issues', 'created_at', since),
    tracked: (requests, known, tracked, onError) => trackedRequests(requests, known, tracked, get, base, onError, project),
    ref,
    request: (id, options) => ref(id).request(options),
    reviewEvidence(request, notes, me) {
      const { iid, sha } = request;
      const source = ref(iid);
      const reviewer = me && request.reviewers?.some(person => person?.username === me);
      const mine = notes.filter(note => note.author?.username === me);
      return {
        sha, ref: `!${iid}`, target: { service: 'gitlab', host: origin, project: project.project, iid },
        latestComment: (page, before) => latestComment(source, page, me, before),
        commitRange: async comment => {
          const versions = await source.versions();
          const latest = versions.find(item => item.head_commit_sha === sha);
          const previous = versionAt(versions, comment)?.head_commit_sha;
          if (!latest || !previous || previous === sha) return;
          const version = await source.version(latest.id);
          if (version.head_commit_sha !== sha) return;
          const comparison = await this.compare(previous, sha);
          const commits = version.commits.toSorted((a, b) => Date.parse(a.committed_date) - Date.parse(b.committed_date));
          return {
            previous, head: sha, base: request.target_branch, own: new Set(commits.map(item => item.id)),
            commits: commits.map(item => ({ id: item.id, parents: item.parent_ids, subject: item.title })),
            incomplete: comparison.compare_timeout || version.state === 'overflow',
            fileCount: comparison.compare_timeout ? 'unknown' : comparison.diffs.length,
          };
        },
        async commentVersion(previous) {
          const note = mine.findLast(item => !item.system);
          if (!note || note.id === previous?.id || (previous && !(Date.parse(note.created_at ?? 0) > Date.parse(previous.created_at)))) return;
          const version = versionAt(await source.versions(), note);
          if (version) return { comment: { id: note.id, created_at: note.created_at }, commentHead: version.head_commit_sha };
        },
        holdEvidence: (isHuman, current) => sha && current.commentHead === sha ? blockingReviewer(source, me, current.comment, isHuman) : {},
        own: request.author?.username === me, reviewer,
        cancellationJobs: () => cancellationJobs(this, source, request),
        async reviewed() {
          const note = mine.findLast(item => !item.system || /^approved this merge request/i.test(item.body));
          return reviewer && note && versionAt(await source.versions(), note)?.head_commit_sha === sha;
        },
        retryJob: read.retryJob && (async (job, reserve) => {
          const current = await source.request({ fresh: true });
          if (current?.state !== 'opened' || current.draft || current.work_in_progress || current.sha !== sha ||
              current.source_branch !== request.source_branch || !reserve()) return;
          const retried = await read.retryJob(`${base}/jobs/${job.jobId}/retry`);
          return `${origin}/${project.project}/-/jobs/${retried?.id ?? job.id}`;
        }),
        reviewing: reviewer && mine.some(note => !note.system),
        approvedSince: time => mine.some(note => note.system && Date.parse(note.created_at) >= time && /^approved this merge request/i.test(note.body)),
        reactions: source.reactions,
        checks: () => reviewPipelines(this, source, sha),
        currentHead: async () => (await source.request({ fresh: true })).sha,
      };
    },
    jobs: id => allPages(get, `${base}/pipelines/${id}/jobs`),
    compare: (from, to) => get(`${base}/repository/compare?from=${from}&to=${to}&straight=true`),
  };
}
