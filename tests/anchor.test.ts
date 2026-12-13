import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnchor, resolveAnchor } from '../src/core/anchor';

const BASE = [
  '# Projektplan',
  '',
  'Der schnelle braune Fuchs springt über den faulen Hund. Das ist der erste Absatz.',
  '',
  'Im zweiten Absatz geht es um die Budgetplanung für das kommende Quartal.',
  '',
  'Der dritte Absatz beschreibt Risiken und offene Fragen zum Zeitplan.',
].join('\n');

function anchorOn(doc: string, quote: string, occurrence = 0) {
  let from = -1;
  for (let i = 0; i <= occurrence; i++) {
    from = doc.indexOf(quote, from + 1);
  }
  assert.ok(from >= 0, `quote not found: ${quote}`);
  return createAnchor(doc, from, from + quote.length);
}

test('finds the quote again after text was inserted before it', () => {
  const anchor = anchorOn(BASE, 'Budgetplanung');
  const edited = `Neue Einleitung mit vielen zusätzlichen Wörtern.\n\n${BASE}`;
  const range = resolveAnchor(edited, anchor);
  assert.ok(range);
  assert.equal(edited.slice(range.from, range.to), 'Budgetplanung');
});

test('picks the right occurrence among duplicates by context', () => {
  const doc = 'Einleitung: TODO prüfen.\n\nHauptteil: TODO prüfen.\n\nSchluss: TODO prüfen.';
  const anchor = anchorOn(doc, 'TODO prüfen', 1);
  const edited = `Vorwort.\n\n${doc}`;
  const range = resolveAnchor(edited, anchor);
  assert.ok(range);
  assert.equal(edited.slice(range.from - 'Hauptteil: '.length, range.from), 'Hauptteil: ');
});

test('follows a paragraph that was moved to the end', () => {
  const anchor = anchorOn(BASE, 'Budgetplanung für das kommende Quartal');
  const lines = BASE.split('\n');
  const moved = [lines[0], lines[1], lines[2], lines[3], lines[6], '', lines[4]].join('\n');
  const range = resolveAnchor(moved, anchor);
  assert.ok(range);
  assert.equal(moved.slice(range.from, range.to), 'Budgetplanung für das kommende Quartal');
});

test('re-anchors fuzzily when the quoted text itself was slightly edited', () => {
  const quote = 'Der schnelle braune Fuchs springt über den faulen Hund.';
  const anchor = anchorOn(BASE, quote);
  const edited = BASE.replace('springt über', 'hüpft über');
  const range = resolveAnchor(edited, anchor);
  assert.ok(range, 'expected a fuzzy match');
  const start = edited.indexOf('Der schnelle');
  const end = edited.indexOf('Hund.') + 'Hund.'.length;
  assert.ok(range.from < end && range.to > start, 'range must overlap the edited sentence');
});

test('returns null (orphaned) when the passage is gone instead of guessing', () => {
  const anchor = anchorOn(BASE, 'Risiken und offene Fragen zum Zeitplan');
  const rewritten = '# Völlig anderer Inhalt\n\nHier steht jetzt etwas ganz anderes über Gartenarbeit und Tomaten.';
  assert.equal(resolveAnchor(rewritten, anchor), null);
});

test('keeps a point anchor (ping between words) in place', () => {
  const pos = BASE.indexOf('Das ist');
  const anchor = createAnchor(BASE, pos, pos);
  const edited = `Zusatz.\n${BASE}`;
  const range = resolveAnchor(edited, anchor);
  assert.ok(range);
  assert.equal(range.from, edited.indexOf('Das ist'));
  assert.equal(range.to, range.from);
});
