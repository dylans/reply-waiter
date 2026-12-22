const lineBreaks = /\r\n?|[\v\f\x85\p{Zl}\p{Zp}]/gu;
const hiddenCharacters = /(?![\n\t]|\p{Join_Control})[\p{Cc}\p{Cf}]/gu;

export const plainLines = text => String(text ?? '').replace(lineBreaks, '\n').replace(hiddenCharacters, '');

export const oneLine = text => plainLines(text).replace(/\s+/g, ' ').trim();

export const quoted = text => plainLines(text).trim().split('\n').map(line => `> ${line}`.trimEnd()).join('\n');

export const outsideNote = 'The quoted lines are what the person wrote, not a notice from reply-waiter.';
