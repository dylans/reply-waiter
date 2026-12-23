import { providerFetch } from './proxy-client.mjs';
import { answerError } from './poll-failures.mjs';
import { saveKeychainItem } from './keychain-save.mjs';

export const graphUrl = 'https://graph.microsoft.com/v1.0';
export const microsoftKeychainItem = 'reply-waiter-microsoft';
const microsoftCredentialEnv = 'MICROSOFT_REPLY_WAITER';
export const microsoftScopes = ['offline_access', 'User.Read', 'ChannelMessage.Read.All', 'Chat.Read', 'Mail.ReadBasic'];
export const defaultTenant = 'organizations';

export const loginUrl = tenant => `https://login.microsoftonline.com/${encodeURIComponent(tenant || defaultTenant)}/oauth2/v2.0`;

const graphRequest = /graph\.microsoft\.com\/(?:v1\.0|beta)\/([^\s"'?]+)/i;
const curlPost = /(?:-X\s*|--request[\s=]+)POST\b|\s(?:-d|--data(?:-raw|-binary)?|--json)[\s=]/i;
const graphPostTool = /^mcp__.*(?:microsoft|m365|ms-?365|office|outlook|teams|graph(?!ql)).*__(?=.*(?:send|post|reply|forward))(?!.*(?:draft|search|schedul|react|upload|(?<![a-z])(?:read|list|get)))/i;
const mailTool = /mail|outlook/i;
const quotedSubject = /"subject"\s*:\s*"((?:[^"\\]|\\.)*)"/;
const replyPaths = /^(?:me|users\/[^/]+)\/messages\/([^/]+)\/(?:reply|replyAll|forward|send)$/i;
const sendMailPath = /^(?:me|users\/[^/]+)\/sendMail$/i;
const channelPath = /^teams\/([^/]+)\/channels\/([^/]+)\/messages(?:\/([^/]+)\/replies)?$/i;
const chatPath = /^(?:(?:me|users\/[^/]+)\/)?chats\/([^/]+)\/messages$/i;

const parsedJson = text => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const objectsIn = (value, found = []) => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const inner = trimmed.startsWith('{') || trimmed.startsWith('[') ? parsedJson(trimmed) : null;
    if (inner !== null) {
      objectsIn(inner, found);
    }
    return found;
  }
  if (Array.isArray(value)) {
    value.forEach(item => objectsIn(item, found));
    return found;
  }
  if (value && typeof value === 'object') {
    found.push(value);
    Object.values(value).forEach(item => objectsIn(item, found));
  }
  return found;
};

const decoded = segment => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
};

const isTeamsMessage = node =>
  typeof node.id === 'string' && ('channelIdentity' in node || 'chatId' in node || 'replyToId' in node) && 'messageType' in node;

const secondBefore = iso => new Date((Date.parse(iso) || Date.now()) - 1000).toISOString();

const teamsThread = ({ posted, route }) => {
  const channel = posted?.channelIdentity ?? (route?.channelId ? route : null);
  if (channel?.teamId && channel?.channelId && posted?.id) {
    const rootId = posted.replyToId ?? route?.rootId ?? posted.id;
    return {
      service: 'teams',
      commentId: posted.id,
      threadId: String(rootId),
      teamId: channel.teamId,
      channelId: channel.channelId,
      postedAt: secondBefore(posted.createdDateTime),
      where: posted.webUrl ?? `Teams channel ${channel.channelId}`,
    };
  }
  const chatId = posted?.chatId ?? route?.chatId;
  if (chatId && posted?.id) {
    return {
      service: 'teams',
      commentId: posted.id,
      threadId: chatId,
      chatId,
      postedAt: secondBefore(posted.createdDateTime),
      where: `Teams chat ${chatId}`,
    };
  }
  return null;
};

