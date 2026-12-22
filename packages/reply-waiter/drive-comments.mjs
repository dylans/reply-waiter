import { providerFetch } from './proxy-client.mjs';
import { argsOf, commandOf, parsed, visitAll } from './hook-input.mjs';
import { answerError } from './poll-failures.mjs';

export const driveScope = 'https://www.googleapis.com/auth/drive.readonly';

const driveApi = 'https://www.googleapis.com/drive/v3/files';
const tokenUrl = 'https://oauth2.googleapis.com/token';

export const driveCommentTool = /^mcp__.*(drive|docs?|sheets?|slides|workspace).*__(?=.*comment)(?!.*(?<![a-z])(get|list|read|search|delete|resolve|reaction))/i;
export const driveCommentCommand = /googleapis\.com\/drive\/v3\/files\/([\w-]+)\/comments(?:\/([\w-]+)\/replies)?/;

const postVerb = /\bPOST\b|--data\b|--json\b|\s-d\s/;
const fileUrl = /(?:docs\.google\.com\/(document|spreadsheets|presentation)\/d\/|drive\.google\.com\/(?:file\/d\/|open\?id=))([\w-]{20,})/;
const commentIdLine = /\bComment ID:\s*([\w-]+)/i;
const replyIdLine = /\bReply ID:\s*([\w-]+)/i;

const editorPath = { document: 'document', spreadsheet: 'spreadsheets', presentation: 'presentation' };

const firstFound = (value, pick) => {
  let found = null;
  visitAll(value, node => {
    found ??= pick(node) ?? null;
  });
  return found;
};

const isDriveItem = node =>
  typeof node === 'object' &&
  typeof node.id === 'string' &&
  (node.kind === 'drive#comment' || node.kind === 'drive#reply' || 'htmlContent' in node || 'action' in node || ('content' in node && 'createdTime' in node));

const fileFromArgs = args => {
  for (const [kind, keys] of [
    ['document', ['documentId', 'document_id', 'doc_id', 'docId']],
    ['spreadsheet', ['spreadsheetId', 'spreadsheet_id', 'sheet_id', 'sheetId']],
    ['presentation', ['presentationId', 'presentation_id', 'slides_id', 'slidesId']],
    [null, ['fileId', 'file_id']],
  ]) {
    const id = keys.map(key => args[key]).find(value => typeof value === 'string' && value);
    if (id) {
      return { fileId: id, editor: kind ? editorPath[kind] : null };
    }
  }
  const link = firstFound(args, node => (typeof node === 'string' ? fileUrl.exec(node) : null));
  return link ? { fileId: link[2], editor: link[1] ?? null } : null;
};

const fileLink = ({ fileId, editor }) =>
  editor ? `https://docs.google.com/${editor}/d/${fileId}/edit` : `https://drive.google.com/open?id=${fileId}`;

const watched = ({ fileId, editor, threadId, postedId }) => ({
  service: 'drive',
  commentId: postedId,
  threadId,
  fileId,
  postedAt: new Date(Date.now() - 1000).toISOString(),
  where: fileLink({ fileId, editor }),
});

const fromCommand = input => {
  const command = commandOf(input);
  const target = driveCommentCommand.exec(command);
  if (!target || !postVerb.test(command)) {
    return null;
  }
  const [, fileId, parentId] = target;
  const posted = firstFound(input.tool_response, node => (isDriveItem(node) ? node : null));
  if (!posted) {
    return null;
  }
  return watched({ fileId, editor: null, threadId: parentId ?? posted.id, postedId: posted.id });
};

const fromTool = input => {
  const args = argsOf(input);
  const file = fileFromArgs(args);
  if (!file) {
    return null;
  }
  const posted = firstFound(input.tool_response, node => (isDriveItem(node) ? node : null));
  const textLine = pattern => firstFound(input.tool_response, node => (typeof node === 'string' ? pattern.exec(node)?.[1] : null));
  const parentId = args.commentId ?? args.comment_id ?? args.parentId ?? args.parent_id ?? null;
  const postedId = posted?.id ?? textLine(replyIdLine) ?? textLine(commentIdLine);
  const threadId = parentId ?? (posted?.kind === 'drive#reply' ? null : posted?.id) ?? textLine(commentIdLine);
  if (!postedId || !threadId) {
    return null;
  }
  return watched({ ...file, threadId: String(threadId), postedId: String(postedId) });
};

export { fromCommand as driveCommentFromCommand, fromTool as driveCommentFromTool };

const credentialOf = credential => parsed(credential) ?? {};

export const driveSignInCurrent = credential =>
  credential?.provider === 'google' || String(credentialOf(credential).scope ?? '')
    .split(/\s+/)
    .includes(driveScope);

export function driveScopeNotice() {
  return [
    "reply-waiter: replies to your Google Drive comments won't wake this session.",
    'The saved Google sign-in has no Drive access yet. Enable the Google Drive API in the same Google Cloud project, run `node google-sign-in.mjs <client_secret.json>` from the reply-waiter folder again and keep the Drive box checked; the next comment is then watched.',
    'Tell the person this once, then carry on.',
  ].join('\n');
}

export async function driveAccessToken(credential, fetchImpl) {
  const { client_id, client_secret, refresh_token } = credentialOf(credential);
  const response = await fetchImpl(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id, client_secret, refresh_token, grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('Google sign-in', response);
  }
  return (await response.json()).access_token;
}

const replyFields = 'id,createdTime,content,action,deleted,author(displayName,me)';
const commentFields = `id,createdTime,content,deleted,resolved,author(displayName,me),replies(${replyFields})`;

const actionText = { resolve: 'resolved your comment', reopen: 'reopened your comment' };
const actionOnly = { resolve: 'Resolved without a note.', reopen: 'Reopened without a note.' };

const asReply = item => ({
  id: item.id,
  body: (item.content ?? '').trim() || (actionOnly[item.action] ?? ''),
  createdAt: item.createdTime,
  author: item.author?.displayName ?? 'Someone',
  byApp: false,
  ...(actionText[item.action] ? { action: actionText[item.action] } : {}),
});

export async function driveReplies(thread, credential, fetchImpl = fetch) {
  const token = credential?.provider ? undefined : await driveAccessToken(credential, fetchImpl);
  const query = new URLSearchParams({ includeDeleted: 'false', fields: commentFields });
  const response = await providerFetch(credential, fetchImpl)(`${driveApi}/${encodeURIComponent(thread.fileId)}/comments/${encodeURIComponent(thread.threadId)}?${query}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(30 * 1000),
  });
  if (!response.ok) {
    throw await answerError('Google', response);
  }
  const comment = await response.json();
  return [comment, ...(comment.replies ?? [])].filter(item => !item.deleted).map(asReply);
}
