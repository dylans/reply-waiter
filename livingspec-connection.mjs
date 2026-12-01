import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const productionApiUrl = 'https://api.livingspec.com';

const withoutTrailingSlash = url => url.replace(/\/+$/, '');

const readJson = file => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

const expandVariables = (value, env) =>
  value.replace(
    /\$\{([A-Za-z_]\w*)(?::-([^}]*))?\}/g,
    (_, name, fallback) => env[name] || fallback || '',
  );

const bearerTokenIn = (headers, env) => {
  const authorization = Object.entries(headers ?? {}).find(
    ([name, value]) =>
      name.toLowerCase() === 'authorization' && typeof value === 'string',
  )?.[1];
  if (!authorization) {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(
    expandVariables(authorization, env).trim(),
  );
  return match ? match[1] : null;
};

const serverConfigs = (home, cwd) => {
  const claudeCode = readJson(path.join(home, '.claude.json')) ?? {};
  return [
    claudeCode.projects?.[cwd]?.mcpServers,
    readJson(path.join(cwd, '.mcp.json'))?.mcpServers,
    claudeCode.mcpServers,
    readJson(path.join(home, '.cursor', 'mcp.json'))?.mcpServers,
    readJson(path.join(home, '.gemini', 'settings.json'))?.mcpServers,
  ];
};

export const serverNameOf = toolName =>
  /^mcp__(.+?)__/.exec(toolName ?? '')?.[1] ?? 'livingspec';

export const livingSpecConnection = ({
  env = process.env,
  home = os.homedir(),
  cwd = process.cwd(),
  serverName = 'livingspec',
} = {}) => {
  if (env.LIVINGSPEC_TOKEN) {
    return {
      token: env.LIVINGSPEC_TOKEN,
      apiUrl: withoutTrailingSlash(env.LIVINGSPEC_API_URL || productionApiUrl),
    };
  }
  for (const servers of serverConfigs(home, cwd)) {
    const server = servers?.[serverName];
    const url = server?.url ?? server?.httpUrl;
    const token = typeof url === 'string' && bearerTokenIn(server.headers, env);
    if (token) {
      return {
        token,
        apiUrl: withoutTrailingSlash(
          env.LIVINGSPEC_API_URL || url.replace(/\/mcp\/?$/, ''),
        ),
      };
    }
  }
  return null;
};
