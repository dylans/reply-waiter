import { basename } from 'node:path';
import { argsOf, commandOf, shellTools, stringsIn, visitAll } from './hook-input.mjs';
import { parseTarget } from './review-claims.mjs';

export const kinds = { github: 'review', gitlab: 'review', sentry: 'issue', granola: 'meeting', slack: 'request', amadan: 'assignment' };

function openedLink(value, sentryHosts) {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return;
  if (/(^|\.)granola\.ai$/.test(url.hostname) && /^\/(?:d|notes)\/[^/]+/.test(url.pathname)) return 'granola';
  if (!/\/issues\/\d+(?:\/|$)/.test(url.pathname)) return;
  if (/(^|\.)(sentry\.io|glitchtip\.com)$/.test(url.hostname) ||
      sentryHosts.some(host => (URL.parse(host)?.hostname ?? host) === url.hostname)) return 'sentry';
}

function apiWrite(program, args, output) {
  const method = /(?:^|\s)(?:--method[= ]|-X ?)(\w+)/.exec(args.join(' '))?.[1];
  const fields = args.some(arg => ['-f', '-F', '--field', '--raw-field', '--input'].includes(arg));
  if (method ? method !== 'POST' : !fields) return;
  const route = args.find(arg => /^\/?(repos|projects)\//.test(arg));
  if (!route) return;
  if (program === 'gh') {
    if (/\/issues\/\d+\/reactions$/.test(route) && args.includes('content=eyes')) return 'github';
    if (/\/pulls\/\d+\/(comments(\/\d+\/replies)?|reviews\/\d+\/events)$/.test(route)) return 'github';
    if (/\/pulls\/\d+\/reviews$/.test(route) && args.some(arg => /^event=(APPROVE|COMMENT|REQUEST_CHANGES)$/.test(arg))) return 'github';
    if (/\/issues\/\d+\/comments$/.test(route) && /github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+#issuecomment-/.test(output)) return 'github';
  } else if (/\/merge_requests\/\d+\/(notes|approve|discussions(\/\w+\/notes)?)$/.test(route) ||
      (/\/merge_requests\/\d+\/award_emoji$/.test(route) && args.includes('name=eyes'))) return 'gitlab';
}

function shellAction(command, output, sentryHosts) {
  const lines = command.trim().split('\n');
  const last = lines.pop();
  if (lines.some(line => !/^\s*(?:export |unset |[A-Za-z_]\w*=|cd )/.test(line) || line.includes('<<'))) return;
  const words = last.match(/"[^"]*"|'[^']*'|&&|[;&|]|[^\s;&|]+/g) ?? [];
  if (words.some(word => [';', '|', '&'].includes(word) || word.startsWith('#'))) return;
  const args = words.slice(words.lastIndexOf('&&') + 1).map(word => word.replace(/^(["'])(.*)\1$/, '$2'));
  while (/^(?:env|command|exec|[A-Za-z_]\w*=.*)$/.test(args[0])) args.shift();
  while (args[0] === '-u') args.splice(0, 2);
  if (args[0] === 'npx') args.splice(0, ['-y', '--yes'].includes(args[1]) ? 2 : 1);
  if (args.includes('--dry-run') || args.includes('--help')) return;
  const program = basename(args.shift() ?? '');
  const [noun, verb] = args;
  if (program === 'gh' && noun === 'pr' && ['review', 'comment'].includes(verb)) return 'github';
  if (program === 'glab' && noun === 'mr' && ['approve', 'review', 'note', 'comment'].includes(verb)) return 'gitlab';
  if (['gh', 'glab'].includes(program) && noun === 'api') return apiWrite(program, args, output);
  if (/^claimed(?:\s|$)/m.test(output)) {
    if (program === 'review-claim.sh' && noun === 'claim') return parseTarget(verb)?.service;
    const cli = program === 'node' ? basename(args.shift() ?? '') === 'cli.mjs' : program.split('@')[0] === 'reply-waiter';
    if (cli && args[0] === 'review' && args[1] === 'claim') {
      return parseTarget(args[2])?.service;
    }
  }
  if (program === 'amadan' && noun === 'discuss' && ['reply', 'new', 'verdict'].includes(verb) &&
      /^(Replied to discussion \d+\.|Discussion \d+ created\.|Review \d+:)/m.test(output)) return 'amadan';
  if (program === 'curl' && args.includes('https://slack.com/api/chat.postMessage')) return 'slack';
  if (['open', 'xdg-open', 'start'].includes(program)) return openedLink(args.find(arg => /^https?:\/\//.test(arg)), sentryHosts);
}

function mcpAction(input, sentryHosts) {
  const tool = input.tool_name.toLowerCase();
  const args = argsOf(input);
  if (/__(?:browser_navigate|open_url|open_link)$/.test(tool)) return openedLink(args.url, sentryHosts);
  if (/slack.*__(?:slack_)?(?:send_message|post_message|reply_to_thread|post_reply)$/.test(tool)) return 'slack';
  if (/github.*__(?:submit_pull_request_review|add_pull_request_review_comment|create_pull_request_review_comment)$/.test(tool)) return 'github';
  if (/github.*__pull_request_review_write$/.test(tool) && (args.method === 'submit_pending' || (args.method === 'create' && args.event))) return 'github';
  if (/gitlab.*__(?:create_merge_request_note|create_merge_request_discussion|approve_merge_request)$/.test(tool)) return 'gitlab';
  if (/granola.*__(?:get_meeting|get_note|open_note)$/.test(tool)) return 'granola';
  if (/sentry.*__get_issue_details$/.test(tool)) return openedLink(args.issueUrl ?? args.url, sentryHosts);
}

export function usageActions(input, { sentryHosts = [] } = {}) {
  const result = input.tool_response;
  if (result == null || input.is_error || result.interrupted || result.session_id != null ||
      Number(result.exit_code ?? result.exitCode ?? 0) !== 0) return [];
  const shell = shellTools.test(input.tool_name);
  let provider;
  if (shell) {
    const output = stringsIn(result).join('\n');
    if (/^Process exited with code [1-9]|^Script running with cell ID|^(?:error|fatal|gh|glab):/im.test(output) ||
        (result.stderr && !result.stdout && result.exitCode == null && result.exit_code == null)) return [];
    provider = shellAction(commandOf(input), output, sentryHosts);
  } else if (/^mcp__/i.test(input.tool_name)) {
    provider = mcpAction(input, sentryHosts);
  }
  if (!provider) return [];
  let failed = false;
  let posted = false;
  visitAll(result, node => {
    if (node.isError || node.is_error || node.error || node.ok === false || node.success === false || Number(node.status) >= 400) failed = true;
    if ((node.channel && node.ts) || (typeof node === 'string' && /\.slack\.com\/archives\/\w+\/p\d+/.test(node))) posted = true;
  });
  return failed || (provider === 'slack' && !posted) ? [] : [{ provider, kind: kinds[provider] }];
}
