import { providerFetch } from './proxy-client.mjs';
import { argsOf, commandOf, shellTools, visitAll } from './hook-input.mjs';
import { answerError, lostAccess } from './poll-failures.mjs';

const atlassianKeychainItem = 'reply-waiter-atlassian';

const jiraCommentsUrl = /(https?:\/\/[^\s'"]+?)\/rest\/api\/[23]\/issue\/([^\s/'"?]+)\/comment(?![\w/-])/;
const jiraCommentSelf = /^(https?:\/\/.+?)\/rest\/api\/[23]\/issue\/([^/]+)\/comment\/[^/]+$/;
const confluenceCommentsUrl = /(https?:\/\/[^\s'"]+?)\/wiki\/api\/v2\/(footer|inline)-comments(?![\w/-])/;
const writesData = /\bPOST\b|(^|\s)(-d|--data(-[a-z]+)?|--json|-F|--form)(\s|=|$)/;
const cloudIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const firstObject = (value, matches) => {
  let found = null;
  visitAll(value, node => {
    if (!found && node && typeof node === 'object' && !Array.isArray(node) && matches(node)) {
      found = node;
    }
  });
  return found;
};

const toolParts = tool => {
  const match = /^mcp__(.*)__(.+)$/.exec(tool);
  return match ? { server: match[1], name: match[2] } : null;
};

const postsComment = name => /comment/i.test(name) && /(add|create|reply|post)/i.test(name) && !/(get|list|read|search|delete|fetch)/i.test(name);

const toolService = tool => {
  const parts = toolParts(tool);
  if (!parts || !postsComment(parts.name) || !/(atlassian|jira|confluence)/i.test(`${parts.server} ${parts.name}`)) {
    return null;
  }
  if (/confluence/i.test(parts.name)) {
    return 'confluence';
  }
  return /jira/i.test(parts.name) ? 'jira' : null;
};

const commandService = command => {
  if (!writesData.test(command)) {
    return null;
  }
  if (jiraCommentsUrl.test(command)) {
    return 'jira';
  }
  return confluenceCommentsUrl.test(command) ? 'confluence' : null;
};

export function atlassianService(input) {
  const tool = input.tool_name ?? '';
  return shellTools.test(tool) ? commandService(commandOf(input)) : toolService(tool);
}

const withoutSlash = url => url.replace(/\/+$/, '');

const atlassianHost = /^(api\.atlassian\.com|[a-z\d-]+\.atlassian\.net)$/;

const isAtlassian = address => {
  const url = URL.parse(address ?? '');
  return url?.protocol === 'https:' && !url.port && !url.username && !url.password && atlassianHost.test(url.hostname);
};

const siteFromArgs = (args, product) => {
  const site = args.siteUrl ?? args.site_url ?? args.baseUrl ?? args.cloudId ?? args.cloud_id;
  if (typeof site !== 'string' || site === '') {
    return null;
  }
  if (cloudIdPattern.test(site)) {
    return `https://api.atlassian.com/ex/${product}/${site}`;
  }
  return withoutSlash(/^https?:\/\//.test(site) ? site : `https://${site}`);
};

const editsComment = args => Boolean(args.commentId ?? args.comment_id);

const jiraComment = (input, tool) => {
  const args = argsOf(input);
  if (!shellTools.test(tool) && editsComment(args)) {
    return null;
  }
  const comment = firstObject(
    input.tool_response,
    node => (typeof node.id === 'string' || typeof node.id === 'number') && (jiraCommentSelf.test(node.self ?? '') || ('created' in node && 'body' in node)),
  );
  if (!comment) {
    return null;
  }
  const fromSelf = jiraCommentSelf.exec(comment.self ?? '');
  const fromCommand = jiraCommentsUrl.exec(commandOf(input));
  const site = [fromSelf?.[1], fromCommand?.[1], siteFromArgs(args, 'jira')].find(isAtlassian);
  const issue = fromCommand?.[2] ?? args.issueIdOrKey ?? args.issueKey ?? args.issue_key ?? args.issueId ?? fromSelf?.[2];
  if (!site || !issue) {
    return null;
  }
  const browsable = /[A-Za-z]/.test(issue) && !site.includes('api.atlassian.com');
  return {
    service: 'jira',
    commentId: String(comment.id),
    threadId: String(issue),
    site: withoutSlash(site),
    issue: String(issue),
    postedAt: comment.created ? new Date(Date.parse(comment.created) - 1000).toISOString() : new Date(Date.now() - 1000).toISOString(),
    where: browsable ? `${withoutSlash(site)}/browse/${issue}` : `Jira issue ${issue}`,
  };
};

const confluenceKind = (input, tool, args, comment) => {
  const fromCommand = confluenceCommentsUrl.exec(commandOf(input));
  if (fromCommand) {
    return fromCommand[2];
  }
  return /inline/i.test(tool) || args.inlineCommentProperties || args.inline_comment_properties || 'resolutionStatus' in comment ? 'inline' : 'footer';
};

const confluenceComment = (input, tool) => {
  const args = argsOf(input);
  const comment = firstObject(
    input.tool_response,
    node => (typeof node.id === 'string' || typeof node.id === 'number') && ('version' in node || 'pageId' in node || 'blogPostId' in node || 'parentCommentId' in node),
  );
  if (!comment) {
    return null;
  }
  const base = typeof comment._links?.base === 'string' ? withoutSlash(comment._links.base) : null;
  const site = [base?.replace(/\/wiki$/, ''), confluenceCommentsUrl.exec(commandOf(input))?.[1], siteFromArgs(args, 'confluence')].find(isAtlassian);
  if (!site) {
    return null;
  }
  const repliedTo = /reply/i.test(tool) ? (args.comment_id ?? args.commentId) : undefined;
  const threadId = String(comment.parentCommentId ?? args.parentCommentId ?? args.parent_comment_id ?? repliedTo ?? comment.id);
  const page = comment.pageId ?? comment.blogPostId ?? args.pageId ?? args.page_id;
  return {
    service: 'confluence',
    commentId: String(comment.id),
    threadId,
    site: withoutSlash(site),
    kind: confluenceKind(input, tool, args, comment),
    postedAt: comment.version?.createdAt ? new Date(Date.parse(comment.version.createdAt) - 1000).toISOString() : new Date(Date.now() - 1000).toISOString(),
    where: base && comment._links?.webui ? `${base}${comment._links.webui}` : `Confluence page ${page ?? 'comment'}`,
  };
};

export function atlassianComment(input) {
  const tool = input.tool_name ?? '';
  const service = atlassianService(input);
  if (service === 'jira') {
    return jiraComment(input, tool);
  }
  return service === 'confluence' ? confluenceComment(input, tool) : null;
}

export function atlassianCredential(env, readKeychain) {
  if (env.ATLASSIAN_EMAIL && env.ATLASSIAN_API_TOKEN) {
    return `${env.ATLASSIAN_EMAIL}:${env.ATLASSIAN_API_TOKEN}`;
  }
  const saved = readKeychain(atlassianKeychainItem);
  return saved?.includes(':') ? saved : undefined;
}

const basicAuth = credential => `Basic ${Buffer.from(credential).toString('base64')}`;

const atlassianRequest = async (url, credential, fetchImpl, product, init = {}) => {
  if (!isAtlassian(url)) {
    throw new Error(`This ${product} site is not on Atlassian Cloud, so treat it as 403`);
  }
  const response = await providerFetch(credential, fetchImpl)(url, {
    ...init,
    headers: { ...(!credential?.provider && { authorization: basicAuth(credential) }), accept: 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError(product, response);
  }
  return response.json();
};

function documentText(node) {
  if (typeof node === 'string') {
    return node;
  }
  if (!node || typeof node !== 'object') {
    return '';
  }
  if (node.type === 'text') {
    return node.text ?? '';
  }
  if (node.type === 'mention') {
    return node.attrs?.text ?? '';
  }
  if (node.type === 'hardBreak') {
    return '\n';
  }
  const inner = (node.content ?? []).map(documentText);
  return ['doc', 'bulletList', 'orderedList'].includes(node.type) ? inner.join('\n') : inner.join('');
}

const entities = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };

const storageText = html =>
  String(html ?? '')
    .replace(/<\/(p|li|div|h\d)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&(nbsp|amp|lt|gt|quot|#39);/g, entity => entities[entity])
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();

export async function jiraReplies(thread, credential, fetchImpl = fetch) {
  const query = new URLSearchParams({ orderBy: '-created', maxResults: '100' });
  const page = await atlassianRequest(`${thread.site}/rest/api/3/issue/${encodeURIComponent(thread.issue)}/comment?${query}`, credential, fetchImpl, 'Jira');
  return (page.comments ?? []).map(comment => ({
    id: String(comment.id),
    body: documentText(comment.body).trim(),
    createdAt: comment.created,
    author: comment.author?.displayName ?? 'Someone',
    byApp: comment.author?.accountType === 'app',
    inThread: false,
  }));
}

const knownPeople = new Map();

const firstVersions = new Map();

export const forgetConfluencePeople = () => {
  knownPeople.clear();
  firstVersions.clear();
};

const nullWhenRefused = error => {
  if (lostAccess(error)) return null;
  throw error;
};

const firstVersion = async (thread, child, credential, fetchImpl) => {
  const since = Date.parse(thread.since ?? thread.postedAt);
  const editedSince = child.version?.number > 1 && Date.parse(child.version.createdAt) > since;
  if (!editedSince || thread.delivered?.includes(String(child.id))) return child.version;
  const url = `${thread.site}/wiki/api/v2/${thread.kind}-comments/${encodeURIComponent(child.id)}/versions/1`;
  if (!firstVersions.has(url)) {
    const version = await atlassianRequest(url, credential, fetchImpl, 'Confluence').catch(nullWhenRefused);
    if (!version) return child.version;
    firstVersions.set(url, version);
  }
  return firstVersions.get(url);
};

const confluencePeople = async (site, accountIds, credential, fetchImpl) => {
  const unknown = [...new Set(accountIds)].filter(id => !knownPeople.has(`${site} ${id}`));
  if (unknown.length > 0) {
    const found = await atlassianRequest(`${site}/wiki/api/v2/users-bulk`, credential, fetchImpl, 'Confluence', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountIds: unknown }),
    }).catch(nullWhenRefused);
    if (!found) return id => knownPeople.get(`${site} ${id}`) ?? null;
    const byId = new Map((found.results ?? []).map(person => [person.accountId, person]));
    unknown.forEach(id => knownPeople.set(`${site} ${id}`, byId.get(id) ?? null));
  }
  return id => knownPeople.get(`${site} ${id}`) ?? null;
};

const cursorOf = next => (next ? (new URL(next, 'https://atlassian.invalid').searchParams.get('cursor') ?? '') : '');

export async function confluenceReplies(thread, credential, fetchImpl = fetch) {
  const children = [];
  let cursor = '';
  do {
    const query = new URLSearchParams({ 'body-format': 'storage', limit: '100' });
    if (cursor) {
      query.set('cursor', cursor);
    }
    const page = await atlassianRequest(
      `${thread.site}/wiki/api/v2/${thread.kind}-comments/${encodeURIComponent(thread.threadId)}/children?${query}`,
      credential,
      fetchImpl,
      'Confluence',
    );
    children.push(...(page.results ?? []));
    cursor = cursorOf(page._links?.next);
  } while (cursor);
  const written = await Promise.all(children.map(child => firstVersion(thread, child, credential, fetchImpl)));
  const person = await confluencePeople(thread.site, written.map(version => version?.authorId).filter(Boolean), credential, fetchImpl);
  return children.map((child, index) => ({
    id: String(child.id),
    body: storageText(child.body?.storage?.value),
    createdAt: written[index]?.createdAt,
    author: person(written[index]?.authorId)?.displayName ?? 'Someone',
    byApp: person(written[index]?.authorId)?.accountType === 'app',
  }));
}
