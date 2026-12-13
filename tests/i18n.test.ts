import assert from 'node:assert/strict';
import { test } from 'node:test';
import { de } from '../src/i18n/de';
import { en } from '../src/i18n/en';
import { formatDuration, formatTokens, setLanguage, t } from '../src/i18n';

test('both dictionaries have the same keys and placeholders', () => {
  assert.deepEqual(Object.keys(de).sort(), Object.keys(en).sort());
  const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
  for (const key of Object.keys(en) as (keyof typeof en)[]) {
    assert.deepEqual(placeholders(de[key]), placeholders(en[key]), key);
  }
});

test('language follows Obsidian and falls back to English', () => {
  setLanguage('de');
  assert.equal(t('mode.edit'), 'Bearbeiten');
  assert.equal(t('common.quoted', { text: 'x' }), '„x“');
  assert.equal(formatTokens(12345), '12k');
  assert.equal(formatDuration(2400), '2,4 s');
  setLanguage('fr');
  assert.equal(t('mode.edit'), 'Edit');
  setLanguage('en');
  assert.equal(formatTokens(1500), '1.5k');
  assert.equal(t('event.mode', { other: 'x' }), 'Mode: {mode}');
});
