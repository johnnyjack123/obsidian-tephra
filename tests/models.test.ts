import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  changesRecents,
  estimateCost,
  parseAnthropicModels,
  parseOpenAiModels,
  rememberModel,
  searchModels,
  splitModelName,
  summarizeCost,
  type ModelInfo,
  type RecentModel,
} from '../src/core/models';
import { compactCatalog, lookupModel } from '../src/core/modelCatalog';
import { ChatCompletionAccumulator } from '../src/llm/openaiStream';
import type { CallStats } from '../src/types';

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

function model(id: string, partial: Partial<ModelInfo> = {}): ModelInfo {
  return { id, name: splitModelName(id).name, vendor: null, context: null, prices: null, tools: true, created: null, ...partial };
}

test('model names lose their vendor prefix; bare ids are shortened', () => {
  assert.deepEqual(splitModelName('anthropic/claude-sonnet-5-5', 'Anthropic: Claude Sonnet 5.5'), { vendor: 'Anthropic', name: 'Claude Sonnet 5.5' });
  assert.deepEqual(splitModelName('openai/gpt-5.5', 'GPT-5.5'), { vendor: 'openai', name: 'GPT-5.5' });
  assert.deepEqual(splitModelName('models/Qwen3-32B-Q4_K_M.gguf'), { vendor: 'models', name: 'Qwen3-32B-Q4_K_M' });
  assert.deepEqual(splitModelName('llama-9-8b'), { vendor: null, name: 'llama-9-8b' });
});

test('OpenRouter model lists give names, context, prices per million and tool support', () => {
  const models = parseOpenAiModels({
    data: [
      {
        id: 'anthropic/claude-sonnet-5-5',
        name: 'Anthropic: Claude Sonnet 5.5',
        created: 1_780_000_000,
        context_length: 1_000_000,
        pricing: { prompt: '0.000002', completion: '0.00001', input_cache_read: '0.0000001' },
        supported_parameters: ['tools', 'reasoning'],
      },
      { id: 'openrouter/auto', name: 'Auto Router', pricing: { prompt: '-1', completion: '-1' }, supported_parameters: ['tools'] },
      { id: 'some/chat-only', name: 'Chat only', top_provider: { context_length: 8192 }, supported_parameters: ['temperature'] },
      { id: 'anthropic/claude-sonnet-5-5', name: 'Duplicate' },
      { id: '' },
      'broken',
    ],
  });
  assert.equal(models.length, 3);
  const [sonnet, auto, chat] = models;
  assert.equal(sonnet.name, 'Claude Sonnet 5.5');
  assert.equal(sonnet.vendor, 'Anthropic');
  assert.equal(sonnet.context, 1_000_000);
  assert.deepEqual(sonnet.prices, { input: 2, output: 10, cacheRead: 0.1, cacheWrite: null });
  assert.equal(sonnet.tools, true);
  assert.equal(sonnet.created, 1_780_000_000_000);
  assert.equal(auto.prices, null, 'routers with variable prices have no list price');
  assert.equal(chat.context, 8192);
  assert.equal(chat.tools, false);
});

test('bare model lists of local servers work too', () => {
  const models = parseOpenAiModels({ object: 'list', data: [{ id: 'qwen3-32b', object: 'model', owned_by: 'llamacpp', meta: { n_ctx_train: 32_768 } }] });
  assert.equal(models[0].name, 'qwen3-32b');
  assert.equal(models[0].context, 32_768);
  assert.equal(models[0].tools, null);
  assert.equal(models[0].prices, null);
  assert.deepEqual(parseOpenAiModels(null), []);
});

