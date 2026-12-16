import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { digestSummary, readJsonFile, recordDigest } from './wake-engine/index.mjs';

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
  deploy: 'Deploy finished or failed (a failure wakes unless deploy is off)',
  issue: 'New, returning, spiking or assigned error in a project I work on',
  opened: 'New or ready merge request, or new issue, in a GitLab project I work on',
  peer: 'Message from another agent session on this machine',
};

export const presets = {
  engineer: { feedback: 'wake', attention: 'wake', review: 'wake', reply: 'wake', comment: 'batch', closed: 'off', green: 'wake', thread: 'batch', edited: 'batch', figma: 'off', meeting: 'off', deploy: 'batch', issue: 'wake', opened: 'wake', peer: 'wake' },
  product: { feedback: 'off', attention: 'off', review: 'off', reply: 'wake', comment: 'wake', closed: 'wake', green: 'off', thread: 'off', edited: 'off', figma: 'batch', meeting: 'wake', deploy: 'off', issue: 'off', opened: 'off', peer: 'wake' },
  designer: { feedback: 'off', attention: 'off', review: 'batch', reply: 'wake', comment: 'batch', closed: 'batch', green: 'off', thread: 'batch', edited: 'off', figma: 'wake', meeting: 'off', deploy: 'off', issue: 'off', opened: 'batch', peer: 'wake' },
  infra: { feedback: 'wake', attention: 'wake', review: 'wake', reply: 'wake', comment: 'batch', closed: 'off', green: 'wake', thread: 'batch', edited: 'batch', figma: 'off', meeting: 'off', deploy: 'wake', issue: 'wake', opened: 'wake', peer: 'wake' },
};

const watcherKinds = {
  github: ['feedback', 'attention', 'review', 'closed', 'green', 'thread', 'edited'],
  gitlab: ['feedback', 'attention', 'green', 'opened'],
  slack: [],
  amadan: ['feedback', 'attention', 'green', 'review', 'closed'],
  granola: ['meeting'],
  errors: ['issue'],
  deploys: ['deploy'],
  peers: ['peer'],
  replies: ['reply', 'figma', 'comment', 'green', 'thread'],
};

export const installGroups = {
  replies: ['replies'],
  peers: ['peers'],
  reviews: ['github', 'gitlab'],
  requests: ['slack', 'amadan'],
  ops: ['errors', 'deploys'],
  meetings: ['granola'],
  all: Object.keys(watcherKinds),
};

export function profileWatchers(name) {
  if (!Object.hasOwn(presets, name)) {
    throw new Error(`Invalid --profile "${name ?? ''}". Choose from ${Object.keys(presets).join(', ')}.`);
  }
  return installGroups.all.filter(watcher =>
    watcherKinds[watcher].some(kind => ['wake', 'batch'].includes(presets[name][kind])),
  );
}

const urgentKinds = new Set(['feedback', 'attention', 'reply', 'green', 'issue', 'peer']);

export const profilePath = (home = os.homedir()) =>
  process.env.REPLY_WAITER_PROFILE ?? path.join(home, '.config', 'reply-waiter', 'profile.json');

export function readProfile(file = profilePath()) {
  return readJsonFile(file);
}

function writeProfile(profile, file = profilePath()) {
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

const setupQuestions = {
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

export function runMute() {
  try {
    process.stdout.write(`${muteKind(process.argv[3] ?? '')}\n`);
    process.exit(0);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

const digestFile = dir => path.join(dir, 'digest.jsonl');

export const recordOff = (dir, entries, at) => recordDigest(digestFile(dir), entries, at);

export const digestLines = (dir, options) => digestSummary(digestFile(dir), options);
