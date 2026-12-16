import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildStats } from '../src/llm/types';
import { readUsage } from '../src/llm/openaiStream';
import { statsByAnswer, summarizeStats } from '../src/core/stats';
import type { CallStats, ChatMessage } from '../src/types';

function call(partial: Partial<CallStats>): CallStats {
  return {
    inputTokens: null,
    cachedTokens: null,
    cacheWriteTokens: null,
    outputTokens: null,
    prefillMs: null,
    prefillSource: null,
    generationMs: null,
    tokensPerSecond: null,
    durationMs: 0,
    streamed: true,
    ...partial,
  };
}

test('server timings win over measured ones', () => {
  const stats = buildStats({
    startedAt: 0,
    firstTokenAt: 900,
    endedAt: 3000,
    inputTokens: 1000,
    cachedTokens: 800,
    outputTokens: 100,
    serverPrefillMs: 450.4,
    serverGenerationMs: 2000,
    serverTokensPerSecond: 50,
    streamed: true,
  });
  assert.equal(stats.prefillMs, 450);
  assert.equal(stats.prefillSource, 'server');
  assert.equal(stats.tokensPerSecond, 50);
  assert.equal(stats.durationMs, 3000);
});

test('without server timings the time to first token stands in for prefill', () => {
  const stats = buildStats({ startedAt: 0, firstTokenAt: 1200, endedAt: 3200, inputTokens: 10, cachedTokens: null, outputTokens: 101, streamed: true });
  assert.equal(stats.prefillMs, 1200);
  assert.equal(stats.prefillSource, 'ttft');
  assert.equal(stats.tokensPerSecond, 50.5);
});

test('buffered calls report no speed or prefill', () => {
  const stats = buildStats({ startedAt: 0, firstTokenAt: null, endedAt: 500, inputTokens: 10, cachedTokens: null, outputTokens: 20, streamed: false });
  assert.equal(stats.prefillMs, null);
  assert.equal(stats.tokensPerSecond, null);
});

test('llama.cpp timings fill in missing usage fields', () => {
  const usage = readUsage(null, { prompt_n: 200, cache_n: 1800, prompt_ms: 300, predicted_n: 64, predicted_ms: 1000, predicted_per_second: 64 });
  assert.deepEqual(usage, { inputTokens: 2000, cachedTokens: 1800, outputTokens: 64, prefillMs: 300, generationMs: 1000, tokensPerSecond: 64, cost: null });
  const openai = readUsage({ prompt_tokens: 500, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 400 } }, null);
  assert.equal(openai.cachedTokens, 400);
  assert.equal(openai.inputTokens, 500);
});

test('summary weights speed by generation time and sums prefill', () => {
  const summary = summarizeStats([
    call({ inputTokens: 1000, cachedTokens: 0, outputTokens: 10, generationMs: 1000, prefillMs: 800, durationMs: 2000 }),
    call({ inputTokens: 1100, cachedTokens: 1000, outputTokens: 290, generationMs: 5000, prefillMs: 100, durationMs: 5200 }),
  ]);
  assert.equal(summary.tokensPerSecond, 50);
  assert.equal(summary.prefillMs, 900);
  assert.equal(summary.cacheRatio, 1000 / 2100);
  assert.equal(summary.durationMs, 7200);
});

test('tool-only turns count towards the next visible answer', () => {
  const a = call({ outputTokens: 5 });
  const b = call({ outputTokens: 50 });
  const messages = [
    { id: 'u1', createdAt: 0, role: 'user', text: 'hi' },
    { id: 'a1', createdAt: 0, role: 'assistant', text: '', toolCalls: [], stats: a },
    { id: 'a2', createdAt: 0, role: 'assistant', text: 'Answer', toolCalls: [], stats: b },
  ] as unknown as ChatMessage[];
  assert.deepEqual(statsByAnswer(messages).get('a2'), [a, b]);
});
