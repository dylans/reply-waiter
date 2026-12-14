import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { postedComment, linearReplies, firstReply, wakeMessage as threadWakeMessage } from '../../packages/reply-waiter/reply-waiter.mjs';
import { check, wakeMessage as githubWakeMessage } from '../../packages/reply-waiter/github-watcher.mjs';
import { wakeSession } from '../../packages/reply-waiter/wake-engine/index.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const chrome = process.env.CHROME_BIN ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const width = 1200;

function stderrOfWake(message) {
  let stderr = '';
  let exitCode = null;
  wakeSession(message, { stderr: { write: text => { stderr += text; } }, exit: code => { exitCode = code; } });
  return { stderr, exitCode };
}

async function linearWake() {
  const hookInput = {
    tool_name: 'mcp__linear__save_comment',
    tool_input: {
      issueId: 'ACME-142',
      body: 'The migration is ready. Should /v1/export keep working for one more release, or go now?',
    },
    tool_response: {
      id: 'c0ffee00-0000-4000-8000-000000000001',
      body: 'The migration is ready. Should /v1/export keep working for one more release, or go now?',
      createdAt: '2026-12-14T15:02:00.000Z',
    },
  };
  const thread = postedComment(hookInput);
  const linearAnswer = {
    data: {
      comment: {
        id: thread.threadId,
        body: hookInput.tool_response.body,
        createdAt: hookInput.tool_response.createdAt,
        user: { name: 'Claude' },
        botActor: null,
        children: {
          nodes: [
            {
              id: 'c0ffee00-0000-4000-8000-000000000002',
              body: 'Keep /v1/export for one more release behind a Deprecation header, then remove it. The notice is drafted at https://example.com/changelog/export.',
              createdAt: '2026-12-14T15:19:00.000Z',
              user: { name: 'Alex' },
              botActor: null,
            },
          ],
        },
      },
    },
  };
  const fakeFetch = async () => ({ ok: true, status: 200, json: async () => linearAnswer });
  const replies = await linearReplies(thread, 'fixture-key', fakeFetch);
  const reply = firstReply(replies, thread, [thread.commentId]);
  return stderrOfWake(threadWakeMessage(thread, reply));
}

async function githubWake() {
  const repo = 'acme/web';
  const head = '3f9c2a7b1d8e4c6a9b0f2d1e5c7a8b9d0e1f2a3b';
  const pull = {
    number: 57,
    title: 'Add CSV export to the reports page',
    user: { login: 'octocat' },
    head: { sha: head, ref: 'csv-export' },
    base: { ref: 'main' },
    draft: false,
    body: 'Adds a Download CSV button to the reports page.',
  };
  const runsWhilePending = [
    { name: 'lint', conclusion: 'success' },
    { name: 'test', conclusion: null },
  ];
  const runsWhenGreen = [
    { name: 'lint', conclusion: 'success' },
    { name: 'test', conclusion: 'success' },
  ];
  const samReview = [
    {
      user: { login: 'sam' },
      state: 'CHANGES_REQUESTED',
      submitted_at: '2026-12-14T16:40:00Z',
      commit_id: head,
      body: 'Two small things: put the date in the file name, and test the empty report.',
    },
  ];
  const samInline = [
    { user: { login: 'sam' }, created_at: '2026-12-14T16:39:00Z', path: 'src/reports/exportCsv.ts', body: 'reports-2026-12-14.csv?' },
    { user: { login: 'sam' }, created_at: '2026-12-14T16:39:30Z', path: 'src/reports/exportCsv.test.ts', body: 'An empty report should still write the header row.' },
  ];
  const ghFor = ({ reviews, inline, runs }) => apiPath => {
    const routes = {
      [`repos/${repo}/pulls`]: [pull],
      [`repos/${repo}/pulls/${pull.number}`]: [{ mergeable_state: 'clean', state: 'open' }],
      [`repos/${repo}/pulls/${pull.number}/reviews`]: reviews,
      [`repos/${repo}/pulls/${pull.number}/comments`]: inline,
      [`repos/${repo}/issues/${pull.number}/comments`]: [],
      [`repos/${repo}/issues/${pull.number}/timeline`]: [],
      [`repos/${repo}/commits/${head}/check-runs`]: [{ check_runs: runs }],
    };
    return routes[apiPath.split('?')[0]] ?? [];
  };
  const config = {
    repos: [repo],
    ignoreAuthors: [],
    ignoreCommenters: [],
    pollSeconds: 300,
    watchOwnPullRequests: true,
    watchReviewQueue: false,
  };
  const start = { started: '2026-12-14T16:00:00Z', feedbackSeen: {}, announcedHeads: {} };
  const before = await check({
    config,
    gh: ghFor({ reviews: [], inline: [], runs: runsWhilePending }),
    me: 'octocat',
    state: start,
    now: () => '2026-12-14T16:30:00Z',
  });
  const after = await check({
    config,
    gh: ghFor({ reviews: samReview, inline: samInline, runs: runsWhenGreen }),
    me: 'octocat',
    state: before.state,
    now: () => '2026-12-14T16:45:00Z',
  });
  return stderrOfWake(githubWakeMessage(after));
}

