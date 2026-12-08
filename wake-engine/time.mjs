export const millis = value => (typeof value === 'number' ? value : Date.parse(value));

export const ageOf = (at, now) => millis(now) - millis(at ?? 0);
