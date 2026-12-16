import { gitlabRequest } from './gitlab-adapter.mjs';
import { matchesFiles, matchesReview, matchesSize } from './review-policy.mjs';

function pipelineState(detail) {
  const pipeline = detail.head_pipeline;
  if (pipeline === null) return 'none';
  if (!pipeline?.status || pipeline.sha !== detail.sha) throw new Error('Head pipeline unavailable');
  if (pipeline.status === 'success') return 'success';
  if (['failed', 'canceled'].includes(pipeline.status)) return 'failure';
  if (pipeline.status === 'skipped') return 'none';
  return 'pending';
}

async function readDiff(ref, count) {
  if (!/^[1-9]\d*$/.test(count) || Number(count) > 1000) throw new Error('Changed-file count unavailable');
  const files = [];
  let lines = 0;
  let complete = true;
  for (let page = 1; page <= Math.ceil(Number(count) / 100); page++) {
    const rows = await ref.files(page);
    if (rows.length !== Math.min(100, Number(count) - (page - 1) * 100)) throw new Error('Incomplete changed-file list');
    for (const row of rows) {
      if (!row.old_path || !row.new_path) throw new Error('Missing file path');
      files.push(row.new_path);
      if (row.old_path !== row.new_path) files.push(row.old_path);
      if (row.collapsed || row.too_large || !row.diff) complete = false;
      else lines += row.diff.match(/^[+-]/gm)?.length ?? 0;
    }
  }
  return { files, lines: complete ? lines : undefined };
}

export async function gitlabReview({ rules, project, request, direct, draft, get, url, ref = gitlabRequest(get, url) }) {
  const facts = { repo: project, author: request.author?.username, labels: request.labels, request: direct ? 'direct' : 'none' };
  let detail;
  let diff;
  for (const { when, action, name } of rules) {
    if (!matchesReview(when, facts) || (when.draft !== undefined && when.draft !== draft)) continue;
    const checkSize = when.minLines !== undefined || when.maxLines !== undefined;
    if (when.ci || when.paths || when.onlyPaths || checkSize) {
      detail ??= await ref.request({ fresh: true });
      if (!detail?.sha || detail.sha !== request.sha) throw new Error('Merge request head changed');
      if (when.ci && when.ci !== pipelineState(detail)) continue;
      if (when.paths || when.onlyPaths || checkSize) {
        diff ??= await readDiff(ref, detail.changes_count);
        if (!matchesFiles(when, diff.files)) continue;
        if (checkSize && !matchesSize(when, diff.lines)) continue;
      }
    }
    if (!request.sha) throw new Error('Merge request head unavailable');
    return { action, rule: name, sha: request.sha };
  }
}

export function mergeNeeds(get, url, sha) {
  return requestNeeds(gitlabRequest(get, url), sha);
}

export async function requestNeeds(ref, sha) {
  const detail = await ref.request({ fresh: true });
  if (detail.sha !== sha || detail.draft || detail.state !== 'opened') return ['current open head'];
  const needs = [];
  if (detail.detailed_merge_status !== 'mergeable') needs.push('mergeable status');
  if (detail.head_pipeline?.status !== 'success' || detail.head_pipeline.sha !== sha) needs.push('green checks');
  const approvals = await ref.approvals();
  if (approvals.approved !== true) {
    const rules = (await ref.approvalRules()) ?? [];
    const missing = rules.filter((rule) => !rule.approved && rule.approvals_required > 0).map((rule) => rule.name + ' approval');
    const left = approvals.approvals_left;
    needs.push(...(missing.length ? missing : [left ? `${left} approval${left === 1 ? '' : 's'}` : 'approval']));
  }
  if (detail.blocking_discussions_resolved === true) return needs;
  if (detail.blocking_discussions_resolved === false) return [...needs, 'resolved discussions'];
  for (let page = 1; ; page++) {
    const threads = await ref.threads(page);
    if (threads.some((thread) => thread.notes.some((note) => note.resolvable && !note.resolved && note.blocking !== false))) {
      needs.push('resolved discussions');
      break;
    }
    if (threads.length < 100) break;
  }
  return needs;
}
