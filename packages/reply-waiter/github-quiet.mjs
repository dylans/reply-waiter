import { createHash } from 'node:crypto';
import path from 'node:path';
import { commandOf, stringsIn } from './hook-input.mjs';
import { deployRequests, gitTools } from './deploy-commands.mjs';
import { githubDefaults } from './watcher-defaults.mjs';
import { readJsonFile, withFileLock, writeJsonFile } from './wake-engine/index.mjs';
import { retryGuidance } from './review-cancellations.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const minutes = 60000;
const day = 1440 * minutes;
const recent = (at, now) => now >= at && now - at <= 5 * minutes;
const lower = value => (typeof value === 'string' ? value.toLowerCase() : undefined);
const reportFile = dir => path.join(dir, 'github-quiet.json');

export function quietSettings(config) {
  return Object.fromEntries(Object.keys(githubDefaults.quiet).map(key => [key, config?.[key] !== false]));
}

export function toolEffects(input, { repo, branch, at, actor, git = gitTools() }) {
  const command = commandOf(input);
  const response = input.tool_response;
  const output = stringsIn(response).join('\n');
  if (
    !actor ||
    response?.is_error ||
    response?.interrupted ||
    Number(response?.exit_code ?? response?.exitCode ?? 0) ||
    /(?:^fatal:|failed to push|\[rejected\]|^GraphQL:|^gh: )/m.test(output)
  )
    return [];
  const effect = { actor: lower(actor), at: Date.parse(at) };
  if (/\bgit\b.*\bpush\b/.test(command)) {
    return deployRequests(command, { cwd: input.cwd ?? process.cwd(), git, output })
      .filter(push => push.type === 'push' && push.host === 'github.com')
      .map(push => ({ ...effect, repo: lower(push.repo), branch: push.branch, sha: push.sha, kind: 'push' }));
  }
  const target = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(output);
  const slug = /(?:^|\s)(?:-R|--repo)[=\s]+([\w.-]+\/[\w.-]+)/.exec(command)?.[1] ?? repo;
  const run = /\bgh\s+run\s+rerun\s+(\d+)/.exec(command);
  if (run && slug) return [{ ...effect, repo: lower(slug), kind: 'rerun', run: run[1] }];
  const api = /\brepos\/([\w.-]+\/[\w.-]+)\/(pulls|issues)\/(\d+)(?:\/(reviews|comments))?/.exec(command);
  const pr = /\bgh\s+pr\s+(edit|comment|review)\b(?:\s+(\d+))?/.exec(command);
  if (!pr && !(api && /\bgh\s+api\b.*(?:-X\s*(?:PATCH|POST)|--method[= ]+(?:PATCH|POST)|\s-[fF]\s)/.test(command))) return [];
  const number = Number(pr?.[2] ?? api?.[3] ?? target?.[2]);
  const selected = lower(api?.[1] ?? target?.[1] ?? slug);
  if (!selected || (!number && !branch)) return [];
  const action = { ...effect, repo: selected, ...(number ? { number } : { branch }) };
  const kind = pr?.[1] ?? (api[4] === 'reviews' ? 'review' : api[4] === 'comments' ? 'comment' : 'edit');
  if (kind !== 'edit') return [{ ...action, kind }];
  const fields = [];
  for (const [, field, quoted, single, plain] of command.matchAll(
    /(?:^|\s)(--title|-t|--body|-b|--body-file|-F|(?:-f\s+)?(?:title|body))(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/g
  )) {
    const value = quoted ?? single ?? plain;
    const digest = /file|-F/.test(field) || /[$`]/.test(value) ? undefined : hash(value);
    fields.push({ ...action, kind: /title|-t$/.test(field) ? 'title' : 'description', digest });
  }
  return fields;
}

function sameAction(actions, field, entry, part, now) {
  const { pull, repo, viewer } = entry;
  const observed = entry.observed ?? (entry.queuedAt ? Date.parse(entry.queuedAt) : now);
  return actions.some(action => {
    if (!pull || action.actor !== lower(viewer) || action.repo !== lower(repo) || !recent(action.at, observed)) return false;
    if (action.number && action.number !== pull?.number) return false;
    if (action.branch && action.branch !== pull.head?.ref) return false;
    if (field === 'feedback')
      return lower(part.user?.login) === action.actor && action.kind === (part.submitted_at ? 'review' : 'comment');
    if (field === 'toReview') return action.kind === 'push' && action.sha === pull.head?.sha && !entry.request;
    if (field === 'attention')
      return action.kind === 'rerun' && part.startsWith('requested rerun') && part.includes('/actions/runs/' + action.run + ')');
    if (entry.kind !== 'edited' || !entry.text.startsWith('the ' + action.kind + ' changed')) return false;
    const value = action.kind === 'title' ? pull.title : pull.body;
    return (
      (!action.digest || action.digest === hash(value ?? '')) &&
      (!pull.updated_at || Math.abs(Date.parse(pull.updated_at) - action.at) < minutes)
    );
  });
}

function quietBot(item, config) {
  const user = item.user ?? {};
  const name = lower(user.login);
  const configured = name && (name === lower(config.readyReviewer) || config.reviewBots?.some(bot => lower(bot) === name));
  if (!configured)
    return user.type === 'Bot' || user.type === 'App' || Boolean(item.performed_via_github_app || user.bot || /\[bot\]$/.test(name));
  if (['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(item.state) || item.path) return false;
  const body = String(item.body ?? '').replace(/<!--[\s\S]*?-->/g, '');
  return !/(?:\b[1-9]\d*\s+(?:blocking|suggestions?|questions?|findings?)\b|^\s*(?:[*#⚠️🔴❓]+\s*)*(?:blocking|suggestion|question|finding)\s*[:·\-]|\?\s*$)/imu.test(
    body
  );
}

function suppressedBy(quiet, actions, field, entry, part, now, config) {
  if (quiet.selfCaused && sameAction(actions, field, entry, part, now)) return 'selfCaused';
  if (quiet.botComments && field === 'feedback' && quietBot(part, config)) return 'botComments';
  if (quiet.mergeOnly && entry.mergeOnly && !entry.request) return 'mergeOnly';
  if (quiet.respectStance && entry.stance && !entry.request) return 'respectStance';
}

function identity(field, entry, part) {
  if (field === 'feedback')
    return part.node_id ?? [part.path ?? part.state, part.id, part.user?.login, part.submitted_at ?? part.created_at, part.body];
  if (field === 'toReview') {
    const reason = entry.request ?? (entry.reason === 'change request cleared' ? entry.reason : 'review');
    return [reason, entry.decision?.action, entry.decision?.rule];
  }
  if (field === 'attention') return entry.failure && part.startsWith('failing checks:') ? [part, entry.failure] : part;
  if (field === 'closed') return entry.merged;
  if (entry.kind === 'edited') return [entry.text, entry.text.startsWith('the title') ? entry.pull.title : entry.pull.body];
  return [entry.kind, entry.text];
}

function group(field, entry) {
  if (field === 'closed') return 'Closed';
  if (field === 'notices' || (field === 'updates' && !/^(ready to |checks finished .*red)/.test(entry.text))) return 'FYI';
  return 'Needs action';
}

function digest(entries, repeats, config, summarize, pullUrl) {
  const groups = new Map(['Needs action', 'FYI', 'Closed'].map(name => [name, new Map()]));
  const add = (name, key, label, detail) => {
    const lines = groups.get(name);
    if (!lines.has(key)) lines.set(key, { label, parts: new Set() });
    lines.get(key).parts.add(detail);
  };
  let retry = false;
  for (const { field, entry } of entries) {
    const { pull, repo, decision } = entry;
    if (!pull) {
      add('FYI', entry.key, '', entry.text);
      continue;
    }
    let detail = summarize(field, entry);
    if (field === 'feedback') detail = 'new feedback: ' + detail;
    if (field === 'toReview' && decision) {
      detail += ', head ' + pull.head.sha + ', rule ' + (decision.rule ?? 'default');
      detail += decision.action === 'notify' ? '. Human notification only. Do not review.' : '. Verify the head before reviewing.';
    }
    if (entry.reasons?.some(reason => /^(cancelled|requested rerun)/.test(reason))) retry = true;
    const url = field === 'closed' ? pullUrl(repo, pull).replace(/\/changes$/, '') : pullUrl(repo, pull);
    add(group(field, entry), repo + '#' + pull.number, '#' + pull.number + ' ' + pull.title + ' (' + url + '): ', detail);
  }
  for (const { key, url, reason } of repeats) add('FYI', key, key + ' (' + url + '): ', 'already reported: ' + reason);
  const lines = ['GitHub' + (retry ? retryGuidance(config.retryCommands) : '')];
  for (const [name, rows] of groups) {
    if (!rows.size) continue;
    lines.push(name);
    for (const { label, parts } of rows.values()) lines.push('- ' + (label + [...parts].join('; ')).replace(/\s+/g, ' ').trim());
  }
  return lines.join('\n');
}

export function githubMessage(share, { config, store, session, now = Date.now(), summarize, legacy, pullUrl }) {
  const quiet = quietSettings(config.quiet);
  const actions = quiet.selfCaused ? store.sessions()[session]?.effects ?? [] : [];
  const file = reportFile(store.dir);
  const dayKey = new Date(now).toDateString();
  return withFileLock(file, () => {
    const state = readJsonFile(file, { seen: {}, history: [] });
    const counts = { at: now, sent: 0, batched: 0, suppressed: {} };
    const skip = rule => {
      counts.suppressed[rule] = (counts.suppressed[rule] ?? 0) + 1;
    };
    const entries = [];
    const repeats = new Map();
    const filtered = {};
    for (const field of ['attention', 'feedback', 'toReview', 'updates', 'notices', 'closed']) {
      filtered[field] = [];
      for (const entry of share[field] ?? []) {
        const { repo, pull } = entry;
        const key = pull ? repo + '#' + pull.number : entry.key;
        const head = field === 'closed' ? '' : pull?.head?.sha ?? '';
        const parts = field === 'feedback' ? 'items' : field === 'attention' ? 'reasons' : null;
        const accepted = [];
        for (const part of parts ? entry[parts] : [entry]) {
          const rule = suppressedBy(quiet, actions, field, entry, part, now, config);
          if (rule) {
            skip(rule);
            continue;
          }
          const id = hash([lower(entry.viewer), key, head, field, identity(field, entry, part)]);
          const prior = state.seen[id];
          if (quiet.digest && prior?.day === dayKey) {
            skip('digest');
            continue;
          }
          if (quiet.repeatCap && prior && head) {
            skip('repeatCap');
            if (quiet.digest && prior.fyi !== dayKey) {
              const reason = field === 'feedback' ? 'feedback' : parts ? part : summarize(field, entry);
              repeats.set(id, { key, url: pullUrl(repo, pull), reason });
            }
            continue;
          }
          state.seen[id] = { day: dayKey, pull: head ? hash(key) : undefined };
          accepted.push(part);
          counts.sent++;
        }
        if (!accepted.length) continue;
        const kept = parts ? { ...entry, [parts]: accepted } : entry;
        entries.push({ field, entry: kept });
        filtered[field].push(kept);
      }
    }
    if (!counts.sent && !Object.keys(counts.suppressed).length) return null;
    if (counts.sent && quiet.digest) {
      for (const id of repeats.keys()) state.seen[id].fyi = dayKey;
      counts.batched = counts.sent - 1;
    }
    const message = !counts.sent
      ? null
      : quiet.digest
      ? digest(entries, repeats.values(), config, summarize, pullUrl)
      : legacy(filtered, config);
    const closed = new Set((share.closed ?? []).map(({ repo, pull }) => hash(repo + '#' + pull.number)));
    for (const [id, record] of Object.entries(state.seen)) {
      if (record.pull ? closed.has(record.pull) : record.day !== dayKey) delete state.seen[id];
    }
    state.history = [...state.history.filter(row => now - row.at <= 30 * day), counts];
    writeJsonFile(file, state);
    return message;
  });
}

export function quietReport(dir, args, now = Date.now()) {
  const since = args.length ? args[1] : '24h';
  const match = /^([1-9]\d*)([mhd])$/.exec(since);
  const span = match && Number(match[1]) * { m: minutes, h: 60 * minutes, d: day }[match[2]];
  if ((args.length && (args.length !== 2 || args[0] !== '--since')) || !span || span > 30 * day)
    throw new Error('usage: reply-waiter quiet-report [--since 24h] (1m to 30d)');
  const totals = { sent: 0, wakes: 0, batched: 0, suppressed: 0 };
  const rules = Object.fromEntries(Object.keys(githubDefaults.quiet).map(rule => [rule, 0]));
  for (const row of readJsonFile(reportFile(dir), { history: [] }).history) {
    if (now - row.at > span || row.at > now) continue;
    totals.sent += row.sent;
    totals.batched += row.batched;
    if (row.sent) totals.wakes++;
    for (const [rule, count] of Object.entries(row.suppressed)) {
      totals.suppressed += count;
      rules[rule] += count;
    }
  }
  return [
    'GitHub quiet report (' + since + ')',
    ...Object.entries({ ...totals, ...rules }).map(([key, value]) => key + ': ' + value),
  ].join('\n');
}

function reviewPatch(page) {
  if (!Array.isArray(page?.files) || page.files.length >= 300 || !page.merge_base_commit?.sha) return;
  const files = [];
  for (const file of page.files) {
    if (!file.filename || !file.status || !file.patch || !file.sha) return;
    files.push([file.filename, file.previous_filename, file.status, file.sha, file.patch]);
  }
  return hash(files.sort(([a], [b]) => a.localeCompare(b)));
}

export function unchangedMerge(host, pull, previous) {
  const { base, head } = pull;
  if (!base?.sha || !previous) return false;
  const after = host.compare(base.sha, head.sha);
  const current = reviewPatch(after);
  if (!current || !Array.isArray(after.commits) || after.total_commits !== after.commits.length) return false;
  const own = new Map(after.commits.map(commit => [commit.sha, commit.parents]));
  if (!own.has(previous) && after.merge_base_commit.sha !== previous) return false;
  let cursor = head.sha;
  while (cursor !== previous) {
    const parents = own.get(cursor);
    if (parents?.length !== 2 || !parents[0].sha || !parents[1].sha || own.has(parents[1].sha)) return false;
    own.delete(cursor);
    cursor = parents[0].sha;
  }
  const before = host.compare(base.sha, previous);
  return current === reviewPatch(before);
}

export function reviewStance({ pull, me, reviews, host, prior, now, due }) {
  const sha = pull.head.sha;
  const previous = prior?.sha === sha ? prior : {};
  const direct = pull.requested_reviewers?.some(user => lower(user.login) === lower(me)) ?? false;
  const review = reviews.findLast(item => lower(item.user?.login) === lower(me) && item.commit_id === sha && item.state !== 'PENDING');
  let hold = previous.hold;
  let request = previous.request;
  if (due || (direct && !previous.direct && (review || previous.seen))) {
    try {
      const comments = host.comments(pull.number);
      const latest = comments.findLast(item => {
        if (
          lower(item.user?.login) !== lower(me) ||
          !/\b(?:hold(?:ing)?(?: off)?|waiting (?:for|on)|blocked (?:on|by))\b/i.test(item.body)
        )
          return false;
        if (item.commit_id) return item.commit_id === sha;
        const stated = String(item.body).match(/\b[a-f0-9]{7,40}\b/gi);
        if (stated) return stated.some(id => sha.startsWith(id.toLowerCase()));
        return previous.seen && Date.parse(item.created_at) > Date.parse(previous.seen);
      });
      hold = latest?.created_at ?? (latest && now);
      if (direct && (review || hold || previous.direct === false)) {
        const event = host
          .timeline(pull.number)
          .findLast(item => item.event === 'review_requested' && lower(item.requested_reviewer?.login) === lower(me));
        if (event?.created_at) request = event.created_at;
        else if (previous.direct === false && (hold || review || previous.held)) request = now;
      }
    } catch {
      hold = previous.hold;
    }
  }
  const reviewed = ['COMMENTED', 'APPROVED'].includes(review?.state);
  const asked =
    direct &&
    request &&
    (reviewed || hold || previous.held) &&
    (!hold || Date.parse(request) > Date.parse(hold)) &&
    (!reviewed || Date.parse(request) > Date.parse(review.submitted_at));
  return {
    state: { sha, direct, held: Boolean(hold || reviewed), seen: previous.seen ?? now, hold, request: direct ? request : undefined },
    stance: Boolean(hold || reviewed),
    request: asked ? request : undefined,
    renewed: Boolean(asked && request !== previous.request),
  };
}
