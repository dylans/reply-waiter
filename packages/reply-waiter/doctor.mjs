import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agents as knownAgents, hooksFolder } from './agents.mjs';
import { proxyCommand } from './credential-proxy.mjs';
import { driveAccessToken } from './drive-comments.mjs';
import { makeGh, readConfig as githubConfig } from './github-watcher.mjs';
import { gitlabFetch } from './gitlab-fetch.mjs';
import { hostToken, readConfig as gitlabConfig } from './gitlab-watcher.mjs';
import { granolaKey, readConfig as granolaConfig } from './granola-watcher.mjs';
import { installGroups, profilePath, providers, readProfile } from './presets.mjs';
import { configuredOrigin, providerFetch, proxyDir, proxyEnabled, proxyGithub } from './proxy-client.mjs';
import { keyHelp, serviceCredential } from './reply-waiter.mjs';
import { instanceToken, issuesUrl, readConfig as sentryConfig, tokenEnvName } from './sentry-watcher.mjs';
import { readConfig as slackConfig, slackToken } from './slack-watcher.mjs';
import { configPath, hookFeatures, stateDir, watches } from './watcher-runtime.mjs';
import { snoozeReport, snoozeText } from './snooze.mjs';
import { signInRefused } from './poll-failures.mjs';
import { pollRecords } from './watcher-health.mjs';
import { amadanProblem, amadanSignInProblem } from './amadan-source.mjs';
import { ageOf, readHolder, readJsonFile, scrub, stillHolds } from './wake-engine/index.mjs';

const dayMs = 24 * 60 * 60 * 1000;
const keptMs = 7 * dayMs;
const failuresBeforeBroken = 3;
const installCommand = agent => `npx @dylans/reply-waiter@latest install${agent === 'claude' ? '' : ` --${agent}`}`;
const samples = {
  gitlab: ['Bash'], amadan: ['Bash'],
  slack: ['mcp__slack__slack_send_message'], linear: ['mcp__linear__save_comment'], notion: ['mcp__notion__notion-create-comment'],
  figma: ['mcp__figma__post_comment'], atlassian: ['mcp__jira__add_comment', 'mcp__confluence__add_comment'], discord: ['mcp__discord__send_message'],
  google: ['mcp__gmail__send_message', 'mcp__calendar__create_event', 'mcp__drive__add_comment'],
  microsoft: ['mcp__teams__send_message', 'mcp__outlook__send_mail', 'mcp__sharepoint__add_comment'],
};
const watcherConfigs = {
  github: file => githubConfig(file, readProfile()),
  gitlab: gitlabConfig, slack: slackConfig, sentry: sentryConfig, granola: granolaConfig,
};
const locks = { github: 'github-watcher', gitlab: 'gitlab-watcher', sentry: 'sentry-watcher', granola: 'granola-watcher', deploy: 'deploy-watcher' };

const age = ms => {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 120) return `${minutes}m`;
  return minutes < 48 * 60 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
};

const jsonProblem = file => {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? null : 'is not a JSON object';
  } catch (error) {
    return error.code === 'ENOENT' ? null : error.code ? `can't be read (${error.code})` : 'is not valid JSON';
  }
};

const readFileOr = (file, fallback) => {
  try {
    return fs.readFileSync(file);
  } catch {
    return fallback;
  }
};

const readObject = file => (jsonProblem(file) ? {} : readJsonFile(file, {}));

