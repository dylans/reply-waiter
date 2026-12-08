import { ageOf } from './time.mjs';

export const unreadAfterMs = 30 * 60 * 1000;

export const isOverdue = (at, now, afterMs = unreadAfterMs) => Boolean(at) && ageOf(at, now) >= afterMs;

export const overdueItems = (items, now, { afterMs = unreadAfterMs, at = item => item.at, done = () => false } = {}) =>
  items.filter(item => !done(item) && isOverdue(at(item), now, afterMs));