const outlookThread = ({ conversationId, messageId, subject }) => {
  const threadId = conversationId ?? (messageId ? `message:${messageId}` : subject ? `subject:${subject}` : null);
  if (!threadId) {
    return null;
  }
  return {
    service: 'outlook',
    commentId: null,
    threadId,
    ...(conversationId ? { conversationId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(subject ? { subject } : {}),
    postedAt: new Date(Date.now() - 1000).toISOString(),
    where: subject ? `"${subject}"` : 'your email',
  };
};

const graphRoute = text => {
  const match = graphRequest.exec(text ?? '');
  if (!match) {
    return null;
  }
  const requestPath = match[1].replace(/\/+$/, '');
  const channel = channelPath.exec(requestPath);
  if (channel) {
    return { kind: 'teams', teamId: decoded(channel[1]), channelId: decoded(channel[2]), rootId: channel[3] ? decoded(channel[3]) : null };
  }
  const chat = chatPath.exec(requestPath);
  if (chat) {
    return { kind: 'teams', chatId: decoded(chat[1]) };
  }
  const reply = replyPaths.exec(requestPath);
  if (reply) {
    return { kind: 'outlook', messageId: decoded(reply[1]) };
  }
  return sendMailPath.test(requestPath) ? { kind: 'outlook' } : null;
};

const unescapedJson = text => parsedJson(`"${text}"`) ?? text;

const fromShell = (command, response) => {
  if (!curlPost.test(command)) {
    return null;
  }
  const route = graphRoute(command);
  if (route?.kind === 'teams') {
    return teamsThread({ posted: objectsIn(response).find(isTeamsMessage), route });
  }
  if (route?.kind === 'outlook') {
    const subject = quotedSubject.exec(command)?.[1];
    return outlookThread({ messageId: route.messageId, subject: subject ? unescapedJson(subject) : undefined });
  }
  return null;
};

const firstString = (args, names) => names.map(name => args[name]).find(value => typeof value === 'string' && value);

const fromTool = (tool, args, response) => {
  const posted = objectsIn(response).find(isTeamsMessage);
  if (posted) {
    return teamsThread({ posted, route: { teamId: args.teamId ?? args.team_id, channelId: args.channelId ?? args.channel_id, chatId: args.chatId ?? args.chat_id } });
  }
  if (!mailTool.test(tool)) {
    return null;
  }
  const sent = objectsIn(response).find(node => typeof node.conversationId === 'string');
  const message = args.message && typeof args.message === 'object' ? args.message : {};
  return outlookThread({
    conversationId: sent?.conversationId,
    messageId: firstString(args, ['messageId', 'message_id', 'message-id', 'replyToMessageId']),
    subject: sent?.subject ?? message.subject ?? firstString(args, ['subject']),
  });
};

export function microsoftPost({ tool, shell, command, args, response }) {
  const sharepoint = sharepointPost({ tool, shell, command, args, response });
  if (sharepoint) {
    return sharepoint;
  }
  if (shell) {
    return fromShell(command, response);
  }
  return graphPostTool.test(tool) ? fromTool(tool, args, response) : null;
}

const accessTokens = new Map();

export function saveRotatedCredential(credential, { env = process.env, run } = {}) {
  if (env[microsoftCredentialEnv]) {
    return;
  }
  try {
    saveKeychainItem({ service: microsoftKeychainItem, label: 'Microsoft (reply waiter)', secret: credential, account: env.USER }, run);
  } catch {
    return;
  }
}

const consentErrors = new Set(['consent_required', 'invalid_scope']);
const consentCodes = [65001, 65004];

const lacksConsent = ({ error, suberror, error_codes = [] }) =>
  consentErrors.has(error) || suberror === 'consent_required' || consentCodes.some(code => error_codes.includes(code));

const refusedSignIn = async response => {
  const answer = await response.json().catch(() => ({}));
  const error = new Error(`Microsoft sign-in answered ${response.status}${answer.error ? ` (${answer.error})` : ''}`);
  error.consentMissing = response.status === 400 && lacksConsent(answer);
  return error;
};

export async function microsoftAccessToken(credential, { fetchImpl = fetch, now = Date.now, saveCredential = saveRotatedCredential, scope = microsoftScopes.join(' ') } = {}) {
  if (credential?.provider) return;
  const cacheKey = `${scope}\n${credential}`;
  const cached = accessTokens.get(cacheKey);
  if (cached && cached.expiresAt > now() + 60 * 1000) {
    return cached.token;
  }
  const signIn = JSON.parse(credential);
  const response = await fetchImpl(`${loginUrl(signIn.tenant)}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: signIn.client_id,
      grant_type: 'refresh_token',
      refresh_token: signIn.refresh_token,
      scope,
    }),
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await refusedSignIn(response);
  }
  const issued = await response.json();
  accessTokens.set(cacheKey, { token: issued.access_token, expiresAt: now() + (issued.expires_in ?? 3600) * 1000 });
  if (issued.refresh_token && issued.refresh_token !== signIn.refresh_token) {
    saveCredential(JSON.stringify({ ...signIn, refresh_token: issued.refresh_token }));
  }
  return issued.access_token;
}

const graphGet = async (url, credential, fetchImpl) => {
  const token = await microsoftAccessToken(credential, { fetchImpl });
  const response = await providerFetch(credential, fetchImpl)(url, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('Microsoft Graph', response);
  }
  return response.json();
};

const allPages = async (url, credential, fetchImpl, keepGoing = () => true) => {
  const items = [];
  let next = url;
  while (next) {
    const page = await graphGet(next, credential, fetchImpl);
    const values = page.value ?? [];
    items.push(...values);
    next = keepGoing(values) ? page['@odata.nextLink'] : null;
  }
  return items;
};

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

export const plainBody = body => {
  const content = body?.content ?? '';
  const text = body?.contentType?.toLowerCase() === 'html'
    ? content.replace(/<[^>]*>/g, ' ').replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, name) => entities[name])
    : content;
  return text.replace(/\s+/g, ' ').trim();
};

const teamsMessage = me => message => ({
  id: message.id,
  body: plainBody(message.body),
  createdAt: message.createdDateTime,
  author: message.from?.user?.displayName ?? message.from?.application?.displayName ?? 'Someone',
  byApp: message.messageType !== 'message' || !message.from?.user || message.from.user.id === me.id || Boolean(message.deletedDateTime),
  action: 'replied to your message',
});

const segment = value => encodeURIComponent(value);

const signedInAs = new Map();

const profileOf = async (credential, fetchImpl) => {
  if (!signedInAs.has(credential)) {
    signedInAs.set(credential, await graphGet(`${graphUrl}/me?$select=id,mail,userPrincipalName`, credential, fetchImpl));
  }
  return signedInAs.get(credential);
};

export async function teamsReplies(thread, credential, fetchImpl = fetch) {
  const me = await profileOf(credential, fetchImpl);
  if (thread.chatId) {
    const postedAt = Date.parse(thread.since ?? thread.postedAt);
    const messages = await allPages(
      `${graphUrl}/chats/${segment(thread.chatId)}/messages?$top=50&$orderby=createdDateTime%20desc`,
      credential,
      fetchImpl,
      page => page.length > 0 && Date.parse(page.at(-1).createdDateTime) > postedAt,
    );
    return messages.map(teamsMessage(me));
  }
  const replies = await allPages(
    `${graphUrl}/teams/${segment(thread.teamId)}/channels/${segment(thread.channelId)}/messages/${segment(thread.threadId)}/replies?$top=50`,
    credential,
    fetchImpl,
  );
  return replies.map(teamsMessage(me));
}

const odataString = value => `'${String(value).replace(/'/g, "''")}'`;

const addressesOf = async (credential, fetchImpl) => {
  const me = await profileOf(credential, fetchImpl);
  return new Set([me.mail, me.userPrincipalName].filter(Boolean).map(address => address.toLowerCase()));
};

const conversations = new Map();

const conversationOf = async (thread, credential, fetchImpl) => {
  if (thread.conversationId) {
    return thread.conversationId;
  }
  if (conversations.has(thread.threadId)) {
    return conversations.get(thread.threadId);
  }
  let conversationId = null;
  if (thread.messageId) {
    const original = await graphGet(`${graphUrl}/me/messages/${segment(thread.messageId)}?$select=conversationId`, credential, fetchImpl);
    conversationId = original.conversationId ?? null;
  } else if (thread.subject) {
    const filter = encodeURIComponent(`subject eq ${odataString(thread.subject)}`);
    const { value = [] } = await graphGet(
      `${graphUrl}/me/mailFolders/sentitems/messages?$filter=${filter}&$select=conversationId,sentDateTime&$top=25`,
      credential,
      fetchImpl,
    );
    const since = Date.parse(thread.postedAt) - 5 * 60 * 1000;
    conversationId = value
      .filter(message => Date.parse(message.sentDateTime) >= since)
      .sort((a, b) => Date.parse(b.sentDateTime) - Date.parse(a.sentDateTime))[0]?.conversationId ?? null;
  }
  if (conversationId) {
    conversations.set(thread.threadId, conversationId);
  }
  return conversationId;
};

const senderOf = message => message.from?.emailAddress ?? message.sender?.emailAddress ?? {};

export async function outlookReplies(thread, credential, fetchImpl = fetch) {
  const conversationId = await conversationOf(thread, credential, fetchImpl);
  if (!conversationId) {
    return [];
  }
  const own = await addressesOf(credential, fetchImpl);
  const filter = encodeURIComponent(`conversationId eq ${odataString(conversationId)}`);
  const messages = await allPages(
    `${graphUrl}/me/messages?$filter=${filter}&$select=id,subject,from,sender,receivedDateTime,isDraft&$top=50`,
    credential,
    fetchImpl,
  );
  return messages
    .filter(message => !message.isDraft && !own.has(String(senderOf(message).address ?? '').toLowerCase()))
    .map(message => ({
      id: message.id,
      body: message.subject ?? '',
      createdAt: message.receivedDateTime,
      author: senderOf(message).name || senderOf(message).address || 'Someone',
      byApp: false,
      action: 'replied to your email',
    }));
}

const sharepointRest =
  /(https:\/\/[\w-]+\.sharepoint\.com(?:\/(?:sites|teams)\/[^/\s"'?]+)?)\/_api\/web\/(lists(?:\([^)]*\)|\/[^/\s"'?]+\([^)]*\)))\/(?:items|GetItemById)\((\d+)\)\/Comments(?:\((\d+)\)\/replies)?/i;
const sharepointPostTool = /^mcp__.*sharepoint.*__(?=.*(?:comment|reply))(?!.*(?:search|(?<![a-z])(?:read|list|get)|delete|like))/i;

const stringsIn = (value, found = []) => {
  if (typeof value === 'string') {
    found.push(value);
    const trimmed = value.trim();
    const inner = trimmed.startsWith('{') || trimmed.startsWith('[') ? parsedJson(trimmed) : null;
    if (inner !== null) {
      stringsIn(inner, found);
    }
  } else if (Array.isArray(value)) {
    value.forEach(item => stringsIn(item, found));
  } else if (value && typeof value === 'object') {
    Object.values(value).forEach(item => stringsIn(item, found));
  }
  return found;
};

const sharepointRoute = text => {
  const match = sharepointRest.exec(text ?? '');
  if (!match) {
    return null;
  }
  const [, siteUrl, listPath, itemId, rootId] = match;
  return { siteUrl, host: new URL(siteUrl).host, listPath, itemId, rootId: rootId ?? null };
};

const isSharepointComment = node => (typeof node.id === 'string' || typeof node.id === 'number') && typeof node.text === 'string';

const sharepointThread = (route, response) => {
  const comment = objectsIn(response).find(isSharepointComment);
  if (!route || !comment) {
    return null;
  }
  const commentId = String(comment.id);
  const parentId = comment.parentId != null && String(comment.parentId) !== '0' ? String(comment.parentId) : null;
  return {
    service: 'sharepoint',
    commentId,
    threadId: route.rootId ?? parentId ?? commentId,
    siteUrl: route.siteUrl,
    host: route.host,
    listPath: route.listPath,
    itemId: route.itemId,
    postedAt: secondBefore(comment.createdDate),
    where: `${route.siteUrl} (page item ${route.itemId})`,
  };
};

function sharepointPost({ tool, shell, command, args, response }) {
  if (shell) {
    return curlPost.test(command) ? sharepointThread(sharepointRoute(command), response) : null;
  }
  if (!sharepointPostTool.test(tool)) {
    return null;
  }
  const route = [...stringsIn(args), ...stringsIn(response)].map(sharepointRoute).find(Boolean);
  return sharepointThread(route, response);
}

export const sharepointScope = host => `https://${host}/AllSites.Read offline_access`;

const sharepointGet = async (url, thread, credential, fetchImpl) => {
  let token;
  try {
    token = await microsoftAccessToken(credential, { fetchImpl, scope: sharepointScope(thread.host) });
  } catch (error) {
    if (error.consentMissing) {
      throw new Error(`SharePoint access for ${thread.host} was not granted to this sign-in, so treat it as 403`);
    }
    throw error;
  }
  const response = await providerFetch(credential, fetchImpl)(url, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json;odata=nometadata' },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('SharePoint', response);
  }
  return response.json();
};

export async function sharepointReplies(thread, credential, fetchImpl = fetch) {
  const replies = [];
  let next = `${thread.siteUrl}/_api/web/${thread.listPath}/items(${thread.itemId})/Comments(${thread.threadId})/replies`;
  while (next) {
    const page = await sharepointGet(next, thread, credential, fetchImpl);
    replies.push(...(page.value ?? page.d?.results ?? []));
    next = page['odata.nextLink'] ?? page['@odata.nextLink'] ?? null;
  }
  return replies.map(reply => ({
    id: String(reply.id),
    body: reply.text ?? '',
    createdAt: reply.createdDate,
    author: reply.author?.name ?? reply.author?.email ?? 'Someone',
    byApp: false,
  }));
}

const sharepointSignInNotice = host =>
  [
    `reply-waiter: replies to your SharePoint comments on ${host} won't wake this session.`,
    `The Microsoft sign-in has no SharePoint access there. Add the SharePoint permission AllSites.Read to your Entra app, then run \`node microsoft-sign-in.mjs --sharepoint ${host}\` from the reply-waiter folder once.`,
    'Tell the person this once, then carry on.',
  ].join('\n');

export async function sharepointAccessNotice(thread, credential, fetchImpl = fetch) {
  try {
    await microsoftAccessToken(credential, { fetchImpl, scope: sharepointScope(thread.host) });
    return null;
  } catch (error) {
    return error.consentMissing ? sharepointSignInNotice(thread.host) : null;
  }
}

const signInHelp =
  'No Microsoft sign-in: register an Entra app, then run `node microsoft-sign-in.mjs` from the reply-waiter folder once (it reads the app id from MICROSOFT_CLIENT_ID or ~/.config/reply-waiter/microsoft.json)';

const microsoftCredential = { env: microsoftCredentialEnv, keychain: microsoftKeychainItem };

export const microsoftServices = {
  names: { teams: 'Microsoft Teams', outlook: 'Outlook', sharepoint: 'SharePoint' },
  credentials: { teams: microsoftCredential, outlook: microsoftCredential, sharepoint: microsoftCredential },
  help: { teams: signInHelp, outlook: signInHelp, sharepoint: signInHelp },
  replies: { teams: teamsReplies, outlook: outlookReplies, sharepoint: sharepointReplies },
  accessNotices: { sharepoint: sharepointAccessNotice },
};