function hookEntries(settings, home = os.homedir()) {
  const entries = [];
  const hooks = settings?.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  for (const [event, groups] of Object.entries(hooks)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      for (const hook of Array.isArray(group?.hooks) ? group.hooks : []) {
        const match = /(?:"([^"]+\.mjs)"|'([^']+\.mjs)'|(\S+\.mjs))(.*)$/.exec(hook?.command ?? '');
        if (!match) continue;
        const file = (match[1]?.replace(/\\([\\"$`])/g, '$1') ?? match[2] ?? match[3]).replace(/^(~|\$HOME|\$\{HOME\})(?=\/)/, home);
        const args = match[4].trim().split(/\s+/).filter(Boolean);
        const mode = ['post', 'stop', 'human'].includes(args[0]) ? args.shift() : '';
        const env = Object.fromEntries([...hook.command.slice(0, match.index).matchAll(/\b(REPLY_WAITER_\w+)=(\S+)/g)].map(([, name, value]) => [name, value]));
        entries.push({ event, matcher: group.matcher, name: path.basename(file, '.mjs'), file, mode, args, env, timeout: hook.asyncRewake ? hook.timeout : 0 });
      }
    }
  }
  return entries;
}

const matches = (matcher, tools) => {
  if (!matcher || matcher === '*') return true;
  try {
    const pattern = new RegExp(`^(?:${matcher})$`);
    return tools.some(tool => pattern.test(tool));
  } catch {
    return false;
  }
};

function covers(entry, provider) {
  if (!/^(codex-)?reply-waiter$/.test(entry.name)) return true;
  const { names, restricted, follows } = hookFeatures(entry.args);
  const { services, watcher } = providers[provider];
  return !restricted || names.includes(watcher ?? provider) || Boolean(services?.some(follows));
}

function named(entry, provider) {
  const names = entry.args[0] === '--only' ? (entry.args[1] ?? '').split(',') : [];
  return names.includes(provider) && !names.includes('all') && !installGroups.replies.every(name => names.includes(name));
}

function providerHooks({ agent, provider, entries, expected }) {
  const { services } = providers[provider];
  const shared = entry => /^(codex-)?reply-waiter$/.test(entry.name);
  const wanted = expected.filter(entry => services || entry.name !== 'reply-waiter');
  const tools = samples[provider] ?? ['Bash'];
  const find = want => entries.find(entry => entry.event === want.event && entry.name === want.name && entry.mode === want.mode &&
    covers(entry, provider) && (want.event !== 'PostToolUse' || matches(entry.matcher, tools)));
  const parts = Map.groupBy(wanted, entry => entry.name);
  const found = [];
  const missing = [];
  const absent = [];
  for (const [name, wants] of parts) {
    const present = wants.filter(find);
    const anchored = shared(wants[0])
      ? present.some(entry => entry.event === 'PostToolUse' || named(find(entry), provider))
      : present.length > 0;
    if (!anchored) absent.push(name);
    else {
      found.push(...present.map(find));
      missing.push(...wants.filter(want => !present.includes(want)));
    }
  }
  const main = agent === 'claude' ? null : 'codex-reply-waiter';
  if (!found.length || (main && absent.includes(main))) return null;
  return { found, missing, absent, chosen: found.some(entry => named(entry, provider)) };
}

const keychainHas = service => {
  try {
    execFileSync('security', ['find-generic-password', '-s', service], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
};

const commandWorks = (command, args, env) => {
  try {
    execFileSync(command, args, { env, stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
};

const onPath = (command, env) => (env.PATH ?? '').split(path.delimiter).some(dir => dir && fs.existsSync(path.join(dir, command)));

function credentialFrom(lookup, env, hasItem = keychainHas) {
  let source = null;
  const proxied = proxyEnabled(env);
  const own = proxied ? { HOME: env.HOME, PATH: env.PATH } : env;
  const watched = new Proxy(own, {
    get: (target, name) => {
      if (target[name] && !['PATH', 'HOME'].includes(name)) source = `environment variable ${String(name)}`;
      return target[name];
    },
  });
  const keychain = service => {
    if (!hasItem(service)) return undefined;
    source = `Keychain item ${service}`;
    return 'saved:saved';
  };
  const signedIn = (host = 'gitlab.com') => {
    if (proxied && host !== 'gitlab.com') return undefined;
    const { GITLAB_TOKEN, GITLAB_ACCESS_TOKEN, OAUTH_TOKEN, ...signInOnly } = own;
    if (!commandHasOutput('glab', ['config', 'get', 'token', '--host', host], signInOnly)) return undefined;
    source = 'glab sign-in';
    return 'saved';
  };
  if (!lookup(watched, keychain, signedIn)) return null;
  return proxied ? `${source}, through the credential proxy` : source;
}

const commandHasOutput = (command, args, env) => {
  try {
    return execFileSync(command, args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim() !== '';
  } catch {
    return false;
  }
};

const githubSource = (config, env) => {
  const user = config?.ghUser ? ['--user', config.ghUser] : [];
  if (proxyEnabled(env)) {
    const bare = { HOME: env.HOME, PATH: env.PATH };
    const source = !config?.ghUser && keychainHas('reply-waiter-github') ? 'Keychain item reply-waiter-github' : commandWorks('gh', ['auth', 'token', ...user], bare) && 'gh sign-in';
    return source ? `${source}, through the credential proxy` : null;
  }
  if (!config?.ghUser) {
    const name = ['GH_TOKEN', 'GITHUB_TOKEN'].find(key => env[key]);
    if (name) return `environment variable ${name}`;
  }
  const bare = config?.ghUser ? { ...env, GH_TOKEN: undefined } : env;
  return commandWorks('gh', ['auth', 'token', ...user], bare) ? 'gh sign-in' : null;
};

const refused = status => status === 401;
const answered = async (request, service) => {
  const response = await request;
  if (refused(response.status)) return { rejected: `${service} answered 401` };
  if (response.status >= 500 || response.status === 429) throw new Error(`${service} answered ${response.status}`);
  return response;
};
const get = (token, url, headers) => providerFetch(token, fetch)(url, { headers, signal: AbortSignal.timeout(15000) });
const direct = (token, run) => (token.provider ? { skipped: 'not checked through the credential proxy' } : run());
const bearer = token => ({ authorization: `Bearer ${token}` });

const onlineChecks = {
  linear: token => answered(providerFetch(token, fetch)('https://api.linear.app/graphql', {
    method: 'POST', headers: { authorization: token, 'content-type': 'application/json' }, body: '{"query":"query { viewer { id } }"}',
    signal: AbortSignal.timeout(15000),
  }), 'Linear'),
  notion: token => direct(token, () => answered(get(token, 'https://api.notion.com/v1/users/me', { ...bearer(token), 'notion-version': '2022-06-28' }), 'Notion')),
  discord: token => answered(get(token, 'https://discord.com/api/v10/users/@me', { authorization: /^Bot\s/i.test(token) ? token : `Bot ${token}` }), 'Discord'),
  slack: async token => {
    const response = await answered(get(token, 'https://slack.com/api/auth.test', bearer(token)), 'Slack');
    if (response.rejected) return response;
    const { ok, error } = await response.json();
    return ok ? {} : { rejected: `Slack answered ${error}` };
  },
  granola: token => answered(get(token, 'https://public-api.granola.ai/v1/notes?page_size=1', bearer(token)), 'Granola'),
  google: token => direct(token, async () => {
    try {
      await driveAccessToken(token, fetch);
      return {};
    } catch (error) {
      if (/ 40[01]$/.test(error.message)) return { rejected: error.message };
      throw error;
    }
  }),
  figma: () => ({ skipped: 'Figma has no check that fits a comments-only token' }),
  atlassian: () => ({ skipped: 'needs a Jira or Confluence address to check' }),
  microsoft: () => ({ skipped: 'checking would replace the saved sign-in' }),
};

function checkGithub(config, env) {
  try {
    const gh = proxyEnabled(env) ? proxyGithub(config?.ghUser) : makeGh(config ?? {});
    return gh.page('user')?.login ? {} : { rejected: 'GitHub named no signed-in user' };
  } catch (error) {
    if (/\b401\b/.test(error.stderr)) return { rejected: 'GitHub answered 401' };
    throw new Error("GitHub didn't answer");
  }
}

function gitlabCheck(host, env) {
  const origin = configuredOrigin(host, true);
  const own = proxyEnabled(env) && origin !== 'https://gitlab.com';
  const item = `reply-waiter-gitlab:${origin}`;
  return {
    label: host, fix: own ? `Save the token in Keychain as ${item}.` : `${keyHelp.gitlab}.`,
    lookup: (from, readKeychain, readGlab) => hostToken(host, from, own && readKeychain ? () => readKeychain(item) : readKeychain, readGlab),
    online: token => answered(gitlabFetch(`${origin}/api/v4/user`, token), 'GitLab'),
  };
}

function credentialChecks(provider, config, env) {
  const { services } = providers[provider];
  if (provider === 'github') {
    return [{
      label: null, source: () => githubSource(config, env), fix: 'Run `gh auth login`' + (config?.ghUser ? ` as ${config.ghUser}.` : '.'),
      online: () => checkGithub(config, env),
    }];
  }
  if (provider === 'gitlab' && config) {
    return [...new Set(config.projects.map(project => project.host))].map(host => gitlabCheck(host, env));
  }
  if (provider === 'sentry') {
    return [...new Set((config?.projects ?? []).map(project => project.instance))].map(instance => ({
      label: instance, lookup: (...from) => instanceToken(instance, ...from),
      fix: `Set ${tokenEnvName(instance)} or save the token in Keychain as reply-waiter-${instance}.`,
      online: token => answered(get(token, issuesUrl(config.instances[instance], config.projects.find(project => project.instance === instance)), bearer(token)), instance),
    }));
  }
  if (provider === 'granola') {
    return [{ label: null, lookup: granolaKey, fix: 'Set GRANOLA_API_KEY or save the key in Keychain as reply-waiter-granola.', online: onlineChecks.granola }];
  }
  if (provider === 'amadan') {
    return [{
      label: null, source: () => (onPath('amadan', env) ? 'Amadan CLI' : null), missing: amadanProblem('missing').text, fix: amadanProblem(onPath('amadan', env) ? 'signed-out' : 'missing').fix,
      online: () => {
        const problem = amadanSignInProblem(env);
        if (problem === 'unreachable') throw new Error('could not reach the Amadan hub');
        return problem ? { rejected: amadanProblem(problem).text } : {};
      },
    }];
  }
  if (!services) return [];
  const lookup = provider === 'slack' ? slackToken : (...from) => serviceCredential(services[0], ...from);
  const fix = proxyEnabled(env) && provider === 'discord' ? 'Discord replies are unavailable in credential proxy mode.' : `${keyHelp[services[0]]}.`;
  if (provider === 'gitlab') return [{ ...gitlabCheck('gitlab.com', env), label: null }];
  return [{ label: null, lookup, fix, online: onlineChecks[provider] }];
}

async function checkCredentials(checks, env, online) {
  const results = [];
  for (const { label, lookup, source, missing, fix, online: verify } of checks) {
    const found = lookup ? credentialFrom(lookup, env) : source();
    const result = { ...(label && { for: label }), source: found, ...(missing && { missing }), fix };
    if (online && found && verify) {
      try {
        const { rejected, skipped } = await verify(lookup?.(env));
        result.online = rejected ? 'rejected' : skipped ? 'skipped' : 'accepted';
        if (rejected || skipped) result.detail = scrub(rejected ?? skipped);
      } catch (error) {
        result.online = 'unreachable';
        result.detail = scrub(error.message).split('\n')[0].slice(0, 200);
      }
    }
    results.push(result);
  }
  return results;
}

function lockFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }).map(String)
    .filter(name => /\.(lock|pid)$/.test(name) || /\.lock\.takeover$/.test(name) || /worker-session\.json$/.test(name))
    .map(name => ({ name, pid: readHolder(path.join(dir, name)) }))
    .map(({ name, pid }) => ({ name, pid: Number.isInteger(pid) && pid > 0 ? pid : null, running: pid > 0 && stillHolds(path.join(dir, name), pid) }));
}

function lockReport(dir) {
  const files = lockFiles(dir);
  const waiting = fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^watch-.+\.json$/.test(name)) : [];
  const held = new Set(files.filter(lock => lock.running).map(lock => lock.name));
  return {
    running: files.filter(lock => lock.running),
    leftover: files.filter(lock => !lock.running).map(({ name, pid }) => ({ name, pid })),
    unattended: waiting.filter(name => !held.has(name.replace(/^watch-/, 'wait-').replace(/\.json$/, '.lock'))).length,
  };
}

const watchedTargets = config => {
  if (config?.repos?.length) return config.repos;
  if (config?.instances) return config.projects.map(({ instance, project }) => `${instance}:${project}`);
  return null;
};

function pollHealth({ provider, records, config, running, now }) {
  const { watcher, services = [] } = providers[provider];
  const sources = new Set([watcher, ...services].filter(Boolean));
  const targets = watchedTargets(config)?.map(name => name.toLowerCase());
  const current = ({ source, target }) => source !== watcher || !targets || target === 'all' || targets.includes(target.toLowerCase());
  const mine = records.filter(record => sources.has(record.source) && current(record) && ageOf(record.errorAt ?? record.successAt, now) <= keptMs);
  const last = field => mine.map(record => record[field]).filter(Boolean).sort().at(-1) ?? null;
  const lastSuccessAt = last('successAt');
  const failing = mine.filter(record => record.failures > 0);
  const result = { state: 'never polled', lastSuccessAt, lastErrorAt: last('errorAt') };
  const process = running.find(lock => locks[watcher] && lock.name.startsWith(locks[watcher]));
  const intervalMs = config?.source === 'wake' ? 60 * 60 * 1000 : (config?.pollSeconds ?? 300) * 1000;
  const lastAt = [lastSuccessAt, result.lastErrorAt].filter(Boolean).sort().at(-1);
  if (failing.length) {
    const worst = failing.sort((a, b) => b.failures - a.failures)[0];
    const broken = failing.find(record => record.failures >= failuresBeforeBroken || signInRefused(record.error));
    const { target, failures, error } = failing.find(record => signInRefused(record.error)) ?? worst;
    return { ...result, state: signInRefused(error) ? 'sign-in refused' : 'failing', broken: Boolean(broken), error, failures, ...(!['all', 'threads'].includes(target) && { target }) };
  }
  if (!lastAt) return result;
  result.state = 'ok';
  if (process && config && ageOf(lastAt, now) > Math.max(3 * intervalMs, 10 * 60 * 1000)) return { ...result, state: 'stuck', pid: process.pid };
  if (config && watcher !== 'amadan' && watcher !== 'deploy' && ageOf(lastAt, now) > dayMs) result.state = 'stale';
  return result;
}

function configState(provider) {
  const { watcher } = providers[provider];
  if (!watcher) return { file: null };
  const file = configPath(watcher);
  const exists = fs.existsSync(file);
  const problem = jsonProblem(file);
  if (problem) return { file, exists, problem };
  if (!watcherConfigs[watcher]) return { file, exists };
  if (!exists && watcher !== 'github') return { file, exists };
  try {
    const config = watcherConfigs[watcher](file);
    return { file, exists, config, ...(exists && !config && { problem: 'names nothing to watch' }) };
  } catch (error) {
    return { file, exists, problem: `is not usable: ${error.message}` };
  }
}

async function checkProvider({ agent, provider, hooks, env, online, records, running, now, home }) {
  const { watcher, services } = providers[provider];
  const problems = [];
  const add = (level, text, fix) => problems.push({ level, text, fix });
  const { config, problem, file, exists } = configState(provider);
  const poll = pollHealth({ provider, records, config, running, now });
  const only = `${installCommand(agent)} --only ${provider}`;
  for (const { event, name, mode } of hooks.missing) {
    add(event === 'Stop' ? 'broken' : 'warning', `the ${event} entry for ${name}.mjs${mode ? ` ${mode}` : ''} is missing`, `Run \`${only}\`.`);
  }
  const lost = new Set(hooks.found.filter(entry => !fs.existsSync(entry.file)).map(entry => entry.file));
  for (const missing of lost) add('broken', `its hook points to a missing file, ${missing.replace(home, '~')}`, `Run \`${only}\`.`);
  if (problem) add('broken', `${file.replace(home, '~')} ${problem}`, 'Correct the file. Until then this watcher does nothing.');
  const off = watcher && !problem && !watches(watcher, agent);
  const checks = off ? [] : await checkCredentials(credentialChecks(provider, config, env), env, online);
  const needsSetup = ['github', 'sentry', 'granola'].includes(provider) && !config && !problem;
  const chosen = hooks.chosen || (watcherConfigs[watcher] && exists) || poll.state !== 'never polled';
  const missingKeys = needsSetup ? [] : checks.filter(check => !check.source);
  const setUp = !needsSetup && (chosen || provider === 'peers' || provider === 'deploys' || (checks.length > 0 && !missingKeys.length));
  if (off) return { provider, status: 'off', problems };
  if (!setUp && !problems.length) return { provider, status: 'not set up', problems };
  for (const check of missingKeys) add('broken', check.missing ?? `no credential found${check.for ? ` for ${check.for}` : ''}`, check.fix);
  for (const check of checks) {
    if (check.online === 'rejected') add('broken', check.missing ? check.detail : `the credential${check.for ? ` for ${check.for}` : ''} was refused: ${check.detail}`, check.fix);
    if (check.online === 'unreachable') add('warning', `the online check failed: ${check.detail}`, 'Check the network, then run doctor again.');
  }
  const where = poll.target ? ` for ${poll.target}` : '';
  if (poll.state === 'sign-in refused') {
    add('broken', `the sign-in${where} has expired or was refused ${age(ageOf(poll.lastErrorAt, now))} ago: ${poll.error}`,
      `${checks[0]?.fix ?? 'Sign in again.'} Then finish a turn to check again.`);
  }
  if (poll.state === 'failing') {
    add(poll.broken ? 'broken' : 'warning', `the last ${poll.failures === 1 ? 'check' : `${poll.failures} checks`}${where} failed ${age(ageOf(poll.lastErrorAt, now))} ago: ${poll.error}`,
      'Run doctor with --online to test the credential.');
  }
  if (poll.state === 'stuck') add('warning', `process ${poll.pid} is running but hasn't finished a check on time`, `If the computer just woke, wait one check. Otherwise stop process ${poll.pid}, then finish a turn to start a new one.`);
  if (poll.state === 'stale') add('warning', 'no check has finished in the last day', 'Finish a turn in a folder this watcher covers, then run doctor again.');
  const unproven = provider !== 'peers' && poll.state === 'never polled' && !checks.some(check => check.online === 'accepted');
  const status = problems.some(({ level }) => level === 'broken') ? 'broken' : problems.length ? 'warning' : unproven ? 'unchecked' : 'ok';
  const partial = services && watcher && hooks.absent.length ? (hooks.absent.includes('reply-waiter') ? 'watcher only' : 'thread replies only') : null;
  return {
    provider, status, ...(partial && { partial }), credentials: checks.map(({ fix, ...check }) => check),
    ...(file && exists && { config: file }), poll: { ...poll, broken: undefined }, problems,
  };
}

function compareFiles(from, dir, names) {
  const read = file => readFileOr(file, null);
  const missing = names.filter(name => !fs.existsSync(path.join(dir, name)));
  const present = names.filter(name => !missing.includes(name));
  const needed = present.filter(name => name.endsWith('.mjs')).flatMap(name =>
    [...String(read(path.join(dir, name)) ?? '').matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+['"](\.[^'"]+)['"]/gm)].map(([, target]) => path.join(path.dirname(name), target)));
  const lost = [...new Set(needed)].filter(name => !fs.existsSync(path.join(dir, name)));
  if (lost.length) return { state: 'incomplete', files: lost };
  if (fs.existsSync(dir) && fs.realpathSync(from) === fs.realpathSync(dir)) return { state: 'not compared', files: [] };
  const shipped = present.filter(name => fs.existsSync(path.join(from, name)));
  const different = shipped.filter(name => !read(path.join(from, name))?.equals(read(path.join(dir, name)) ?? Buffer.alloc(0)));
  return missing.length || different.length ? { state: 'different', files: [...missing, ...different] } : { state: 'match', files: [] };
}

function versionProblem(env) {
  const command = env.REPLY_WAITER_OPENCODE_BIN ?? 'opencode';
  let answer;
  try {
    answer = execFileSync(command, ['--version'], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
  } catch {
    return { text: `\`${command} --version\` doesn't run, so nothing can wake a session`, fix: 'Install opencode version 2 (@opencode/cli), or set REPLY_WAITER_OPENCODE_BIN to its path.' };
  }
  const [version, major] = /(\d+)\.\d+\.\d+/.exec(answer) ?? [];
  return Number(major) < 2 ? { text: `opencode ${version} is installed, but the plugin needs version 2`, fix: 'Install @opencode/cli.' } : null;
}

function chosenProviders(file) {
  const { only = Object.keys(providers) } = readObject(file);
  const asked = only.flatMap(name => (Object.hasOwn(installGroups, name) ? installGroups[name] : name));
  const { names = [], unknown = [] } = Object.groupBy(asked, name => (Object.hasOwn(providers, name) ? 'names' : 'unknown'));
  return { names, unknown };
}

function pluginProblems({ target, folder, env }) {
  const { unknown } = chosenProviders(target);
  const unloadable = !fs.existsSync(path.join(folder, 'index.js'));
  return [
    unloadable && { text: 'index.js is missing, so opencode loads nothing', fix: `Run \`${installCommand('opencode')}\`.` },
    unknown.length > 0 && { text: `providers.json names unknown providers: ${unknown.join(', ')}`, fix: 'Correct the names.' },
    versionProblem(env),
  ].filter(Boolean).map(entry => ({ level: 'broken', ...entry }));
}

const listProblem = file => {
  const { only = [] } = readObject(file);
  return Array.isArray(only) && only.every(name => typeof name === 'string') ? null : 'needs a list of provider names in "only"';
};

function pluginHooks({ target, folder, expectedHooks, home }) {
  if (!fs.existsSync(path.join(folder, 'reply-waiter.mjs'))) return [];
  return hookEntries(JSON.parse(expectedHooks({ agent: 'opencode', only: chosenProviders(target).names })), home);
}

async function checkAgent({ agent, target, folder, files, from, expectedHooks, home, ...context }) {
  const plugin = agent === 'opencode';
  const problem = jsonProblem(target) ?? (plugin ? listProblem(target) : null);
  const known = new Set(files.map(name => path.basename(name, '.mjs')));
  const settings = readObject(target);
  const installed = plugin && !problem ? pluginHooks({ target, folder, expectedHooks, home }) : hookEntries(settings, home);
  const entries = installed.filter(entry => known.has(entry.name));
  const result = { agent, settings: target, installed: entries.length > 0, waitSeconds: Math.max(0, ...entries.map(({ timeout }) => timeout ?? 0)), problems: [], providers: [] };
  if (problem) result.problems.push({ level: 'broken', text: `${target.replace(home, '~')} ${problem}`, fix: 'Correct the file. No hook in it can run.' });
  const install = installCommand(agent);
  const copied = path.join(folder, 'reply-waiter.mjs');
  if (!entries.length) {
    if (!problem && fs.existsSync(copied)) {
      result.problems.push({ level: 'broken', text: `the hook files are installed, but ${target.replace(home, '~')} doesn't run them`, fix: `Run \`${install} --only all\`, or name the providers you want.` });
    }
    return result;
  }
  const dirs = [...new Set(entries.map(entry => path.dirname(entry.file)))];
  result.hooks = dirs.map(dir => ({ dir, ...compareFiles(from, dir, files) }));
  const replyHooks = entries.filter(entry => /^(codex-)?reply-waiter$/.test(entry.name));
  if (replyHooks.length && !replyHooks.some(entry => entry.event === 'PostToolUse')) {
    result.problems.push({ level: 'broken', text: 'the PostToolUse entry that notices your comments is missing', fix: `Run \`${install} --only all\`.` });
  }
  for (const { dir, state, files: names } of result.hooks) {
    const flag = dir === folder ? '' : ` --dir ${dir.replace(home, '~')}`;
    if (state === 'incomplete') result.problems.push({ level: 'broken', text: `hooks in ${dir.replace(home, '~')} need missing files: ${names.join(', ')}`, fix: `Run \`${install}${flag}\`.` });
    if (state === 'different') result.problems.push({ level: 'warning', text: `${names.length} hook files in ${dir.replace(home, '~')} differ from this version`, fix: `Run \`${install}${flag}\` to update them.` });
  }
  const env = Object.assign({}, process.env, agent === 'claude' && settings.env, ...entries.map(entry => entry.env));
  result.proxy = proxyEnabled(env);
  if (plugin) result.problems.push(...pluginProblems({ target, folder, env }));
  for (const provider of Object.keys(providers)) {
    const expected = hookEntries(JSON.parse(expectedHooks({ agent, only: [provider] })), home);
    const hooks = providerHooks({ agent, provider, entries, expected });
    if (hooks) result.providers.push(await checkProvider({ agent, provider, hooks, env, home, ...context }));
  }
  return result;
}

function snoozeStatus(dir, now, agents) {
  const snooze = snoozeReport(dir, now);
  if (!snooze) return null;
  const { waitSeconds } = agents.find(({ agent }) => agent === 'claude');
  return { ...snooze, ...(waitSeconds > 0 && Date.parse(snooze.until) - now > waitSeconds * 1000 && { hooksStopAfterHours: Math.round(waitSeconds / 3600) }) };
}

const packageVersion = from => readJsonFile(path.join(from, 'package.json'))?.version ?? null;

function applySharedPaths(home) {
  for (const [name, value] of Object.entries(readObject(path.join(home, '.claude', 'settings.json')).env ?? {})) {
    if (/^REPLY_WAITER_(STATE_DIR|[A-Z]+_CONFIG)$/.test(name)) process.env[name] ??= value;
  }
}

export async function doctor({ from, files, codexFiles, opencodeFiles, expectedHooks, online = false }) {
  const home = os.homedir();
  const now = Date.now();
  applySharedPaths(home);
  const dir = stateDir();
  const { running, leftover, unattended } = lockReport(dir);
  const context = { from, expectedHooks, home, online, now, records: pollRecords(dir), running };
  const [claude, codex, opencode] = ['claude', 'codex', 'opencode'].map(agent => hooksFolder(agent, home));
  const agents = [
    await checkAgent({ agent: 'claude', target: path.join(home, '.claude', 'settings.json'), folder: claude, files, ...context }),
    await checkAgent({ agent: 'codex', target: path.join(path.dirname(codex), 'hooks.json'), folder: codex, files: [...files, ...codexFiles], ...context }),
    await checkAgent({ agent: 'opencode', target: path.join(opencode, 'providers.json'), folder: opencode, files: [...files, ...opencodeFiles], ...context }),
  ];
  const problems = [];
  const profile = profilePath(home);
  const profileProblem = jsonProblem(profile);
  if (profileProblem) problems.push({ level: 'broken', text: `${profile.replace(home, '~')} ${profileProblem}`, fix: 'Correct the file. Until then your role preset is ignored.' });
  if (!agents.some(agent => agent.installed || agent.problems.length)) {
    problems.push({ level: 'broken', text: 'no hooks are installed', fix: 'Run `npx @dylans/reply-waiter@latest install --only all`, or add --codex for Codex or --opencode for opencode.' });
  }
  const proxy = { enabled: agents.some(agent => agent.proxy) };
  if (proxy.enabled) {
    proxy.running = !/stopped/.test(await proxyCommand(['status']));
    if (!proxy.running) problems.push({ level: 'broken', text: `the credential proxy is on but not running (${proxyDir().replace(home, '~')})`, fix: 'Run `npx @dylans/reply-waiter@latest proxy start`.' });
  }
  const all = [...problems, ...agents.flatMap(agent => [...agent.problems, ...agent.providers.flatMap(provider => provider.problems)])];
  const count = level => all.filter(problem => problem.level === level).length;
  return {
    version: packageVersion(from), ok: count('broken') === 0, broken: count('broken'), warnings: count('warning'), online,
    unchecked: agents.flatMap(agent => agent.providers).filter(({ status }) => status === 'unchecked').length,
    stateDir: dir, snooze: snoozeStatus(dir, now, agents), agents, proxy, locks: { running: running.length, leftover, unattended }, problems,
  };
}

const problemLines = problems => problems.flatMap(({ text, fix }) => [`    ${text}`, `    -> ${fix}`]);

function providerLines({ provider, status, partial, credentials = [], poll, problems }, now) {
  const facts = [];
  if (partial) facts.push(partial);
  for (const { for: label, source, online, detail } of credentials) {
    if (source) facts.push(`${label ? `${label}: ` : ''}${source}${online ? ` (${online}${online === 'skipped' ? `: ${detail}` : ''})` : ''}`);
  }
  if (provider !== 'peers') facts.push(poll.lastSuccessAt ? `last good check ${age(ageOf(poll.lastSuccessAt, now))} ago` : 'never polled');
  return [`  ${status.padEnd(9)} ${provider.padEnd(10)} ${facts.join(' · ')}`.trimEnd(), ...problemLines(problems)];
}

export function doctorText(report) {
  const home = os.homedir();
  const now = Date.now();
  const lines = [`reply-waiter doctor${report.version ? ` ${report.version}` : ''}`];
  if (report.snooze) {
    const { agent } = report.agents.find(({ installed }) => installed) ?? report.agents[0];
    lines.push('', snoozeText(report.snooze), `End it with \`node ${knownAgents[agent].hooks}/cli.mjs snooze off\`.`);
    const { hooksStopAfterHours } = report.snooze;
    if (hooksStopAfterHours) lines.push(`Claude Code stops your hooks after ${hooksStopAfterHours}h, before the snooze ends. An idle session then gets what was held at its next turn. Set \`timeout\` to 691200 on the waiting hooks to avoid that.`);
  }
  for (const { agent, installed, hooks = [], problems, providers: list } of report.agents) {
    lines.push('', `${knownAgents[agent].label}${installed ? '' : ': not installed'}`);
    for (const { dir, state } of hooks) {
      const files = { match: 'match this version', different: 'differ from this version', incomplete: 'are incomplete', 'not compared': 'not compared, run doctor through npx to compare' }[state];
      lines.push(`  hook files in ${dir.replace(home, '~')}: ${files}`);
    }
    lines.push(...problemLines(problems));
    const quiet = list.filter(({ status }) => ['not set up', 'off'].includes(status));
    lines.push(...list.filter(item => !quiet.includes(item)).flatMap(item => providerLines(item, now)));
    for (const status of ['not set up', 'off']) {
      const names = quiet.filter(item => item.status === status).map(item => item.provider);
      if (names.length) lines.push(`  ${status}: ${names.join(', ')}`);
    }
  }
  const { leftover, unattended, running } = report.locks;
  lines.push('', `Credential proxy: ${report.proxy.enabled ? (report.proxy.running ? 'running' : 'not running') : 'off'}`);
  lines.push(`Running watchers and waiters: ${running}`);
  if (leftover.length) lines.push(`Locks left by stopped processes: ${leftover.length}. Nothing to do; the next watcher takes them over.`);
  if (unattended) lines.push(`Threads with no process waiting: ${unattended}. The next session to finish a turn picks them up.`);
  lines.push(...problemLines(report.problems).map(line => line.slice(2)));
  if (report.unchecked) lines.push(`Unchecked: ${report.unchecked}. Set up, but no check has been recorded yet. They record one the next time they run.`);
  lines.push('', `${report.broken} broken, ${report.warnings} ${report.warnings === 1 ? 'warning' : 'warnings'}${report.unchecked ? `, ${report.unchecked} unchecked` : ''}.`);
  return lines.join('\n');
}
