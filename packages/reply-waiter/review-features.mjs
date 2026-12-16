import * as reviewCI from './review-ci.mjs';
import * as cancellations from './review-cancellations.mjs';
import * as holds from './review-holds.mjs';
import * as commits from './review-commits.mjs';

const registry = [reviewCI, cancellations, holds, commits];

export function reviewCandidate(author, me, draft, ignored) {
  return author !== me && !draft && !ignored;
}

export function reviewFeatures(host, settings) {
  return Object.fromEntries(registry
    .filter(feature => settings[feature.setting] && feature.requires.every(key => host.capabilities.has(key)))
    .map(feature => [feature.id, feature.poll]));
}
