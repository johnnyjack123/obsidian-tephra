import assert from 'node:assert/strict';
import { test } from 'node:test';
import { de } from '../src/i18n/de';
import { en } from '../src/i18n/en';
import { formatDuration, formatTokens, setLanguage, t, tCount } from '../src/i18n';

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

test('counts use the singular for exactly one', () => {
  setLanguage('de');
  assert.equal(tCount('cards.count.cards', 1), '1 Karte');
  assert.equal(tCount('cards.count.cards', 0), '0 Karten');
  assert.equal(tCount('cards.count.cards', 1200), '1.200 Karten');
  assert.equal(tCount('cards.set.delete.text', 1, { set: 'Zellen' }).startsWith('„Zellen“ und seine einzige Karte'), true);
  assert.equal(tCount('cards.count.sets', 2), '2 Lernsets');
  setLanguage('en');
  assert.equal(tCount('cards.count.sets', 1), '1 study set');
  assert.equal(tCount('cards.done.perfect', 3), 'You knew all 3 cards right away.');
  assert.equal(tCount('cards.study.progressAria', 1), t('cards.study.progressAria'), 'a key without singular stays as it is');
});
