import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SseParser } from '../src/llm/sse';
import { ChatCompletionAccumulator, visibleStreamText } from '../src/llm/openaiStream';
import { extractResearch, joinTextBlocks } from '../src/llm/anthropicBlocks';

test('SSE events survive arbitrary chunk boundaries and CRLF', () => {
  const parser = new SseParser();
  const events = [
    ...parser.push('event: a\r'),
    ...parser.push('\ndata: {"x"'),
    ...parser.push(':1}\r\n\r\ndata: one\ndata: two\n'),
    ...parser.push('\n: comment\n\n'),
    ...parser.push('data: [DONE]'),
    ...parser.end(),
  ];
  assert.deepEqual(events, [
    { event: 'a', data: '{"x":1}' },
    { event: 'message', data: 'one\ntwo' },
    { event: 'message', data: '[DONE]' },
  ]);
});

test('streamed tool call fragments are assembled in index order', () => {
  const acc = new ChatCompletionAccumulator();
  const first = acc.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: 'b', function: { name: 'add_comment', arguments: '{"q' } }] } }] });
  assert.equal(first.toolStarted, 'add_comment');
  acc.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'read_note', arguments: '{}' } }] } }] });
  acc.push({ choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: '":1}' } }] }, finish_reason: 'tool_calls' }] });
  acc.push({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 }, timings: { prompt_ms: 12 } });
  assert.deepEqual(acc.toolCalls().map((c) => [c.id, c.name, c.arguments]), [
    ['a', 'read_note', '{}'],
    ['b', 'add_comment', '{"q":1}'],
  ]);
  assert.equal(acc.finishReason, 'tool_calls');
  assert.equal(acc.serverUsage().prefillMs, 12);
});

test('reasoning chunks are flagged but not shown', () => {
  const acc = new ChatCompletionAccumulator();
  assert.equal(acc.push({ choices: [{ delta: { reasoning_content: 'hmm' } }] }).thinking, true);
  assert.equal(acc.content, '');
});

test('visible stream text hides think sections and open tool blocks', () => {
  assert.equal(visibleStreamText('<think>plan</think>Hello', false), 'Hello');
  assert.equal(visibleStreamText('Hello <think>still thin', false), 'Hello ');
  assert.equal(visibleStreamText('reasoning</think>Answer', false), 'Answer');
  assert.equal(visibleStreamText('Text\n```tool\n{"name":', true), 'Text\n');
});

test('Anthropic text blocks and research are extracted', () => {
  const content = [
    { type: 'text', text: 'Before ' },
    { type: 'text', text: 'cited.' },
    { type: 'server_tool_use', id: 's1', name: 'web_search', input: { query: 'obsidian api' } },
    { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', title: 'Docs', url: 'https://docs.obsidian.md' }, { type: 'web_search_result', title: 'Bad', url: 'javascript:alert(1)' }] },
    { type: 'server_tool_use', id: 's2', name: 'web_fetch', input: { url: 'https://x.example' } },
    { type: 'web_fetch_tool_result', tool_use_id: 's2', content: { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' } },
    { type: 'text', text: 'After.' },
  ];
  assert.equal(joinTextBlocks(content), 'Before cited.\n\nAfter.');
  assert.deepEqual(extractResearch(content), [
    { kind: 'search', query: 'obsidian api', results: [{ title: 'Docs', url: 'https://docs.obsidian.md' }] },
    { kind: 'fetch', url: 'https://x.example', results: [], error: 'url_not_accessible' },
  ]);
});
