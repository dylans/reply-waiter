const removalQuery = `query($id: ID!) {
  node(id: $id) {
    ... on RemovedFromMergeQueueEvent {
      reason
      beforeCommit {
        oid
        history(first: 20) { nodes { oid parents(first: 1) { nodes { oid } } } }
        statusCheckRollup {
          contexts(first: 100) {
            nodes {
              ... on CheckRun {
                name conclusion completedAt detailsUrl url
                checkSuite { workflowRun { event url } }
              }
            }
          }
        }
      }
    }
  }
}`;

const outcomes = { FAILURE: 'failed', CANCELLED: 'was cancelled', TIMED_OUT: 'timed out', ACTION_REQUIRED: 'is waiting for maintainer approval' };

function batchMembers(commit, runs, base) {
  const parents = new Map(commit.history.nodes.map((node) => [node.oid, node.parents.nodes[0]?.oid]));
  const members = new Set();
  let sha = commit.oid;
  let baseSha;
  while (parents.has(sha)) {
    const refs = new Set(runs.filter((run) => run.head_sha === sha).map((run) => run.head_branch));
    if (refs.size !== 1) break;
    const match = /^gh-readonly-queue\/(.+)\/pr-(\d+)-([a-f0-9]+)$/.exec([...refs][0]);
    if (!match || match[1] !== base) break;
    baseSha ??= match[3];
    if (baseSha !== match[3]) break;
    if (members.has(Number(match[2]))) break;
    members.add(Number(match[2]));
    if (parents.get(sha) === baseSha) return { members, complete: true };
    sha = parents.get(sha);
  }
  return { members, complete: false };
}

export function removalDetails(gh, repo, pull, event) {
  if (!event.node_id) throw new Error('Missing merge queue event ID');
  const response = gh.graphql(removalQuery, { id: event.node_id });
  const removal = response?.data?.node;
  if (response?.errors?.length || !removal) throw new Error('Merge queue event unavailable');
  if (removal.reason && removal.reason !== 'failed_checks') return null;
  const commit = removal.beforeCommit;
  if (!commit?.oid) throw new Error('Merge group commit unavailable');
  const at = Date.parse(event.created_at);
  const start = at - 6 * 3600000;
  const checks = commit.statusCheckRollup?.contexts.nodes ?? [];
  const failed = checks.filter((check) => {
    const completed = Date.parse(check.completedAt);
    const workflow = check.checkSuite?.workflowRun;
    return (
      Object.hasOwn(outcomes, check.conclusion) &&
      completed >= start &&
      completed <= at + 60000 &&
      (!workflow || workflow.event === 'merge_group')
    );
  });
  if (!failed.length) {
    if (removal.reason === 'failed_checks') throw new Error('Merge group failure details unavailable');
    return null;
  }
  const range = [start, at + 60000].map((ms) => new Date(ms).toISOString()).join('..');
  const page = gh.page(`repos/${repo}/actions/runs?event=merge_group&created=${encodeURIComponent(range)}&per_page=100`);
  if (!Array.isArray(page?.workflow_runs)) throw new Error('Merge group runs unavailable');
  const runs = page.workflow_runs.filter((run) => run.event === 'merge_group');
  const { members, complete } = batchMembers(commit, runs, pull.base.ref);
  const others = [...members].filter((number) => number !== pull.number);
  const peers = others.map((number) => '#' + number).join(', ');
  const descriptions = failed.map((check) => {
    const run = check.checkSuite?.workflowRun?.url;
    const details = check.detailsUrl ?? check.url;
    const link = check.conclusion === 'ACTION_REQUIRED' ? details ?? run : run ?? details;
    return `${check.name} ${outcomes[check.conclusion]} in the merge group${link ? ` (${link})` : ''}`;
  });
  if (others.length) descriptions.push(`the batch also held ${peers}`);
  if (complete && members.size === 1 && members.has(pull.number)) {
    descriptions.push(`only #${pull.number} was tested against the base`);
  } else if (complete && others.length && [...members][0] === pull.number) {
    const parent = commit.history.nodes[0].parents.nodes[0].oid;
    const prior = gh.page(`repos/${repo}/commits/${parent}/check-runs?per_page=100`);
    if (!Array.isArray(prior?.check_runs)) throw new Error('Earlier merge group checks unavailable');
    const workflows = new Map(runs.map((run) => [run.html_url, run.workflow_id]));
    const matching = prior.check_runs.filter(
      (run) =>
        run.head_sha === parent &&
        run.conclusion === 'failure' &&
        Date.parse(run.completed_at) >= start &&
        Date.parse(run.completed_at) <= at &&
        failed.some((check) => {
          const workflow = workflows.get(check.checkSuite?.workflowRun?.url);
          const earlier = run.html_url?.split('/job/')[0];
          return workflow && workflow === workflows.get(earlier) && check.name === run.name && check.conclusion === 'FAILURE';
        }),
    );
    for (const run of matching) {
      descriptions.push(`${run.name} also failed on ${peers} without #${pull.number}${run.html_url ? ` (${run.html_url})` : ''}`);
    }
  }
  descriptions.push('attribution unknown');
  return descriptions.join('; ');
}

export const timeline = { requires: ['timeline'], poll };

const eventId = event => event.node_id ?? event.id ?? `${event.event}:${event.actor?.login}`;

const idsAt = (events, at) => events.filter(event => event.created_at === at).map(eventId);

async function poll({ host, pull, key, reporter, evidence: { seen, start, headlineOf } }) {
  const since = seen ?? start;
  const events = [];
  const from = typeof since === 'string' ? { at: since } : since;
  const listed = host.timeline(pull.number);
  const fresh = listed.filter(event => event.created_at > from.at || (event.created_at === from.at && from.ids && !from.ids.includes(eventId(event))));
  for (const event of fresh.sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    const at = event.created_at;
    if (event.event === 'review_dismissed') {
      const message = headlineOf(event.dismissed_review?.dismissal_message);
      const what = event.dismissed_review?.state === 'APPROVED' ? 'an approval' : 'a review';
      events.push({ at, reason: `${what} was dismissed${message ? ` (${message})` : ''}` });
    } else if (event.event === 'removed_from_merge_queue') {
      let reason = 'removed from the merge queue';
      try {
        const details = host.removal(pull, event);
        if (details) reason += `: ${details}`;
      } catch (error) {
        await reporter?.reportOnce(`merge-queue:${key}:${at}`, error, { service: 'github' });
      }
      events.push({ at, reason, removal: event });
    }
  }
  if (!events.length) {
    const legacy = typeof seen === 'string' && { state: { eventsSeen: { at: seen, ids: idsAt(listed, seen) } } };
    return { events, ...legacy };
  }
  const at = events.at(-1).at;
  return { events, state: { eventsSeen: { at, ids: idsAt(listed, at) } }, notices: events.map(entry => entry.reason) };
}
