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

export function gitlabAdapter(read, project) {
  const get = pollReader(read);
  const capabilities = new Set(['openRequests', 'request', 'reviews', 'approvals', 'approvalRules', 'comments', 'reactions', 'checks', 'threads', 'files', 'compare', 'versions', 'issues', 'jobs']);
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
    jobs: id => allPages(get, `${base}/pipelines/${id}/jobs`),
    compare: (from, to) => get(`${base}/repository/compare?from=${from}&to=${to}&straight=true`),
  };
}
