import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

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

const realPath = file => {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
};

export function isMainModule(moduleUrl, scriptPath = process.argv[1]) {
  if (!scriptPath) {
    return false;
  }
  const own = realPath(fileURLToPath(moduleUrl));
  return own !== null && own === realPath(scriptPath);
}
