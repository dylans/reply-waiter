import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { eventKinds, providers } from './presets.mjs';
import { stateDir } from './watcher-runtime.mjs';
import { ageOf, claimLock, mailbox, millis, readJsonFile, releaseLock, stateFiles, unreadAfterMs, withFileLock, writeJsonFile } from './wake-engine/index.mjs';

const unitMs = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };
const longestDays = 7;
const longestMs = longestDays * unitMs.d;
const graceMs = 10 * unitMs.m;
const releaseBytes = 64 * 1024;

export const snoozeUsage = 'usage: reply-waiter snooze <30m|2h|1d> [--except <kind,...>] | snooze --until <HH:MM> [--except <kind,...>] | snooze status | snooze off';

const snoozeFile = dir => path.join(dir, 'snooze.json');

const readSaved = dir => {
  try {
    return readJsonFile(snoozeFile(dir));
  } catch {
    return null;
  }
};

function savedSnooze(dir, now) {
  const { since, until, except } = readSaved(dir) ?? {};
  const [from, to] = [since, until].map(at => (typeof at === 'string' ? Date.parse(at) : NaN));
  const valid = from <= to && to <= now + longestMs && Array.isArray(except);
  return valid ? { since: from, until: to, except: except.filter(kind => Object.hasOwn(eventKinds, kind)) } : null;
}

export function activeSnooze(dir = stateDir(), now = Date.now()) {
  const saved = savedSnooze(dir, now);
  return saved && now < saved.until ? saved : null;
}

export const getsThrough = (snooze, kinds) => !snooze || kinds.some(kind => snooze.except.includes(kind));

export function kindsFrom(source) {
  const provider = Object.entries(providers).find(([name, { watcher, services }]) =>
    name === source || watcher === source || services?.includes(source))?.[1];
  return [...(provider?.kinds ?? []), ...(provider?.services ? ['reply'] : [])];
}

export function afterSnooze(deadline, dir = stateDir(), now = Date.now()) {
  const saved = savedSnooze(dir, now);
  if (!saved) return deadline;
  const extended = saved.until + graceMs;
  return saved.since <= deadline && deadline < extended ? extended : deadline;
}

const heldFiles = dir => stateFiles({ dir, pattern: 'snooze-{kind}-{id}.json' });

const heldBox = dir => mailbox({ files: heldFiles(dir) });

export const holdWakes = (session, records, dir = stateDir()) => heldBox(dir).add('held', session, { items: records });

export const heldFor = (session, dir = stateDir()) => heldBox(dir).peek('held', session).items;

const overBudget = () => {
  let used = 0;
  return ({ text }) => {
    const before = used;
    used += Buffer.byteLength(text);
    return before > 0 && used > releaseBytes;
  };
};

const sender = randomUUID();
const claimed = new Set();
const sendingLock = file => `${file}.sending.lock`;

function claimFrom(file, choose) {
  if (!fs.existsSync(file) || !claimLock(sendingLock(file))) return [];
  const chosen = withFileLock(file, () => {
    const { session, items = [] } = readJsonFile(file, {});
    const picked = new Map(items.filter(item => item.sending !== sender && choose(item, session)).map(item =>
      [item, { ...item, sending: sender, ...(item.sending && { interrupted: true }) }]));
    if (picked.size > 0) writeJsonFile(file, { session, items: items.map(item => picked.get(item) ?? item) });
    return [...picked.values()];
  });
  if (chosen.length > 0) claimed.add(file);
  else if (!claimed.has(file)) releaseLock(sendingLock(file));
  return chosen;
}

function settleClaims(settle) {
  for (const file of claimed) {
    withFileLock(file, () => {
      const { session, items = [] } = readJsonFile(file, {});
      const left = items.flatMap(item => (item.sending === sender ? settle(item) : [item]));
      if (left.length > 0) writeJsonFile(file, { session, items: left });
      else fs.rmSync(file, { force: true });
    });
    releaseLock(sendingLock(file));
  }
  claimed.clear();
}

export const confirmSent = () => settleClaims(() => []);

export const returnUnsent = () => settleClaims(({ sending, ...item }) => [item]);

export function claimHeld(session, dir = stateDir()) {
  const snooze = activeSnooze(dir);
  const tooMuch = overBudget();
  return claimFrom(heldFiles(dir).fileFor('held', session), item => getsThrough(snooze, item.kinds) && !tooMuch(item));
}

