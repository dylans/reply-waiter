import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hooksDir = path.dirname(fileURLToPath(import.meta.url));
const hookLimitMs = 30 * 1000;
const turnEnds = ['session.execution.succeeded', 'session.execution.failed', 'session.execution.interrupted'];

const isPrivateServer = ({ argv, env }) =>
  argv.includes('serve') && !argv.includes('--service') && !env.REPLY_WAITER_OPENCODE_SERVER;

export function toolInput(event, cwd) {
  const namespace = event.info?.options?.namespace;
  if (event.status === 'error' || (event.tool !== 'shell' && !namespace)) return null;
  const { output } = event.result ?? {};
  const seconds = namespace ? undefined : output?.wallTimeSeconds;
  const workdir = namespace ? undefined : event.input?.workdir;
  return {
    session_id: event.sessionID, cwd, hook_event_name: 'PostToolUse',
    tool_name: namespace ? `mcp__${namespace}__${event.info.name}` : event.tool,
    tool_input: workdir ? { ...event.input, workdir: path.resolve(cwd, workdir) } : event.input,
    tool_response: output ?? event.result?.content,
    ...(Number.isFinite(seconds) && { duration_ms: Math.round(seconds * 1000) }),
  };
}

function providerArgs() {
  try {
    const { only } = JSON.parse(fs.readFileSync(path.join(hooksDir, 'providers.json'), 'utf8'));
    return only === undefined ? [] : ['--only', only.join(',')];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw new Error(`providers.json can't be used, so nothing runs: ${error.message}`);
  }
}

const runHook = ([file, ...args], input) => new Promise((resolve, reject) => {
  const child = spawn('node', [path.join(hooksDir, file), ...args], {
    cwd: input.cwd, env: { ...process.env, REPLY_WAITER_AGENT: 'opencode' }, stdio: ['pipe', 'ignore', 'ignore'],
    signal: AbortSignal.timeout(hookLimitMs), killSignal: 'SIGKILL',
  });
  child.once('error', reject);
  child.once('exit', resolve);
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(input));
});

const withinLimit = work => new Promise(resolve => {
  const timer = setTimeout(resolve, hookLimitMs);
  work.finally(() => {
    clearTimeout(timer);
    resolve();
  });
});

function onceEach(log) {
  const told = new Set();
  return error => {
    if (told.has(error.message)) return;
    told.add(error.message);
    log(`reply-waiter: ${error.message}`);
  };
}

function sessionReader(ctx) {
  const roots = new Map();
  const read = sessionID => ctx.session.get({ sessionID }).catch(() => null);
  const findRoot = async sessionID => {
    const line = [sessionID];
    for (;;) {
      const parent = (await read(line.at(-1)))?.parentID;
      if (!parent || line.includes(parent)) return line.at(-1);
      line.push(parent);
    }
  };
  const rootOf = sessionID => {
    if (!roots.has(sessionID)) roots.set(sessionID, findRoot(sessionID));
    return roots.get(sessionID);
  };
  return { read, rootOf };
}

export default {
  id: 'reply-waiter',
  async setup(ctx) {
    const report = onceEach(console.error);
    if (isPrivateServer(process)) {
      report(new Error('off, because a reply can only reach the shared opencode server. Set REPLY_WAITER_OPENCODE_SERVER to this server\'s address to turn it on.'));
      return undefined;
    }
    const cwd = ctx.location.directory;
    const { read, rootOf } = sessionReader(ctx);
    const reportTool = async event => {
      const input = toolInput(event, cwd);
      if (!input) return;
      await runHook(['codex-reply-waiter.mjs', 'post', ...providerArgs()], { ...input, session_id: await rootOf(event.sessionID) });
    };
    const reportHuman = async event => {
      await runHook(['peer-messages.mjs', 'human'], { session_id: event.sessionID, cwd, hook_event_name: 'UserPromptSubmit', prompt: event.prompt.text });
    };
    const reportTurnEnd = async event => {
      const session = event.data.sessionID;
      const info = await read(session);
      const folder = event.location?.directory ?? info?.location?.directory ?? cwd;
      if (folder !== cwd || info?.parentID) return;
      await runHook(['codex-reply-waiter.mjs', 'stop', ...providerArgs()], { session_id: session, cwd, hook_event_name: 'Stop' });
    };

    await ctx.tool.hook('execute.after', async event => {
      const done = reportTool(event).catch(report);
      if (event.tool === 'shell') await withinLimit(done);
    });
    await ctx.session.hook('prompt', event => {
      reportHuman(event).catch(report);
    });
    const stopping = new AbortController();
    const followTurns = async () => {
      for await (const event of ctx.event.subscribe({ types: turnEnds, signal: stopping.signal })) {
        reportTurnEnd(event).catch(report);
      }
    };
    followTurns().catch(error => stopping.signal.aborted || report(error));
    return () => stopping.abort();
  },
};