test('Anthropic model lists skip retired models', () => {
  const models = parseAnthropicModels([
    { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', created_at: '2026-10-01T00:00:00Z', max_input_tokens: 1_000_000 },
    { id: 'claude-old', display_name: 'Old', lifecycle: 'retired' },
    { display_name: 'no id' },
  ]);
  assert.equal(models.length, 1);
  assert.equal(models[0].name, 'Claude Opus 5.5');
  assert.equal(models[0].context, 1_000_000);
  assert.equal(models[0].created, Date.parse('2026-10-01T00:00:00Z'));
  assert.equal(models[0].tools, true);
});

test('recently used models: newest first, no duplicates, limited', () => {
  const entry = (model: string, usedAt: number, profileId = 'p1'): RecentModel => ({ profileId, model, name: model, usedAt });
  let list: RecentModel[] = [];
  list = rememberModel(list, entry('a', 1));
  list = rememberModel(list, entry('b', 2));
  list = rememberModel(list, entry('a', 3));
  list = rememberModel(list, entry('a', 4, 'p2'));
  assert.deepEqual(list.map((item) => `${item.profileId}:${item.model}`), ['p2:a', 'p1:a', 'p1:b']);
  assert.equal(rememberModel(list, entry('c', 5), 2).length, 2);
  assert.equal(changesRecents(list, entry('a', 9, 'p2')), false, 'using the newest again changes nothing visible');
  assert.equal(changesRecents(list, entry('b', 9)), true);
  assert.equal(changesRecents([], entry('b', 9)), true);
});

test('model search: recents first without a query, exact and prefix matches first with one', () => {
  const models = [
    model('openai/gpt-5.5', { name: 'GPT-5.5', vendor: 'OpenAI', created: 3 }),
    model('openai/gpt-5.5-mini', { name: 'GPT-5.5 Mini', vendor: 'OpenAI', created: 4 }),
    model('anthropic/claude-sonnet-5-5', { name: 'Claude Sonnet 5.5', vendor: 'Anthropic', created: 2 }),
    model('meta/llama-9', { name: 'Llama 9', vendor: 'Meta', created: 1 }),
  ];
  assert.deepEqual(searchModels(models, '', ['meta/llama-9']).map((m) => m.id), ['meta/llama-9', 'openai/gpt-5.5-mini', 'openai/gpt-5.5', 'anthropic/claude-sonnet-5-5']);
  assert.deepEqual(searchModels(models, 'gpt-5.5').map((m) => m.id), ['openai/gpt-5.5', 'openai/gpt-5.5-mini']);
  assert.deepEqual(searchModels(models, 'anthropic sonnet').map((m) => m.id), ['anthropic/claude-sonnet-5-5']);
  assert.deepEqual(searchModels(models, 'nothing'), []);
});

test('estimated prices count cached, written, fresh and generated tokens separately', () => {
  const prices = { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 };
  const cost = estimateCost({ inputTokens: 1_000_000, cachedTokens: 500_000, cacheWriteTokens: 100_000, outputTokens: 100_000 }, prices);
  // 400k fresh × 2 + 500k cached × 0.2 + 100k written × 2.5 + 100k output × 10, per million
  assert.ok(cost !== null && Math.abs(cost - (0.8 + 0.1 + 0.25 + 1)) < 1e-9);
  const noCachePrices = estimateCost({ inputTokens: 1000, cachedTokens: 1000, cacheWriteTokens: null, outputTokens: 0 }, { input: 1, output: 1, cacheRead: null, cacheWrite: null });
  assert.ok(noCachePrices !== null && Math.abs(noCachePrices - 0.001) < 1e-12);
  assert.equal(estimateCost({ inputTokens: null, cachedTokens: null, cacheWriteTokens: null, outputTokens: null }, prices), null);
});

test('the chat cost adds up priced calls and keeps the latest provider', () => {
  const summary = summarizeCost([
    call({ cost: 0.01, provider: 'Anthropic' }),
    call({ cost: 0.002, costEstimated: true }),
    call({ cost: null, provider: 'Google' }),
    call({}),
  ]);
  assert.ok(Math.abs(summary.total - 0.012) < 1e-12);
  assert.equal(summary.priced, 2);
  assert.equal(summary.estimated, true);
  assert.equal(summary.lastProvider, 'Google');
  assert.deepEqual(summarizeCost([]), { total: 0, priced: 0, estimated: false, lastProvider: null });
});

test('the stream accumulator keeps provider, model, id and the reported price', () => {
  const acc = new ChatCompletionAccumulator();
  acc.push({ id: 'gen-123', provider: 'Google', model: 'anthropic/claude-sonnet-5-5', choices: [{ index: 0, delta: { content: 'Hi' } }] });
  acc.push({ id: 'gen-123', choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.00042 } });
  assert.equal(acc.provider, 'Google');
  assert.equal(acc.model, 'anthropic/claude-sonnet-5-5');
  assert.equal(acc.id, 'gen-123');
  assert.equal(acc.serverUsage().cost, 0.00042);
});

test('the model catalog keeps list prices from models.dev', () => {
  const catalog = compactCatalog({
    openai: { id: 'openai', models: { 'gpt-5.5': { limit: { context: 400_000 }, cost: { input: 1.25, output: 10, cache_read: 0.125 } } } },
  });
  assert.deepEqual(lookupModel(catalog, 'https://api.openai.com/v1', 'gpt-5.5')?.prices, { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: null });
});
