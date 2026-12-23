import '../scripts/isolate-credentials.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { calendarReplies, firstReply, gmailReplies, postedComment, wakeMessage } from '../reply-waiter.mjs';
import { consentUrl } from '../google-sign-in.mjs';

const credential = JSON.stringify({ client_id: 'id', client_secret: 'secret', refresh_token: 'refresh' });

const google = body => async url => ({
  ok: true,
  json: async () => (String(url).startsWith('https://oauth2.googleapis.com') ? { access_token: 'access' } : body),
});

test('an email the agent sends through a Gmail tool starts watching its thread', () => {
  const thread = postedComment({
    tool_name: 'mcp__claude_ai_Gmail__send_email',
    tool_input: { to: 'a@example.com' },
    tool_response: { content: [{ type: 'text', text: JSON.stringify({ id: 'm1', threadId: 't1', labelIds: ['SENT'] }) }] },
  });

  assert.equal(thread.service, 'gmail');
  assert.equal(thread.threadId, 't1');
  assert.equal(thread.commentId, 'm1');
});

test('Gmail drafts and searches start nothing', () => {
  const response = { id: 'm1', threadId: 't1' };
  assert.equal(postedComment({ tool_name: 'mcp__claude_ai_Gmail__create_draft', tool_input: {}, tool_response: response }), null);
  assert.equal(postedComment({ tool_name: 'mcp__claude_ai_Gmail__search_threads', tool_input: {}, tool_response: response }), null);
});

test('a Gmail reply from someone else wakes the session, the agent\'s own message does not', async () => {
  const thread = { service: 'gmail', threadId: 't1', postedAt: '2026-12-05T05:00:00Z' };
  const replies = await gmailReplies(
    thread,
    credential,
    google({
      messages: [
        { id: 'm1', internalDate: String(Date.parse('2026-12-05T05:00:01Z')), snippet: 'Can we meet?', payload: { headers: [{ name: 'From', value: 'Dylan' }] } },
        { id: 'm2', internalDate: String(Date.parse('2026-12-05T05:20:00Z')), snippet: 'Tuesday works', payload: { headers: [{ name: 'From', value: 'Alex <m@example.com>' }] } },
      ],
    }),
  );

  const reply = firstReply(replies, thread, ['m1']);
  assert.equal(reply.author, 'Alex <m@example.com>');
  assert.match(wakeMessage(thread, reply), /^Gmail: Alex/);
});

test('an invite with guests starts watching RSVPs; an event with no guests does not', () => {
  const invite = postedComment({
    tool_name: 'mcp__claude_ai_Google_Calendar__create_event',
    tool_input: { summary: 'Review', attendees: [{ email: 'b@example.com' }], startTime: 'x', endTime: 'y' },
    tool_response: { id: 'e1', summary: 'Review', htmlLink: 'https://calendar.google.com/event?eid=e1' },
  });
  assert.equal(invite.service, 'calendar');
  assert.equal(invite.calendarId, 'primary');

  const solo = postedComment({
    tool_name: 'mcp__claude_ai_Google_Calendar__create_event',
    tool_input: { summary: 'Focus', startTime: 'x', endTime: 'y' },
    tool_response: { id: 'e2', summary: 'Focus' },
  });
  assert.equal(solo, null);
});

test('a guest\'s RSVP wakes the session; the organizer and guests who have not answered do not', async () => {
  const thread = { service: 'calendar', threadId: 'e1', calendarId: 'primary', postedAt: '2026-12-05T05:00:00Z', where: 'Review' };
  const replies = await calendarReplies(
    thread,
    credential,
    google({
      updated: '2026-12-05T06:00:00Z',
      attendees: [
        { email: 'me@example.com', self: true, organizer: true, responseStatus: 'accepted' },
        { email: 'a@example.com', responseStatus: 'needsAction' },
        { email: 'b@example.com', displayName: 'Sam', responseStatus: 'declined', comment: 'Out that day' },
      ],
    }),
  );

  assert.equal(replies.length, 1);
  const reply = firstReply(replies, thread, ['e1']);
  assert.equal(wakeMessage(thread, reply).split('\n')[0], 'Google Calendar: Sam answered your invite on Review:');
  assert.equal(reply.body, 'declined: Out that day');
});

test('the consent link asks for offline, read-only Gmail metadata and Calendar access', () => {
  const url = new URL(consentUrl({ client_id: 'id', client_secret: 's' }, 'http://127.0.0.1:5000', { state: 's', challenge: 'c' }));
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.match(url.searchParams.get('scope'), /gmail\.metadata/);
  assert.match(url.searchParams.get('scope'), /calendar\.events\.readonly/);
});
