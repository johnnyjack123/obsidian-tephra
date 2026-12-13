import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyHunks, HARD_LIMITS, validateEdits, type GuardSettings } from '../src/core/editValidator';

const GUARD: GuardSettings = { maxDeletionRatio: 0.25, maxDeletedChars: 1500, confirmFrontmatter: true, confirmLinkRemoval: true };

const DOC = [
  '---',
  'tags: [projekt]',
  '---',
  '# Titel',
  '',
  'Erster Absatz mit einem Tippfeler.',
  '',
  'Zweiter Absatz verweist auf [[Andere Notiz]].',
  '',
  'Dritter Absatz mit weiterem Text, damit die Notiz nicht zu kurz ist und Verhältnisse realistisch bleiben.',
].join('\n');

function codes(result: ReturnType<typeof validateEdits>): string[] {
  return result.ok ? result.risks.map((risk) => risk.code) : [];
}

test('a small typo fix passes without confirmation', () => {
  const result = validateEdits(DOC, [{ oldText: 'Tippfeler', newText: 'Tippfehler' }], GUARD);
  assert.equal(result.ok, true);
  assert.deepEqual(codes(result), []);
  if (result.ok) {
    assert.equal(result.resultText, DOC.replace('Tippfeler', 'Tippfehler'));
  }
});

test('"select all + delete" is flagged and needs confirmation', () => {
  const result = validateEdits(DOC, [{ oldText: DOC, newText: '' }], GUARD);
  assert.equal(result.ok, true);
  const flags = codes(result);
  assert.ok(flags.includes('empties-note'), `expected empties-note, got ${flags.join(',')}`);
});

test('replacing the whole note with something else is flagged', () => {
  const result = validateEdits(DOC, [{ oldText: DOC, newText: 'Komplett neuer Inhalt.' }], GUARD);
  assert.equal(result.ok, true);
  const flags = codes(result);
  assert.ok(flags.includes('replaces-note') || flags.includes('deletion-ratio'), flags.join(','));
});

test('removing a wikilink and touching frontmatter are flagged', () => {
  const link = validateEdits(DOC, [{ oldText: ' verweist auf [[Andere Notiz]].', newText: '.' }], GUARD);
  assert.ok(codes(link).includes('links-removed'));
  const frontmatter = validateEdits(DOC, [{ oldText: 'tags: [projekt]', newText: 'tags: []' }], GUARD);
  assert.ok(codes(frontmatter).includes('frontmatter'));
});

test('ambiguous or missing old_text is rejected with an error for the model', () => {
  const ambiguous = validateEdits(DOC, [{ oldText: 'Absatz', newText: 'Abschnitt' }], GUARD);
  assert.equal(ambiguous.ok, false);
  const missing = validateEdits(DOC, [{ oldText: 'gibt es nicht', newText: 'x' }], GUARD);
  assert.equal(missing.ok, false);
});

test('empty old_text is only allowed for an empty note', () => {
  assert.equal(validateEdits(DOC, [{ oldText: '', newText: 'x' }], GUARD).ok, false);
  const empty = validateEdits('', [{ oldText: '', newText: 'Erster Inhalt' }], GUARD);
  assert.equal(empty.ok, true);
});

test('overlapping edits, no-ops and blocked ranges are rejected', () => {
  const overlap = validateEdits(DOC, [
    { oldText: 'Erster Absatz', newText: 'A' },
    { oldText: 'Absatz mit einem', newText: 'B' },
  ], GUARD);
  assert.equal(overlap.ok, false);
  assert.equal(validateEdits(DOC, [{ oldText: 'Titel', newText: 'Titel' }], GUARD).ok, false);
  const from = DOC.indexOf('Tippfeler');
  const blocked = validateEdits(DOC, [{ oldText: 'Tippfeler', newText: 'Tippfehler' }], GUARD, [{ from, to: from + 9, label: 's1' }]);
  assert.equal(blocked.ok, false);
});

test('hard limits cap the number of hunks', () => {
  const edits = Array.from({ length: HARD_LIMITS.maxHunks + 1 }, (_, i) => ({ oldText: `x${i}`, newText: 'y' }));
  assert.equal(validateEdits(DOC, edits, GUARD).ok, false);
});

test('applyHunks applies multiple hunks regardless of order', () => {
  const doc = 'aaa bbb ccc';
  const result = applyHunks(doc, [
    { from: 8, to: 11, oldText: 'ccc', newText: 'CCC' },
    { from: 0, to: 3, oldText: 'aaa', newText: 'A' },
  ]);
  assert.equal(result, 'A bbb CCC');
});
