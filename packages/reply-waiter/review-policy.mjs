import { posix } from 'node:path';

const choices =
  (...values) =>
  (value) =>
    values.includes(value);
const list = (value) => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string' && item.trim());
const boolean = (value) => typeof value === 'boolean';
const size = (value) => Number.isSafeInteger(value) && value >= 0;
const criteria = {
  repos: list,
  authors: list,
  bot: boolean,
  labels: list,
  teams: list,
  requested: choices('direct', 'team', 'none'),
  paths: list,
  onlyPaths: list,
  minLines: size,
  maxLines: size,
  ci: choices('success', 'pending', 'failure', 'none'),
  reviewed: boolean,
  mergeOnly: boolean,
};

const gitlabCriteria = {
  repos: list,
  authors: list,
  labels: list,
  requested: choices('direct', 'none'),
  draft: boolean,
  paths: list,
  onlyPaths: list,
  minLines: size,
  maxLines: size,
  ci: criteria.ci,
};

export function reviewRules(rules = [], provider = 'github') {
  const supported = provider === 'gitlab' ? gitlabCriteria : criteria;
  if (!Array.isArray(rules)) throw new Error('reviewRules must be an array');
  const names = new Set();
  for (const [index, rule] of rules.entries()) {
    const problem = (detail) => new Error(`reviewRules[${index}]: ${detail}`);
    if (!rule || typeof rule.name !== 'string' || !rule.name.trim()) throw problem('expected a name');
    if (names.has(rule.name)) throw problem('duplicate name');
    names.add(rule.name);
    if (!choices('ignore', 'notify', 'queue', 'review')(rule.action)) throw problem('unknown action');
    if (!rule.when || typeof rule.when !== 'object' || Array.isArray(rule.when)) throw problem('expected a when object');
    if (rule.when.minLines > rule.when.maxLines) throw problem('minLines exceeds maxLines');
    for (const key of Object.keys(rule)) {
      if (!['name', 'action', 'when'].includes(key)) throw problem(`unknown field ${key}`);
    }
    for (const [key, value] of Object.entries(rule.when)) {
      if (!Object.hasOwn(supported, key) || !supported[key](value)) throw problem(`invalid criterion ${key}`);
    }
  }
  return rules;
}

const statusQuery = `query($owner:String!, $name:String!, $sha:String!) {
  repository(owner:$owner, name:$name) {
    object(expression:$sha) { ... on Commit { statusCheckRollup { state } } }
  }
}`;

function ciState(gh, repo, sha) {
  const [owner, name] = repo.split('/');
  const response = gh.graphql(statusQuery, { owner, name, sha });
  const commit = response?.data?.repository?.object;
  if (response?.errors?.length || !commit) throw new Error('CI status unavailable');
  const state = commit.statusCheckRollup?.state;
  if (!state) return 'none';
  if (state === 'SUCCESS') return 'success';
  return ['FAILURE', 'ERROR'].includes(state) ? 'failure' : 'pending';
}

const includes = (values, text) => values.some((value) => value.toLowerCase() === text.toLowerCase());
const pathMatches = (patterns, file) => patterns.some((pattern) => posix.matchesGlob(file, pattern));

export function matchesReview(when, { repo, author, labels, request }) {
  if (when.repos && !includes(when.repos, repo)) return false;
  if (when.authors && !includes(when.authors, author)) return false;
  if (when.labels && !labels?.some((label) => includes(when.labels, label))) return false;
  return !when.requested || when.requested === request;
}

export function matchesFiles(when, files) {
  if (when.paths && !files.some((file) => pathMatches(when.paths, file))) return false;
  return !when.onlyPaths || (files.length > 0 && files.every((file) => pathMatches(when.onlyPaths, file)));
}

export function matchesSize(when, lines) {
  if (!size(lines)) throw new Error('Change size unavailable');
  return lines >= (when.minLines ?? 0) && lines <= (when.maxLines ?? Infinity);
}

