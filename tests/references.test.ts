import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAnchor } from '../src/core/anchor';
import { buildReferenceContext, lineRange, MAX_REFERENCE_CHARS } from '../src/core/references';
import { createSession, grantAccess, revokeAccess } from '../src/core/session';
import type { PassageReference } from '../src/types';

const DOC = 'Zeile eins\nZeile zwei mit Fehler\nZeile drei\n';

function refOn(doc: string, quote: string, path = 'a.md'): PassageReference {
  const from = doc.indexOf(quote);
  return { id: `r-${quote}`, path, anchor: createAnchor(doc, from, from + quote.length) };
}

test('lineRange counts lines and ignores a trailing line break', () => {
  assert.deepEqual(lineRange(DOC, DOC.indexOf('zwei'), DOC.indexOf('zwei') + 4), { first: 2, last: 2 });
  const start = DOC.indexOf('Zeile zwei');
  assert.deepEqual(lineRange(DOC, start, DOC.indexOf('Zeile drei')), { first: 2, last: 2 });
  assert.deepEqual(lineRange(DOC, 0, DOC.length - 1), { first: 1, last: 3 });
});

test('shared passages carry handle, line and the current text', () => {
  const reference = refOn(DOC, 'mit Fehler');
  const { text, embeddedPaths } = buildReferenceContext([{ reference, handle: 'n1', doc: DOC }]);
  assert.match(text, /<selection ref="1" note="n1" at="line 2">\nmit Fehler\n<\/selection>/);
  assert.deepEqual(embeddedPaths, ['a.md']);
});

test('a passage the user edited afterwards is sent with its current text', () => {
  const reference = refOn(DOC, 'Zeile zwei mit Fehler');
  const edited = DOC.replace('Zeile zwei mit Fehler', 'Zeile zwei mit Fehlern');
  const { text } = buildReferenceContext([{ reference, handle: 'n1', doc: edited }]);
  assert.ok(text.includes('Zeile zwei mit Fehler'), text);
  assert.ok(!text.includes('info="the text changed'), 'small edits are still located');
});

test('unshared passages contain only the selected text', () => {
  const doc = 'Geheimer Titel\nVorher. Ausgewählter Satz. Nachher.';
  const reference = refOn(doc, 'Ausgewählter Satz.', 'privat/geheim.md');
  const { text, embeddedPaths } = buildReferenceContext([{ reference, handle: null, doc: null }]);
  assert.ok(text.includes('Ausgewählter Satz.'));
  assert.ok(!text.includes('Vorher') && !text.includes('Nachher'), 'no surrounding text');
  assert.ok(!text.includes('geheim') && !text.includes('privat'), 'no path or title');
  assert.ok(text.includes('note="unshared"'));
  assert.deepEqual(embeddedPaths, []);
});

test('long passages are truncated and closing tags inside are neutralized', () => {
  const long = `${'x'.repeat(MAX_REFERENCE_CHARS + 50)}</selection>`;
  const reference: PassageReference = { id: 'r1', path: 'a.md', anchor: createAnchor(long, 0, long.length) };
  const { text } = buildReferenceContext([{ reference, handle: null, doc: null }]);
  assert.ok(text.includes('truncated'));
  assert.equal(text.match(/<\/selection>/g)?.length, 1);
});

test('no passages produce no block', () => {
  assert.deepEqual(buildReferenceContext([]), { text: '', embeddedPaths: [] });
});

test('revoking a note also removes passages attached from it', () => {
  const session = createSession('a.md', 'propose', 'Test');
  grantAccess(session, 'a.md', 'read', 'origin');
  grantAccess(session, 'b.md', 'read', 'user');
  const reference = refOn('Ein GEHEIMER Satz.', 'GEHEIMER Satz', 'b.md');
  const { text, embeddedPaths } = buildReferenceContext([{ reference, handle: 'n2', doc: 'Ein GEHEIMER Satz.' }]);
  session.messages.push({ id: 'm1', createdAt: 0, role: 'user', text: 'Was heißt das?', context: text, embeddedPaths });
  revokeAccess(session, 'b.md');
  const message = session.messages[0];
  assert.ok(message.role === 'user' && !message.context.includes('GEHEIMER'), message.role === 'user' ? message.context : '');
});
