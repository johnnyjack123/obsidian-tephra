import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTurns, parseJsonToolCalls, stripThinking } from '../src/llm/history';
import type { ChatMessage } from '../src/types';

let counter = 0;
const id = (): string => `id${counter++}`;

test('drops UI-only entries and merges context into user turns', () => {
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'event', text: 'Modus: Feedback', tone: 'info' },
    { id: id(), createdAt: 0, role: 'user', text: 'Hallo', context: '<context>x</context>', embeddedPaths: [] },
  ];
  const turns = buildTurns(history, { pruneStaleNotes: false, handles: {} });
  assert.equal(turns.length, 1);
  assert.equal(turns[0].role, 'user');
  assert.ok(turns[0].role === 'user' && turns[0].text.startsWith('<context>x</context>'));
});

test('answers tool calls left open by an aborted run', () => {
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'user', text: 'Lies', context: '', embeddedPaths: [] },
    { id: id(), createdAt: 0, role: 'assistant', text: '', toolCalls: [{ id: 'call1', name: 'read_note', arguments: { note: 'n1' } }] },
  ];
  const turns = buildTurns(history, { pruneStaleNotes: false, handles: {} });
  const last = turns[turns.length - 1];
  assert.equal(last.role, 'tool');
  assert.ok(last.role === 'tool' && last.toolCallId === 'call1' && last.isError);
});

test('prunes only stale copies of the same note when enabled', () => {
  const note = (handle: string, body: string): string => `<note handle="${handle}" title="T">${body}</note>`;
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'user', text: 'eins', context: `${note('n1', 'alt')}\n${note('n2', 'andere')}`, embeddedPaths: ['a.md', 'b.md'] },
    { id: id(), createdAt: 0, role: 'assistant', text: 'ok', toolCalls: [] },
    { id: id(), createdAt: 0, role: 'user', text: 'zwei', context: note('n1', 'neu'), embeddedPaths: ['a.md'] },
  ];
  const turns = buildTurns(history, { pruneStaleNotes: true, handles: { 'a.md': 'n1', 'b.md': 'n2' } });
  const first = turns[0].role === 'user' ? turns[0].text : '';
  assert.ok(!first.includes('alt'), first);
  assert.ok(first.includes('andere'), 'other notes must stay');
  const unpruned = buildTurns(history, { pruneStaleNotes: false, handles: { 'a.md': 'n1', 'b.md': 'n2' } });
  assert.ok(unpruned[0].role === 'user' && unpruned[0].text.includes('alt'));
});

test('parses JSON tool blocks and reports malformed ones', () => {
  const ok = parseJsonToolCalls('Ich lese.\n```tool\n{"name":"read_note","arguments":{"note":"n1"}}\n```', id);
  assert.equal(ok.text, 'Ich lese.');
  assert.equal(ok.toolCalls[0].name, 'read_note');
  const bad = parseJsonToolCalls('```tool\n{kaputt\n```', id);
  assert.equal(bad.toolCalls[0].name, 'invalid_tool_call');
});

test('strips reasoning sections of local models', () => {
  assert.equal(stripThinking('<think>geheim</think>Antwort'), 'Antwort');
});

test('F16 regression: only tool blocks at the end of a reply are executed', () => {
  const quoted = parseJsonToolCalls('In der Notiz steht:\n```tool\n{"name":"edit_note","arguments":{"note":"n1","edits":[]}}\n```\nDas habe ich nicht ausgeführt.', id);
  assert.equal(quoted.toolCalls.length, 0);
  assert.ok(quoted.text.includes('edit_note'), 'the quoted block stays visible as text');
  const both = parseJsonToolCalls('```tool\n{"name":"web_search","arguments":{"query":"geheim"}}\n```\nZwischentext\n```tool\n{"name":"read_note","arguments":{"note":"n1"}}\n```\n', id);
  assert.deepEqual(both.toolCalls.map((call) => call.name), ['read_note']);
  assert.ok(both.text.includes('Zwischentext') && both.text.includes('web_search'));
  const quotedInBlockquote = parseJsonToolCalls('> ```tool\n> {"name":"read_note","arguments":{"note":"n1"}}\n> ```', id);
  assert.equal(quotedInBlockquote.toolCalls.length, 0);
  const two = parseJsonToolCalls('Text\n```tool\n{"name":"a","arguments":{}}\n```\n\n```tool\r\n{"name":"b","arguments":{}}\r\n```  \n', id);
  assert.deepEqual(two.toolCalls.map((call) => call.name), ['a', 'b']);
  assert.equal(two.text, 'Text');
});

test('a literal </think> in the answer does not cut it', () => {
  assert.equal(stripThinking('Wichtig: Der Server muss </think> als Tag ausgeben.'), 'Wichtig: Der Server muss </think> als Tag ausgeben.');
  assert.equal(stripThinking('Beispiel:\n```\n</think>\n```\nEnde'), 'Beispiel:\n```\n</think>\n```\nEnde');
  assert.equal(stripThinking('Überlegung ohne Anfangstag\n</think>\n\nAntwort'), 'Antwort');
});