export function claimAbandoned(session, accepts, dir = stateDir(), now = Date.now()) {
  if (now - (savedSnooze(dir, now)?.until ?? 0) <= unreadAfterMs) return [];
  return heldFiles(dir).filesOf('held').flatMap(file =>
    claimFrom(file, (item, owner) => owner !== session && accepts(item) && ageOf(item.queuedAt, now) > unreadAfterMs));
}

export const clockTime = at => new Date(millis(at)).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

const count = (number, noun) => `${number} ${noun}${number === 1 ? '' : 's'}`;

function heldEverywhere(dir) {
  return heldFiles(dir).filesOf('held').flatMap(file => readJsonFile(file)?.items ?? []).filter(({ fresh }) => !fresh).length;
}

export function snoozeReport(dir = stateDir(), now = Date.now()) {
  const snooze = activeSnooze(dir, now);
  if (!snooze) return null;
  const { until, except } = snooze;
  return { until: new Date(until).toISOString(), except, held: heldEverywhere(dir) };
}

export const snoozeText = ({ until, except, held }) =>
  `Snoozed until ${clockTime(until)}. ${except.length ? `Only ${except.join(', ')} gets through.` : 'Nothing gets through.'} Held so far: ${held}.`;

function untilTime(clock, now) {
  const [, hours, minutes] = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(clock ?? '') ?? [];
  if (!hours) throw new Error(`Invalid --until "${clock ?? ''}". Use a 24-hour time such as 14:30.`);
  const until = new Date(now);
  until.setHours(Number(hours), Number(minutes), 0, 0);
  if (until <= now) until.setDate(until.getDate() + 1);
  return until.getTime();
}

function untilAfter(duration, now) {
  const [, amount, unit] = /^([1-9]\d*)([mhd])$/.exec(duration) ?? [];
  if (!amount) throw new Error(`Invalid duration "${duration}". Use whole minutes, hours or days, such as 30m, 2h or 1d.`);
  const length = Number(amount) * unitMs[unit];
  if (length > longestMs) throw new Error(`A snooze lasts ${longestDays} days at most. Nothing was changed.`);
  return now + length;
}

function exceptKinds(value) {
  const kinds = [...new Set((value ?? '').split(',').map(kind => kind.trim()).filter(Boolean))];
  const unknown = kinds.filter(kind => !Object.hasOwn(eventKinds, kind));
  if (!kinds.length || unknown.length) {
    throw new Error(`Invalid --except "${unknown.join(', ') || value || ''}". Use one or more of ${Object.keys(eventKinds).join(', ')}.`);
  }
  return kinds;
}

function parseSnooze(args, now) {
  let until;
  let except;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--except' && !except) except = exceptKinds(args[++index]);
    else if (until === undefined && arg === '--until') until = untilTime(args[++index], now);
    else if (until === undefined && !arg.startsWith('--')) until = untilAfter(arg, now);
    else throw new Error(snoozeUsage);
  }
  if (until === undefined) throw new Error(snoozeUsage);
  return { until, except: except ?? [] };
}

const saveSnooze = (dir, { since, until, except }) =>
  writeJsonFile(snoozeFile(dir), { since: new Date(since).toISOString(), until: new Date(until).toISOString(), except });

function endSnooze(dir, now) {
  const snooze = activeSnooze(dir, now);
  if (!snooze) return 'No snooze is on.';
  const held = heldEverywhere(dir);
  saveSnooze(dir, { ...snooze, until: now });
  return held ? `Snooze ended. ${count(held, 'held update')} will arrive in the next few seconds.` : 'Snooze ended. Nothing was held.';
}

export function runSnooze(args, { dir = stateDir(), now = Date.now() } = {}) {
  if (args.length === 1 && args[0] === 'off') return endSnooze(dir, now);
  if (args.length === 1 && args[0] === 'status') {
    const report = snoozeReport(dir, now);
    return report ? snoozeText(report) : 'No snooze is on.';
  }
  const { until, except } = parseSnooze(args, now);
  saveSnooze(dir, { since: activeSnooze(dir, now)?.since ?? now, until, except });
  return `${snoozeText(snoozeReport(dir, now))} Everything else is held and arrives together when the snooze ends. To end it sooner, run snooze off.`;
}
