import * as reviewCI from './review-ci.mjs';
import * as cancellations from './review-cancellations.mjs';
import * as holds from './review-holds.mjs';
import * as commits from './review-commits.mjs';
import * as readiness from './review-readiness.mjs';

const registry = [reviewCI, cancellations, holds, commits, readiness];

export function reviewSettings(config, defaults) {
  const settings = { ignoreReviewers: config.ignoreReviewers ?? structuredClone(defaults.ignoreReviewers) };
  for (const { setting } of registry) settings[setting] = (config[setting] ?? defaults[setting]) === true;
  return settings;
}

export function reviewCandidate(author, me, draft, ignored) {
  return author !== me && !draft && !ignored;
}

export function reviewFeatures(host, settings) {
  return Object.fromEntries(registry
    .filter(feature => settings[feature.setting] && feature.requires.every(key => host.capabilities.has(key)))
    .map(feature => [feature.id, feature.poll]));
}
