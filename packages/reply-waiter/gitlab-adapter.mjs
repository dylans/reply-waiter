import { gitlabEyes } from './review-claims.mjs';
import { allPages, pollReader, trackedRequests } from './review-poll.mjs';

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

async function reviewPipelines(host, source, request) {
  const { sha } = request;
  const recent = new Map();
  for (const item of await source.checks()) {
    const key = JSON.stringify([item.ref, item.source]);
    if (item.sha === sha && (!recent.has(key) || item.id > recent.get(key).id)) recent.set(key, item);
  }
  const pipelines = [...recent.values()];
  const detail = await source.request();
  if (detail.sha !== sha) return { moved: true };
  if (detail.head_pipeline && !pipelines.some(item => item.id === detail.head_pipeline.id)) pipelines.push(detail.head_pipeline);
  if (!pipelines.length || pipelines.some(item => !['success', 'failed', 'canceled', 'skipped', 'manual', 'scheduled'].includes(item.status))) return { pending: true };
  const failures = [];
  for (const pipeline of pipelines.filter(item => ['failed', 'canceled'].includes(item.status))) {
    const jobs = await host.jobs(pipeline.id);
    const failed = jobs.filter(job => ['failed', 'canceled'].includes(job.status)).map(job => job.name);
    failures.push(...(failed.length ? failed : [`pipeline ${pipeline.id}`]));
  }
  return (await host.request(request.iid, { fresh: true })).sha === sha ? { failures } : { moved: true };
}

export function gitlabAdapter(read, project) {
  const get = pollReader(read);
  const capabilities = new Set(['openRequests', 'request', 'reviewEvidence', 'reviews', 'approvals', 'approvalRules', 'comments', 'reactions', 'checks', 'threads', 'files', 'compare', 'versions', 'issues', 'jobs']);
  const base = `https://${project.host}/api/v4/projects/${encodeURIComponent(project.project)}`;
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
      const mine = notes.filter(note => note.author?.username === me);
      return {
        sha, ref: `!${iid}`, target: { service: 'gitlab', host: 'https://' + project.host, project: project.project, iid },
        reviewing: me && request.reviewers?.some(person => person?.username === me) && mine.some(note => !note.system),
        approvedSince: time => mine.some(note => note.system && Date.parse(note.created_at) >= time && /^approved this merge request/i.test(note.body)),
        reactions: source.reactions,
        checks: () => reviewPipelines(this, source, request),
      };
    },
    jobs: id => allPages(get, `${base}/pipelines/${id}/jobs`),
    compare: (from, to) => get(`${base}/repository/compare?from=${from}&to=${to}&straight=true`),
  };
}
