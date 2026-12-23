import { execFileSync } from 'node:child_process';

const longestLine = 4000;

const quoted = value => `"${value.replace(/[\\"]/g, '\\$&')}"`;

export function saveKeychainItem({ service, label, secret, account = 'reply-waiter' }, run = execFileSync) {
  const fields = ['-a', account, '-s', service, '-l', label, '-w', secret];
  if (fields.some(field => /\p{Cc}/u.test(field))) throw new Error(`Cannot save ${service}: control characters are not allowed`);
  const line = `add-generic-password -U ${fields.map((field, index) => (index % 2 ? quoted(field) : field)).join(' ')}\n`;
  if (Buffer.byteLength(line) > longestLine) throw new Error(`Cannot save ${service}: the sign-in is too long for the security command`);
  try {
    run('security', ['-i'], { input: line, stdio: ['pipe', 'ignore', 'ignore'] });
  } catch {
    throw new Error(`Keychain did not save ${service}`);
  }
}