const escapeHtml = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function terminalPage({ title, caption, command, stderr, exitCode }) {
  const lines = [
    `<span class="caption"># ${escapeHtml(caption)}</span>`,
    `<span class="prompt">~/acme-web $</span> ${escapeHtml(command)}`,
    escapeHtml(stderr.replace(/\n$/, '')),
    `<span class="prompt">~/acme-web $</span> echo $?`,
    String(exitCode),
    `<span class="prompt">~/acme-web $</span> <span class="cursor"> </span>`,
  ];
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>
  html, body { margin: 0; background: transparent; }
  body { padding: 20px; width: ${width - 40}px; box-sizing: content-box; }
  .window { border-radius: 10px; overflow: hidden; background: #1e1f22; box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35); border: 1px solid #3a3b3f; }
  .bar { position: relative; height: 34px; background: #2b2d31; border-bottom: 1px solid #3a3b3f; display: flex; align-items: center; padding: 0 14px; }
  .dot { width: 12px; height: 12px; border-radius: 50%; background: #55575d; margin-right: 8px; }
  .title { position: absolute; left: 0; right: 0; text-align: center; color: #a9abb0; font: 13px -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; pointer-events: none; }
  pre { margin: 0; padding: 18px 22px 22px; color: #e4e5e7; font: 15px/1.6 Menlo, "SF Mono", Consolas, "DejaVu Sans Mono", monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
  .caption { color: #8b8e94; }
  .prompt { color: #7fc8a9; }
  .cursor { background: #e4e5e7; }
</style></head>
<body><div class="window"><div class="bar"><span class="dot"></span><span class="dot"></span><span class="dot"></span><div class="title">${escapeHtml(title)}</div></div><pre>${lines.join('\n')}</pre></div>
<script>document.title = 'height:' + Math.ceil(document.documentElement.getBoundingClientRect().height);</script>
</body></html>`;
}

const chromeFlags = ['--headless', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1', '--default-background-color=00000000'];

function capture(html, pngPath) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reply-waiter-shot-'));
  const htmlPath = path.join(workDir, 'page.html');
  fs.writeFileSync(htmlPath, html);
  const url = `file://${htmlPath}`;
  const dom = execFileSync(chrome, [...chromeFlags, `--window-size=${width},2000`, '--dump-dom', url], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const height = Number(/<title>height:(\d+)<\/title>/.exec(dom)?.[1]);
  if (!height) {
    throw new Error(`could not measure ${pngPath}`);
  }
  execFileSync(chrome, [...chromeFlags, `--window-size=${width},${height}`, `--screenshot=${pngPath}`, url], { stdio: 'ignore' });
  fs.rmSync(workDir, { recursive: true, force: true });
  return height;
}

const shots = [
  {
    file: 'linear-reply-wake.png',
    title: 'bash — acme/web',
    caption: 'Alex replied on the Linear issue the agent commented on; the waiting session wakes with the reply.',
    command: 'node ~/.claude/hooks/reply-waiter.mjs',
    wake: linearWake,
  },
  {
    file: 'github-review-and-green-wake.png',
    title: 'bash — acme/web',
    caption: 'Sam reviewed pull request #57 and its checks turned green; the session wakes with both.',
    command: 'node ~/.claude/hooks/github-watcher.mjs',
    wake: githubWake,
  },
];

for (const shot of shots) {
  const { stderr, exitCode } = await shot.wake();
  const png = path.join(here, shot.file);
  const height = capture(terminalPage({ ...shot, stderr, exitCode }), png);
  process.stdout.write(`${png} (${width}x${height})\n${stderr}\n`);
}
