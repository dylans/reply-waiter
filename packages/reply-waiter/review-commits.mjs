export const id = 'commits';
export const setting = 'showCommitSubjects';
export const requires = ['compare'];

export const headline = (body, limit = 120) => {
  const plain = String(body ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[<>]/g, ' ');
  const line = plain.split('\n').map(text => text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim()).find(Boolean) ?? '';
  return line.length > limit ? `${line.slice(0, limit - 3)}...` : line;
};

function commitSummary({ own, commits, previous, head, base, fileCount, rewritten, incomplete }) {
  if (rewritten) return { mergeOnly: false, reason: 'head rewritten since your review' };
  const byId = new Map(commits.map(commit => [commit.id, commit]));
  const included = new Set();
  const pending = [];
  let merged = false;
  const visit = commit => {
    byId.delete(commit.id);
    if (commit.parents.length < 2) included.add(commit.id);
    for (const parent of commit.parents.slice(1)) {
      if (parent === previous) continue;
      if (own.has(parent)) pending.push(parent);
      else merged = true;
    }
    return commit.parents[0];
  };
  let id = head;
  while (id && id !== previous && byId.has(id)) id = visit(byId.get(id));
  if (id !== previous) return { mergeOnly: false, reason: incomplete ? 'new commits since your review (incomplete comparison)' : 'head rewritten since your review' };
  while (pending.length) {
    const parent = pending.pop();
    if (parent !== previous && own.has(parent) && byId.has(parent)) pending.push(visit(byId.get(parent)));
  }
  const subjects = commits.filter(commit => included.has(commit.id)).map(commit => headline(commit.subject, 100));
  const lines = [`${subjects.length} new commit${subjects.length === 1 ? '' : 's'} since your review`, ...subjects.slice(0, 8)];
  if (subjects.length > 8) lines.push(`+${subjects.length - 8} more`);
  if (merged) lines.push(`merged ${base}`);
  lines.push(`files changed: ${fileCount}`);
  return { mergeOnly: merged && !subjects.length, reason: lines.join('\n  ') };
}

async function pollMergeRequest({ evidence, current, previous = {}, page }) {
  try {
    if (page) {
      const comment = await evidence.latestComment(page, previous);
      return { state: { head: evidence.sha, comment, searchedNotes: true } };
    }
    if (!current.comment || !current.head || current.head === previous.head) return {};
    const range = await evidence.commitRange(current.comment);
    return { notice: range && commitSummary(range).reason };
  } catch (error) {
    const state = { head: previous.head };
    if (page) state.comment = current.comment ?? previous.comment;
    return { state, error };
  }
}

export function poll(context) {
  return context.evidence.target?.service === 'gitlab' ? pollMergeRequest(context) : commitSummary(context.evidence);
}
