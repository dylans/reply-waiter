import * as reviewCI from './review-ci.mjs';

const registry = [reviewCI];

export function reviewFeatures(host, settings) {
  return Object.fromEntries(registry
    .filter(feature => settings[feature.setting] && feature.requires.every(key => host.capabilities.has(key)))
    .map(feature => [feature.id, feature.poll]));
}
