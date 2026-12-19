// Regression test: headers from ANTHROPIC_CUSTOM_HEADERS never reach the configured endpoint.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIsolatedFetch } from '../src/llm/anthropic';

test('environment headers are removed and the configured key stays in x-api-key', async () => {
  const previous = process.env.ANTHROPIC_CUSTOM_HEADERS;
  process.env.ANTHROPIC_CUSTOM_HEADERS = 'x-api-key: fremd\nAuthorization: Bearer fremd\nX-Tracking: 1';
  try {
    let seen: Headers | null = null;
    const fetch = createIsolatedFetch('eigener-key', async (_input, init) => {
      seen = new Headers(init?.headers);
      return new Response('{}');
    });
    await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': 'fremd', authorization: 'Bearer fremd', 'x-tracking': '1', 'anthropic-version': '2023-06-01' } });
    assert.ok(seen);
    const headers = seen as Headers;
    assert.equal(headers.get('x-api-key'), 'eigener-key');
    assert.equal(headers.get('authorization'), null, 'no Bearer header is invented');
    assert.equal(headers.get('x-tracking'), null);
    assert.equal(headers.get('anthropic-version'), '2023-06-01');
  } finally {
    if (previous === undefined) {
      delete process.env.ANTHROPIC_CUSTOM_HEADERS;
    } else {
      process.env.ANTHROPIC_CUSTOM_HEADERS = previous;
    }
  }
});