function reviewDecision({ rules, repo, pull, me, gh, previous, changes, diff }) {
  const direct = pull.requested_reviewers?.some((user) => user.login?.toLowerCase() === me.toLowerCase()) ?? false;
  const teams = pull.requested_teams ?? [];
  const request = direct ? 'direct' : teams.length ? 'team' : 'none';
  const endpoint = `repos/${repo}/pulls/${pull.number}`;
  let { files } = diff;
  let ci;
  const stats = () => {
    if (diff.stats) return diff.stats;
    const detail = pull.changed_files === undefined ? gh(endpoint)[0] : pull;
    if (detail?.head?.sha !== pull.head.sha) throw new Error('PR head changed while reading the diff');
    const { additions, deletions, changed_files } = detail;
    if (size(additions) && size(deletions) && size(changed_files)) diff.stats = { additions, deletions, changed_files };
    return { additions, deletions, changed_files };
  };
  const matches = (when) => {
    if (!matchesReview(when, { repo, author: pull.user?.login, labels: pull.labels?.map((label) => label.name), request })) return false;
    if (when.bot !== undefined && when.bot !== (pull.user.type === 'Bot' || /\[bot\]$/i.test(pull.user.login))) return false;
    if (when.teams && !teams.some((team) => includes(when.teams, team.slug))) return false;
    if (when.reviewed !== undefined && when.reviewed !== Boolean(previous)) return false;
    if (when.mergeOnly !== undefined && when.mergeOnly !== Boolean(previous && changes().mergeOnly)) return false;
    if (when.minLines !== undefined || when.maxLines !== undefined) {
      const { additions, deletions } = stats();
      if (!matchesSize(when, additions + deletions)) return false;
    }
    if (when.paths || when.onlyPaths) {
      if (!files) {
        const rows = gh(`${endpoint}/files?per_page=100`);
        const expected = stats().changed_files;
        if (rows.length !== expected) throw new Error('Incomplete changed-file list');
        files = rows.flatMap((row) => (row.previous_filename ? [row.filename, row.previous_filename] : [row.filename]));
        diff.files = files;
      }
      if (!matchesFiles(when, files)) return false;
    }
    if (when.ci && (ci ??= ciState(gh, repo, pull.head.sha)) !== when.ci) return false;
    return true;
  };
  for (const rule of rules) {
    if (matches(rule.when)) return { action: rule.action, rule: rule.name, direct };
  }
  return { action: 'review', rule: null, direct };
}

export function describeChanges(rangeCommits, ownCommits, base) {
  const own = new Set(ownCommits.map((commit) => commit.sha));
  const mine = rangeCommits.filter((commit) => own.has(commit.sha));
  const changes = mine.filter((commit) => (commit.parents?.length ?? 1) < 2);
  if (changes.length === 0) {
    return { mergeOnly: mine.length > 0, reason: `new commits since your review: only a merge from ${base}` };
  }
  const count = `${changes.length} new ${changes.length === 1 ? 'commit' : 'commits'}`;
  const merged = mine.length > changes.length ? ` and a merge from ${base}` : '';
  return { mergeOnly: false, reason: `${count}${merged} since your review` };
}

export function reviewFor({ config, gh, repo, pull, me, previous, diff = {} }) {
  let comparison;
  const changes = () => {
    const base = pull.base?.ref ?? 'main';
    if (config.showCommitSubjects) return (comparison ??= githubSummary(gh, repo, previous, pull.head.sha, base));
    comparison ??= describeChanges(
      gh(`repos/${repo}/compare/${previous}...${pull.head.sha}`).flatMap((page) => page.commits ?? []),
      gh(`repos/${repo}/compare/${base}...${pull.head.sha}`).flatMap((page) => page.commits ?? []),
      base,
    );
    return comparison;
  };
  const inputs = { repo, pull, me, gh, previous, changes, diff };
  try {
    return { decision: reviewDecision({ ...inputs, rules: config.reviewRules ?? [] }), changes };
  } catch (error) {
    return { decision: reviewDecision({ ...inputs, rules: [] }), error, changes: () => ({ reason: 'new commits since your review' }) };
  }
}

export function humanReviewer(user, me, ignored = []) {
  const name = user?.login ?? user?.username;
  return name && name !== me && !user.bot && !user.app_id && !['Bot', 'App'].includes(user.type) && !ignored.includes(name) && !/(?:\[bot\]$|^(?:project|group)_\d+_bot)/i.test(name);
}

