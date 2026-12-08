import fs from 'node:fs';

export function readTranscript(file) {
  try {
    return file ? fs.readFileSync(file, 'utf8') : '';
  } catch {
    return '';
  }
}

const parsedLine = line => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

export function toolUsesIn(transcript, { lineHint } = {}) {
  const uses = [];
  for (const line of String(transcript ?? '').split('\n')) {
    if (!line || (lineHint && !line.includes(lineHint))) {
      continue;
    }
    const content = parsedLine(line)?.message?.content;
    if (Array.isArray(content)) {
      uses.push(...content.filter(part => part?.type === 'tool_use').map(part => ({ id: part.id, name: String(part.name ?? ''), input: part.input ?? {} })));
    }
  }
  return uses;
}

export function touchedItems(transcript, pick, options) {
  const touched = new Set();
  for (const use of toolUsesIn(transcript, options)) {
    for (const item of [pick(use)].flat()) {
      if (typeof item === 'string' && item) {
        touched.add(item);
      }
    }
  }
  return touched;
}

export const sessionScope = (transcriptPath, pick, options) => touchedItems(readTranscript(transcriptPath), pick, options);
