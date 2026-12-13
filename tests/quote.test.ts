import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findQuote } from '../src/core/quote';

test('finds a unique exact quote', () => {
  const doc = 'Alpha beta gamma.';
  const match = findQuote(doc, 'beta');
  assert.deepEqual(match, { ok: true, from: 6, to: 10, tolerant: false });
});

test('rejects ambiguous quotes instead of guessing', () => {
  const match = findQuote('eins zwei eins', 'eins');
  assert.equal(match.ok, false);
  if (!match.ok) {
    assert.equal(match.reason, 'ambiguous');
    assert.equal(match.count, 2);
  }
});

test('tolerates typographic quotes and line breaks', () => {
  const doc = 'Er sagte „Hallo\nWelt“ und ging.';
  const match = findQuote(doc, 'sagte "Hallo Welt" und');
  assert.equal(match.ok, true);
  if (match.ok) {
    assert.equal(match.tolerant, true);
    assert.equal(doc.slice(match.from, match.to), 'sagte „Hallo\nWelt“ und');
  }
});

test('rejects empty and missing quotes', () => {
  const empty = findQuote('Text', '   ');
  assert.equal(empty.ok, false);
  const missing = findQuote('Text', 'nicht da');
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.reason, 'not-found');
  }
});
