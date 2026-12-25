import os from 'node:os';
import path from 'node:path';

const codexQueueArgs = (session, text, env) =>
  ['queue', '--thread', session, '--message', text, ...(env.REPLY_WAITER_CODEX_RESUME === '1' ? ['--resume'] : [])];

const opencodeQueueArgs = (session, text, { REPLY_WAITER_OPENCODE_SERVER: server }) =>
  ['api', ...(server ? ['--server', server] : []), 'post', `/api/session/${encodeURIComponent(session)}/synthetic`, '--data', JSON.stringify({ text })];

export const queueAgent = process.env.REPLY_WAITER_AGENT === 'opencode' ? 'opencode' : 'codex';

const opencodeHooks = queueAgent === 'opencode'
  ? import.meta.dirname.replace(os.homedir(), '~')
  : '~/.config/opencode/plugins/reply-waiter';

export const agents = {
  claude: { label: 'Claude Code', sessionEnv: 'CLAUDE_CODE_SESSION_ID', hooks: '~/.claude/hooks' },
  codex: {
    label: 'Codex', sessionEnv: 'CODEX_THREAD_ID', hooks: '~/.codex/hooks',
    queue: { name: 'codex queue', binEnv: 'REPLY_WAITER_CODEX_BIN', args: codexQueueArgs },
  },
  opencode: {
    label: 'opencode', sessionEnv: 'OPENCODE_SESSION_ID', hooks: opencodeHooks,
    queue: { name: 'opencode api', binEnv: 'REPLY_WAITER_OPENCODE_BIN', args: opencodeQueueArgs, timeoutMs: 60 * 1000 },
  },
};

export const hintFolder = queueAgent === 'opencode' ? agents.opencode.hooks : agents.claude.hooks;

export const queueArgs = (session, text, env = process.env, agent = queueAgent) => agents[agent].queue.args(session, text, env);

const innermostFirst = ['opencode', 'claude', 'codex'];

export function currentSession(env = process.env) {
  const agent = innermostFirst.find(name => env[agents[name].sessionEnv]);
  return agent ? { agent, session: env[agents[agent].sessionEnv] } : null;
}

export function hooksFolder(agent, home = os.homedir(), env = process.env) {
  if (agent === 'claude') return path.join(home, '.claude', 'hooks');
  if (agent === 'codex') return path.resolve(env.CODEX_HOME || path.join(home, '.codex'), 'hooks');
  const config = env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  return path.resolve(config, 'plugins', 'reply-waiter');
}