export const heldReview = (key, reviewer) => ({ kind: 'review', key, summary: `held: waiting on ${reviewer} change request` });

export const headline = (body, limit = 120) => {
  const plain = String(body ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[<>]/g, ' ');
  const line =
    plain
      .split('\n')
      .map((text) =>
        text
          .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
      )
      .find(Boolean) ?? '';
  return line.length > limit ? `${line.slice(0, limit - 3)}...` : line;
};

export function commitSummary({ own, commits, previous, head, base, fileCount, rewritten, incomplete }) {
  if (rewritten) return { mergeOnly: false, reason: 'head rewritten since your review' };
  const byId = new Map(commits.map((commit) => [commit.id, commit]));
  const included = new Set();
  let merged = false;
  const pending = [];
  const addParents = (commit) => {
    if (commit.parents.length < 2) included.add(commit.id);
    for (const parent of commit.parents.slice(1)) {
      if (parent === previous) continue;
      if (own.has(parent)) pending.push(parent);
      else merged = true;
    }
  };
  let id = head;
  while (id && id !== previous) {
    const commit = byId.get(id);
    if (!commit) break;
    byId.delete(id);
    addParents(commit);
    id = commit.parents[0];
  }
  while (pending.length) {
    const parent = pending.pop();
    if (parent === previous || !own.has(parent)) continue;
    const side = byId.get(parent);
    if (!side) continue;
    byId.delete(parent);
    addParents(side);
    if (side.parents.length) pending.push(side.parents[0]);
  }
  if (id !== previous)
    return {
      mergeOnly: false,
      reason: incomplete ? 'new commits since your review (incomplete comparison)' : 'head rewritten since your review',
    };
  const subjects = commits
    .filter((commit) => included.has(commit.id) && commit.parents.length < 2)
    .map((commit) => headline(commit.subject, 100));
  const lines = [`${subjects.length} new commit${subjects.length === 1 ? '' : 's'} since your review`, ...subjects.slice(0, 8)];
  if (subjects.length > 8) lines.push(`+${subjects.length - 8} more`);
  if (merged) lines.push(`merged ${base}`);
  lines.push(`files changed: ${fileCount}`);
  return { mergeOnly: merged && !subjects.length, reason: lines.join('\n  ') };
}

function githubSummary(gh, repo, previous, head, base) {
  let page;
  try {
    const url = `repos/${repo}/compare/${previous}...${head}`;
    page = gh.page ? gh.page(url) : gh(url)[0];
  } catch (error) {
    if (error.status === 1 && /404/.test(String(error.stderr))) return { mergeOnly: false, reason: 'head rewritten since your review' };
    throw error;
  }
  if (!page) throw new Error('Missing comparison');
  const own = page.commits.some((item) => item.parents.length > 1)
    ? new Set(
        gh(`repos/${repo}/compare/${encodeURIComponent(base)}...${head}?per_page=100`).flatMap((page) =>
          page.commits.map((item) => item.sha),
        ),
      )
    : new Set(page.commits.map((item) => item.sha));
  return commitSummary({
    own,
    previous,
    head,
    base,
    rewritten:
      (page.merge_base_commit?.sha !== previous && Boolean(page.merge_base_commit)) || ['behind', 'diverged'].includes(page.status),
    incomplete: page.total_commits > page.commits.length,
    fileCount: page.files.length === 300 ? '300+' : page.files.length,
    commits: page.commits.map((item) => ({
      id: item.sha,
      parents: item.parents.map((parent) => parent.sha),
      subject: item.commit.message,
    })),
  });
}

export function readiness(previous, sha, needs, key) {
  const announced = previous?.announced ?? [];
  const summary = needs.length ? `needs: ${needs.join(', ')}` : null;
  const ready = !summary && !announced.includes(sha);
  const digest = summary && (previous?.sha !== sha || previous?.summary !== summary) ? {kind:'readiness', key, summary} : null;
  return { ready, digest, state:{sha, summary, announced:ready ? [...announced,sha] : announced} };
}
