import fs from 'node:fs';
import path from 'node:path';
import { millis } from './time.mjs';

const parsedLine = line => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

export function recordDigest(file, entries, at) {
  if (entries.length === 0) {
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, entries.map(entry => `${JSON.stringify({ at, ...entry })}\n`).join(''), { mode: 0o600 });
}

export function digestSummary(file, { now = new Date().toISOString(), days = 7 } = {}) {
  if (!fs.existsSync(file)) {
    return [];
  }
  const since = millis(now) - days * 24 * 60 * 60 * 1000;
  const byDay = new Map();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const entry = parsedLine(line);
    if (!entry || Date.parse(entry.at) < since) {
      continue;
    }
    const readiness = entry.kind === 'readiness';
    const heading = entry.at.slice(0, 10) + (readiness ? ' readiness' : ' off');
    const label = readiness ? entry.key : `${entry.kind} ${entry.key}`;
    byDay.set(heading, [...(byDay.get(heading) ?? []), entry.summary ? `${label} (${entry.summary})` : label]);
  }
  return [...byDay]
    .sort(([a], [b]) => b.localeCompare(a))
    .map(([day, items]) => `${day}: ${items.join('; ')}`);
}
