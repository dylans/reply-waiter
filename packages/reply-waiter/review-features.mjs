import { reviewCI } from './review-ci.mjs';
import { cancellations } from './review-cancellations.mjs';
import { holds } from './review-holds.mjs';
import { commits } from './review-commits.mjs';
import { readiness } from './review-readiness.mjs';
import { timeline } from './merge-queue.mjs';
import { threads } from './github-threads.mjs';
import { tabs } from './github-tabs.mjs';
import { issues } from './gitlab-issues.mjs';
import { assignments } from './amadan-assignments.mjs';
import { landing } from './amadan-landings.mjs';
import { dependencies } from './amadan-dependencies.mjs';
import { handoff } from './amadan-handoff.mjs';

const shared = { reviewCI, cancellations, holds, commits, readiness };
const registry = {
  github: { ...shared, timeline, threads, tabs },
  gitlab: { ...shared, issues },
  amadan: { landing, handoff, assignments, dependencies },
};

export function reviewSettings(config, defaults) {
  const settings = {
    ignoreReviewers: config.ignoreReviewers ?? structuredClone(defaults.ignoreReviewers),
    retryCommands: ['agent', 'user'].includes(config.retryCommands) ? config.retryCommands : defaults.retryCommands,
    autoRerun: { ...structuredClone(defaults.autoRerun), ...config.autoRerun },
  };
  for (const { setting } of Object.values(shared)) settings[setting] = (config[setting] ?? defaults[setting]) === true;
  return settings;
}

export function reviewCandidate(author, me, draft, ignored) {
  return author !== me && !draft && !ignored;
}

export function reviewFeatures(host, settings, provider) {
  return Object.fromEntries(Object.entries(registry[provider] ?? shared)
    .filter(([, feature]) => (feature.enabled?.(settings) ?? (!feature.setting || settings[feature.setting])) && feature.requires.every(key => host.capabilities.has(key)))
    .map(([id, feature]) => [id, feature.poll]));
}
