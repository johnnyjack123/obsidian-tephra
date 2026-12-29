// Each edit carries its own short explanation, shown on its card instead of the summary of the whole call.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeHunks } from '../src/core/editValidator';
import type { ChangeAnnotation, SuggestionAnnotation } from '../src/types';
import { makeHarness } from './support/harness';

const NOTE = 'Notiz.md';
// Long enough that the edits are no large deletion that asks first.
const FILLER = 'Weiterer Text, der gleich bleibt. '.repeat(30);
const TEXT = `# Notiz\n\nDie Ebnee ist flach.\n\nDas wurde ausgeklammert\n\nDer dritte Satz bleibt.\n\n${FILLER}\n`;

test('every suggestion shows the explanation of its own edit, or the summary without one', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  const result = await h.call('edit_note', {
    note: 'n1',
    edits: [
      { old_text: 'Die Ebnee ist', new_text: 'Die Ebene ist', explanation: '„Ebnee“ → „Ebene“' },
      { old_text: 'Das wurde ausgeklammert', new_text: 'Das wurde ausmultipliziert.', explanation: `  „ausgeklammert“ → „ausmultipliziert“, Punkt ergänzt ${'x'.repeat(300)}` },
      { old_text: 'Der dritte Satz bleibt.', new_text: 'Der dritte Satz bleibt stehen.' },
    ],
    summary: 'Restliche Fehler korrigiert',
  });
  assert.equal(result.isError, false, result.content);
  assert.match(result.summary, /Restliche Fehler korrigiert/, 'the chat shows the summary of the call');
  const reasons = h.session.annotations.filter((a): a is SuggestionAnnotation => a.kind === 'suggestion').map((a) => a.reason);
  assert.equal(reasons[0], '„Ebnee“ → „Ebene“');
  assert.ok(reasons[1].startsWith('„ausgeklammert“ → „ausmultipliziert“, Punkt ergänzt'), 'trimmed');
  assert.ok(reasons[1].length <= 201, 'and shortened');
  assert.equal(reasons[2], 'Restliche Fehler korrigiert', 'an edit without an explanation falls back to the summary');
});

test('an applied change shows the explanation of its edit too', async () => {
  const h = await makeHarness({ mode: 'edit', notes: { [NOTE]: TEXT } });
  const result = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Die Ebnee ist', new_text: 'Die Ebene ist', explanation: 'Tippfehler' }], summary: 'Korrigiert' });
  assert.equal(result.isError, false, result.content);
  const [change] = h.session.annotations.filter((a): a is ChangeAnnotation => a.kind === 'change');
  assert.equal(change.reason, 'Tippfehler');
});

test('parts of a canvas or base edit keep an explanation only when they share it', () => {
  const doc = 'one\ntwo\nthree';
  const shared = mergeHunks(doc, [
    { from: 0, to: 1, oldText: 'o', newText: 'O', explanation: 'Großschreibung' },
    { from: 8, to: 9, oldText: 't', newText: 'T', explanation: 'Großschreibung' },
  ]);
  assert.equal(shared[0].explanation, 'Großschreibung');
  const different = mergeHunks(doc, [
    { from: 0, to: 1, oldText: 'o', newText: 'O', explanation: 'Erste Karte' },
    { from: 8, to: 9, oldText: 't', newText: 'T', explanation: 'Zweite Karte' },
  ]);
  assert.equal(different[0].explanation, undefined, 'the summary of the call describes the whole edit');
  const partly = mergeHunks(doc, [
    { from: 0, to: 1, oldText: 'o', newText: 'O', explanation: 'Erste Karte' },
    { from: 8, to: 9, oldText: 't', newText: 'T' },
  ]);
  assert.equal(partly[0].explanation, undefined);
});
