import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONTINUE_AFTER_SUMMARY, lastSummaryIndex, looksLikeContextOverflow, slimHistory } from '../src/core/compaction';
import { buildTurns } from '../src/llm/history';
import type { ChatMessage, SummaryMessage } from '../src/types';

let counter = 0;
const id = (): string => `c${counter++}`;

function summary(text: string): SummaryMessage {
  return { id: id(), createdAt: 0, role: 'summary', text, replaced: 3, tokensBefore: 1000, trigger: 'auto' };
}

test('recognizes context overflow errors of common servers', () => {
  assert.ok(looksLikeContextOverflow('{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it","type":"exceed_context_size_error"}}'));
  assert.ok(looksLikeContextOverflow("This model's maximum context length is 8192 tokens. However, you requested 9000 tokens."));
  assert.ok(looksLikeContextOverflow('prompt is too long: 210000 tokens > 200000 maximum'));
  assert.ok(looksLikeContextOverflow('context_length_exceeded'));
  assert.ok(!looksLikeContextOverflow('Invalid API key'));
  assert.ok(!looksLikeContextOverflow('model not found'));
});

test('finds the latest summary', () => {
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'user', text: 'a', context: '', embeddedPaths: [] },
    summary('first'),
    { id: id(), createdAt: 0, role: 'user', text: 'b', context: '', embeddedPaths: [] },
    summary('second'),
  ];
  assert.equal(lastSummaryIndex(history), 3);
  assert.equal(lastSummaryIndex(history.slice(0, 1)), -1);
});

test('the model sees the summary instead of everything before it', () => {
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'user', text: 'old question', context: '<note handle="n1">old copy</note>', embeddedPaths: ['a.md'] },
    { id: id(), createdAt: 0, role: 'assistant', text: 'old answer', toolCalls: [] },
    summary('- The user works on the intro.'),
    { id: id(), createdAt: 0, role: 'user', text: 'new question', context: '<context>c</context>', embeddedPaths: [] },
  ];
  const turns = buildTurns(history, { pruneStaleNotes: false, handles: {} });
  assert.equal(turns.length, 1);
  const text = turns[0].role === 'user' ? turns[0].text : '';
  assert.ok(text.startsWith('<conversation_summary>'), text);
  assert.ok(text.includes('The user works on the intro.'));
  assert.ok(text.includes('new question'));
  assert.ok(!text.includes('old answer') && !text.includes('old copy'));
});

test('a summary in the middle of a task is followed by a request to continue', () => {
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'user', text: 'do it', context: '', embeddedPaths: [] },
    summary('- Halfway through.'),
  ];
  const turns = buildTurns(history, { pruneStaleNotes: false, handles: {} });
  assert.equal(turns.length, 1);
  assert.ok(turns[0].role === 'user' && turns[0].text.endsWith(CONTINUE_AFTER_SUMMARY));
});

test('a slim history drops note contents and raw blocks but keeps the originals', () => {
  const longPage = 'x'.repeat(5000);
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'user', text: 'q', context: 'before <note handle="n1" title="T">secret body</note> after', embeddedPaths: ['a.md'] },
    { id: id(), createdAt: 0, role: 'assistant', text: '', toolCalls: [], raw: { provider: 'anthropic', model: 'm', epoch: 0, content: [{ type: 'text', text: 'x' }] } },
    { id: id(), createdAt: 0, role: 'tool', toolCallId: 't1', name: 'read_note', content: '<note handle="n1" title="T">\nsecret body\n</note>', isError: false, embeddedPath: 'a.md', summary: '', icon: '' },
    { id: id(), createdAt: 0, role: 'tool', toolCallId: 't2', name: 'web_fetch', content: longPage, isError: false, summary: '', icon: '' },
  ];
  const slim = slimHistory(history);
  assert.ok(slim[0].role === 'user' && !slim[0].context.includes('secret body') && slim[0].context.includes('after'));
  assert.ok(slim[1].role === 'assistant' && slim[1].raw === undefined);
  assert.ok(slim[2].role === 'tool' && !slim[2].content.includes('secret body') && slim[2].content.startsWith('<note handle="n1"'));
  assert.ok(slim[3].role === 'tool' && slim[3].content.length < 2000);
  assert.ok(history[0].role === 'user' && history[0].context.includes('secret body'));
});

test('stale-copy pruning ignores outlines and single-section copies', () => {
  const history: ChatMessage[] = [
    { id: id(), createdAt: 0, role: 'user', text: 'eins', context: '<note handle="n1" title="T">full body</note>', embeddedPaths: ['a.md'] },
    { id: id(), createdAt: 0, role: 'assistant', text: '', toolCalls: [{ id: 'r1', name: 'read_note', arguments: { note: 'n1', section: '2' } }] },
    { id: id(), createdAt: 0, role: 'tool', toolCallId: 'r1', name: 'read_note', content: '<note handle="n1" title="T" section="2. B" chars="99" range="10-20">part</note>', isError: false, embeddedPath: 'a.md', summary: '', icon: '' },
    { id: id(), createdAt: 0, role: 'assistant', text: 'ok', toolCalls: [] },
  ];
  const turns = buildTurns(history, { pruneStaleNotes: true, handles: { 'a.md': 'n1' } });
  assert.ok(turns[0].role === 'user' && turns[0].text.includes('full body'));
});
