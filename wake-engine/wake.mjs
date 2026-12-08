import fs from 'node:fs';

export const asyncRewakeExitCode = 2;

export function readHookInput(read = () => fs.readFileSync(0, 'utf8')) {
  try {
    const input = JSON.parse(read() || '{}');
    return input && typeof input === 'object' ? input : {};
  } catch {
    return {};
  }
}

export function wakeSession(message, { stderr = process.stderr, exit = code => process.exit(code) } = {}) {
  stderr.write(`${message}\n`);
  exit(asyncRewakeExitCode);
}

export const promptContext = text =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: text } });

export function addPromptContext(text, stdout = process.stdout) {
  stdout.write(promptContext(text));
}
