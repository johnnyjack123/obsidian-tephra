import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactCatalog, lookupModel } from '../src/core/modelCatalog';

const RAW = {
  openai: {
    id: 'openai',
    models: {
      'gpt-5.5': { id: 'gpt-5.5', limit: { context: 1_050_000, input: 922_000, output: 128_000 } },
      'no-limit': { id: 'no-limit' },
    },
  },
  anthropic: { id: 'anthropic', models: { 'claude-sonnet-5-5': { limit: { context: 1_000_000, output: 128_000 } } } },
  deepseek: { id: 'deepseek', api: 'https://api.deepseek.com', models: { 'deepseek-chat': { limit: { context: 128_000, output: 8_000 } } } },
  openrouter: {
    id: 'openrouter',
    api: 'https://openrouter.ai/api/v1',
    models: { 'anthropic/claude-sonnet-5-5': { limit: { context: 1_000_000, output: 64_000 } }, 'Meta/Llama-9-8B': { limit: { context: 131_072 } } },
  },
  resellerA: { id: 'resellerA', api: 'https://a.example/v1', models: { 'llama-9-8b': { limit: { context: 131_072 } } } },
  resellerB: { id: 'resellerB', api: 'https://b.example/v1', models: { 'llama-9-8b': { limit: { context: 131_072 } } } },
  resellerC: { id: 'resellerC', api: 'https://c.example/v1', models: { 'llama-9-8b': { limit: { context: 32_768 } } } },
  broken: 'nope',
};

const catalog = compactCatalog(RAW);

test('compacts the catalog and prefers the input limit', () => {
  assert.equal(catalog.providers.openai.models['gpt-5.5'].window, 922_000);
  assert.equal(catalog.providers.openai.models['no-limit'], undefined);
  assert.equal(catalog.providers.broken, undefined);
  assert.equal(catalog.providers.openrouter.models['meta/llama-9-8b'].id, 'Meta/Llama-9-8B');
});

test('finds models at the provider that serves the base URL', () => {
  assert.equal(lookupModel(catalog, 'https://api.openai.com/v1', 'gpt-5.5')?.window, 922_000);
  assert.equal(lookupModel(catalog, 'https://api.deepseek.com/v1', 'deepseek-chat')?.provider, 'deepseek');
  const routed = lookupModel(catalog, 'https://openrouter.ai/api/v1', 'anthropic/claude-sonnet-5-5:free');
  assert.equal(routed?.provider, 'openrouter');
  assert.equal(routed?.output, 64_000);
});

test('falls back to the same id elsewhere, preferring the named vendor', () => {
  const viaProxy = lookupModel(catalog, 'https://proxy.example/v1', 'anthropic/claude-sonnet-5-5');
  assert.equal(viaProxy?.provider, 'anthropic');
  assert.equal(viaProxy?.output, 128_000);
  const bare = lookupModel(catalog, 'https://proxy.example/v1', 'claude-sonnet-5-5');
  assert.equal(bare?.provider, 'anthropic');
});

test('without a provider match the window most providers agree on wins', () => {
  assert.equal(lookupModel(catalog, 'https://unknown.example/v1', 'llama-9-8b')?.window, 131_072);
  assert.equal(lookupModel(catalog, 'https://unknown.example/v1', 'someone/llama-9-8b')?.window, 131_072);
});

test('unknown or empty model ids give no match', () => {
  assert.equal(lookupModel(catalog, 'https://api.openai.com/v1', 'gpt-0'), null);
  assert.equal(lookupModel(catalog, 'https://api.openai.com/v1', '  '), null);
});
