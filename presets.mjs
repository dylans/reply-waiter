import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const eventKinds = {
  feedback: 'Feedback on my PRs',
  attention: 'Red check, conflict, dismissed approval or merge-queue drop',
  review: 'Review requested from me',
  reply: 'Reply to a comment I left',
  comment: 'New comment on what I own',
  closed: 'My PR merged or closed',
  green: 'Checks on my PR turned green after a failure or a pending run',
  thread: 'A review thread on my PR resolved or unresolved',
  edited: 'The title or description of my PR changed without a new commit',
  figma: 'Figma comment on my file',
  meeting: 'Meeting note naming my customer',
  deploy: 'Failed deploy or ops ticket',
};

export const modes = ['wake', 'batch', 'off'];

export const presets = {
  engineer: { feedback: 'wake', attention: 'wake', review: 'wake', reply: 'wake', comment: 'batch', closed: 'off', green: 'wake', thread: 'batch', edited: 'batch', figma: 'off', meeting: 'off', deploy: 'batch' },
  product: { feedback: 'off', attention: 'off', review: 'off', reply: 'wake', comment: 'wake', closed: 'wake', green: 'off', thread: 'off', edited: 'off', figma: 'batch', meeting: 'wake', deploy: 'off' },
  designer: { feedback: 'off', attention: 'off', review: 'batch', reply: 'wake', comment: 'batch', closed: 'batch', green: 'off', thread: 'batch', edited: 'off', figma: 'wake', meeting: 'off', deploy: 'off' },
  infra: { feedback: 'wake', attention: 'wake', review: 'wake', reply: 'wake', comment: 'batch', closed: 'off', green: 'wake', thread: 'batch', edited: 'batch', figma: 'off', meeting: 'off', deploy: 'wake' },
};

const urgentKinds = new Set(['feedback', 'attention', 'reply', 'green']);

const parsed = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export const profilePath = () =>
  process.env.REPLY_WAITER_PROFILE ?? path.join(os.homedir(), '.config', 'reply-waiter', 'profile.json');

export function readProfile(file = profilePath()) {
  return fs.existsSync(file) ? parsed(fs.readFileSync(file, 'utf8')) : null;
}

export function writeProfile(profile, file = profilePath()) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(profile, null, 2)}\n`);
}

export function modeFor(profile, kind) {
  if (!profile) {
    return undefined;
  }
  return profile.overrides?.[kind] ?? presets[profile.preset]?.[kind];
}

export const presetTable = () => {
  const names = Object.keys(presets);
  const rows = Object.entries(eventKinds).map(
    ([kind, label]) => `${label} (${kind}): ${names.map(name => `${name} ${presets[name][kind]}`).join(', ')}`,
  );
  return rows.join('\n');
};

const listOf = answer =>
  String(answer ?? '')
    .split(/[,\s]+/)
    .map(item => item.trim())
    .filter(Boolean);

export const setupQuestions = {
  preset: `Which preset fits you best: ${Object.keys(presets).join(', ')}?`,
  repos: 'Where do you work? GitHub repositories as owner/name, separated by commas.',
  review: 'Whose work do you review? everyone, nobody, or GitHub logins separated by commas.',
  follow: `What else should wake you? Any of ${Object.keys(eventKinds).join(', ')}, or none.`,
  pace: 'Should anything that is not urgent wake you now, or wait for the end of your turn? now or batch.',
};

export async function runSetup(ask, file = profilePath()) {
  const chosen = (await ask(setupQuestions.preset)).trim().toLowerCase();
  if (!presets[chosen]) {
    throw new Error(`Unknown preset "${chosen}". Choose one of ${Object.keys(presets).join(', ')}.`);
  }
  const repos = listOf(await ask(setupQuestions.repos)).filter(repo => /^[^/\s]+\/[^/\s]+$/.test(repo));
  const reviewAnswer = (await ask(setupQuestions.review)).trim();
  const follow = listOf(await ask(setupQuestions.follow)).filter(kind => kind in eventKinds);
  const pace = (await ask(setupQuestions.pace)).trim().toLowerCase();
  const overrides = {};
  const reviewers = reviewAnswer.toLowerCase() === 'everyone' || reviewAnswer === '' ? null : listOf(reviewAnswer);
  if (reviewers && reviewers.length === 1 && reviewers[0].toLowerCase() === 'nobody') {
    overrides.review = 'off';
  }
  for (const kind of follow) {
    overrides[kind] = 'wake';
  }
  for (const [kind, preset] of Object.entries(presets[chosen])) {
    if (urgentKinds.has(kind) || kind in overrides) {
      continue;
    }
    if (pace === 'batch' && preset === 'wake') {
      overrides[kind] = 'batch';
    } else if (pace === 'now' && preset === 'batch') {
      overrides[kind] = 'wake';
    }
  }
  const profile = {
    preset: chosen,
    overrides,
    ...(repos.length > 0 ? { repos } : {}),
    ...(reviewers && overrides.review !== 'off' ? { reviewAuthors: reviewers } : {}),
  };
  writeProfile(profile, file);
  return profile;
}

export function muteKind(kind, file = profilePath()) {
  if (!(kind in eventKinds)) {
    throw new Error(`Unknown event kind "${kind}". Use one of ${Object.keys(eventKinds).join(', ')}.`);
  }
  const profile = readProfile(file) ?? { preset: null, overrides: {} };
  writeProfile({ ...profile, overrides: { ...(profile.overrides ?? {}), [kind]: 'off' } }, file);
  return `muted ${kind}`;
}

const digestFile = dir => path.join(dir, 'digest.jsonl');

export function recordOff(dir, entries, at) {
  if (entries.length === 0) {
    return;
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(digestFile(dir), entries.map(entry => `${JSON.stringify({ at, ...entry })}\n`).join(''));
}

export function digestLines(dir, { now = new Date().toISOString(), days = 7 } = {}) {
  const file = digestFile(dir);
  if (!fs.existsSync(file)) {
    return [];
  }
  const since = Date.parse(now) - days * 24 * 60 * 60 * 1000;
  const byDay = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const entry = parsed(line);
    if (!entry || Date.parse(entry.at) < since) {
      continue;
    }
    const day = entry.at.slice(0, 10);
    byDay.set(day, [...(byDay.get(day) ?? []), `${entry.kind} ${entry.key}${entry.summary ? ` (${entry.summary})` : ''}`]);
  }
  return [...byDay]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([day, items]) => `${day} off: ${items.join('; ')}`);
}
