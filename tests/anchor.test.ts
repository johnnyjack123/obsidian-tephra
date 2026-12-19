import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnchor, locateStrict, mapRangeThroughHunks, resolveAnchor } from '../src/core/anchor';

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

test('locateStrict accepts the last known position only with matching surroundings', () => {
  const doc = 'Aufgabe A\nStatus: offen\n\nAufgabe B\nStatus: offen\n\nEnde der Liste.';
  const from = doc.indexOf('Status: offen');
  const anchor = createAnchor(doc, from, from + 13);
  assert.deepEqual(locateStrict(doc, anchor, 'Status: offen'), { from, to: from + 13 });
  // Text moved by an insertion before it: found again through its unique context.
  const shifted = `Neue erste Zeile.\n${doc}`;
  assert.deepEqual(locateStrict(shifted, anchor, 'Status: offen'), { from: from + 18, to: from + 31 });
});

test('locateStrict refuses another occurrence with different surroundings', () => {
  const doc = 'Aufgabe A\nStatus: erledigt\n\nAufgabe B\nStatus: in Arbeit\n\nNotizen.';
  const from = doc.indexOf('Status: erledigt');
  const anchor = createAnchor(doc, from, from + 16);
  const edited = 'Aufgabe A\nStatus: abgeschlossen\n\nAufgabe B\nStatus: erledigt\n\nNotizen.';
  assert.equal(locateStrict(edited, anchor, 'Status: erledigt'), null);
});

test('locateStrict refuses ambiguous places and handles insertion points', () => {
  const doc = 'xx Kontext vorher genau hier Kontext nachher yy';
  const at = doc.indexOf(' genau') ;
  const point = createAnchor(doc, at, at);
  assert.deepEqual(locateStrict(doc, point, ''), { from: at, to: at });
  const doubled = `${doc}\n${doc}`;
  assert.equal(locateStrict(doubled, { ...point, start: 5 }, ''), null, 'two equally good places: no guess');
  assert.equal(locateStrict('ganz anderer Text', point, ''), null);
});

test('locateStrict keeps start- and end-of-note anchors at the edges', () => {
  const doc = 'Titel\n\nText';
  const anchor = createAnchor(doc, 0, 5);
  assert.deepEqual(locateStrict(doc, anchor, 'Titel'), { from: 0, to: 5 });
  assert.equal(locateStrict(`Vorwort\n${doc}\nTitel\n\nText`, { ...anchor, start: 99 }, 'Titel'), null);
});

test('mapRangeThroughHunks shifts, keeps or gives up', () => {
  const hunks = [
    { from: 0, to: 3, newText: 'ABCDE' },
    { from: 20, to: 25, newText: '' },
  ];
  assert.deepEqual(mapRangeThroughHunks(5, 10, hunks), { from: 7, to: 12 });
  assert.deepEqual(mapRangeThroughHunks(3, 10, hunks), { from: 5, to: 12 }, 'a replacement ending at the start shifts');
  assert.deepEqual(mapRangeThroughHunks(10, 20, hunks), { from: 12, to: 22 }, 'a replacement starting at the end keeps the end');
  assert.equal(mapRangeThroughHunks(18, 22, hunks), null);
  assert.equal(mapRangeThroughHunks(1, 2, hunks), null);
  assert.deepEqual(mapRangeThroughHunks(30, 30, hunks), { from: 27, to: 27 });
  assert.deepEqual(mapRangeThroughHunks(5, 5, [{ from: 5, to: 5, newText: 'xy' }]), { from: 7, to: 7 }, 'an insertion at a point goes before it');
});
