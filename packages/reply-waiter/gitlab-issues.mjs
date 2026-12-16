import { after, projectKey, usernamesOf } from './gitlab-adapter.mjs';

const keptIssues = 500;
export const issues = { requires: ['issues'], poll };

async function poll({ host, project, updatedAfter, state, me, ignored, enabled }) {
  const seen = new Set(state?.issues ?? []);
  const events = [];
  for (const issue of await host.issues(updatedAfter)) {
    const id = String(issue.iid);
    if (seen.has(id)) continue;
    seen.add(id);
    if (!enabled || !state || !after(issue.created_at, state.since) || issue.author?.username === me || ignored(issue.author)) continue;
    if (project.mineOnly && !usernamesOf(issue.assignees).includes(me)) continue;
    events.push({
      kind: 'issue', project: projectKey(project), ref: `#${id}`, title: issue.title ?? 'Untitled issue',
      url: issue.web_url ?? null, detail: `opened by ${issue.author?.username ?? 'someone'}`,
    });
  }
  return { events, state: { issues: [...seen].slice(-keptIssues) } };
}
