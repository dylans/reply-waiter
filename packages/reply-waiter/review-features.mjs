import * as reviewCI from './review-ci.mjs';
import * as cancellations from './review-cancellations.mjs';

const registry = [reviewCI, cancellations];

export function reviewCandidate(author, me, draft, ignored) {
  return author !== me && !draft && !ignored;
}

export function reviewFeatures(host, settings) {
  return Object.fromEntries(registry
    .filter(feature => settings[feature.setting] && feature.requires.every(key => host.capabilities.has(key)))
    .map(feature => [feature.id, feature.poll]));
}
