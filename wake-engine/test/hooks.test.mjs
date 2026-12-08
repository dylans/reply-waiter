import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { addPromptContext, promptContext, readHookInput, sessionScope, touchedItems, wakeSession } from '../index.mjs';

const engineDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const transcriptLine = (name, input) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: `t-${name}`, name, input }] } });

test('scope collects the items a session touched from its transcript', () => {
  const transcript = [
    transcriptLine('mcp__docs__UpdatePage', { documentId: 'doc-1' }),
    transcriptLine('mcp__docs__GetPage', { documentId: 'doc-2' }),
    transcriptLine('mcp__other__Thing', { documentId: 'doc-3' }),
    '{not json',
    JSON.stringify({ type: 'user', message: { content: 'plain text' } }),
  ].join('\n');
  const pick = use => (/docs/.test(use.name) ? use.input.documentId : null);
  assert.deepEqual([...touchedItems(transcript, pick)], ['doc-1', 'doc-2']);
  assert.deepEqual([...touchedItems(transcript, use => [use.input.documentId, null], { lineHint: 'doc-3' })], ['doc-3']);
});

test('scope reads the transcript file and gives an empty set when it is missing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-engine-'));
  const file = path.join(dir, 'session.jsonl');
  fs.writeFileSync(file, transcriptLine('mcp__docs__UpdatePage', { documentId: 'doc-9' }));
  assert.deepEqual([...sessionScope(file, use => use.input.documentId)], ['doc-9']);
  assert.deepEqual([...sessionScope(path.join(dir, 'missing.jsonl'), use => use.input.documentId)], []);
  assert.deepEqual([...sessionScope(undefined, use => use.input.documentId)], []);
});

test('hook input parses what Claude Code sends and falls back to an empty object', () => {
  assert.deepEqual(readHookInput(() => '{"session_id":"s1"}'), { session_id: 's1' });
  assert.deepEqual(readHookInput(() => ''), {});
  assert.deepEqual(readHookInput(() => 'not json'), {});
  assert.deepEqual(readHookInput(() => 'null'), {});
  assert.deepEqual(
    readHookInput(() => {
      throw new Error('no stdin');
    }),
    {},
  );
});

test('a wake writes the message to stderr and exits 2, which asyncRewake turns into a new turn', () => {
  const written = [];
  const codes = [];
  wakeSession('Linear: Dana replied', { stderr: { write: text => written.push(text) }, exit: code => codes.push(code) });
  assert.deepEqual(written, ['Linear: Dana replied\n']);
  assert.deepEqual(codes, [2]);
});

test('prompt context is the UserPromptSubmit additionalContext shape', () => {
  assert.deepEqual(JSON.parse(promptContext('Two tasks elsewhere')), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Two tasks elsewhere' },
  });
  const written = [];
  addPromptContext('hello', { write: text => written.push(text) });
  assert.equal(JSON.parse(written[0]).hookSpecificOutput.additionalContext, 'hello');
});

test('the engine imports only its own files and node: builtins', () => {
  const sources = fs.readdirSync(engineDir).filter(name => name.endsWith('.mjs'));
  assert.ok(sources.length >= 8);
  for (const name of sources) {
    const source = fs.readFileSync(path.join(engineDir, name), 'utf8');
    for (const [, specifier] of source.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)) {
      const local = /^\.\/[\w.-]+\.mjs$/.test(specifier) && fs.existsSync(path.join(engineDir, specifier));
      assert.ok(local || specifier.startsWith('node:'), `${name} imports ${specifier}`);
    }
  }
});
