// The agent revises its own pending suggestions and open comments.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SuggestionAnnotation } from '../src/types';
import { makeHarness } from './support/harness';

const NOTE = 'Notiz.md';
// Long enough that shortening a sentence is not a large deletion that asks first.
const FILLER = 'Weiterer Text, der gleich bleibt. '.repeat(30);
const TEXT = `# Notiz\n\nDer erste Satz ist zu lang und sagt wenig.\n\nDer zweite Satz bleibt.\n\n${FILLER}\n`;
const BASE = ['filters:', '  and:', '    - file.inFolder("Aufgaben")', 'views:', '  - type: table', '    name: Offen', ''].join('\n');

function suggestions(annotations: readonly { kind: string }[]): SuggestionAnnotation[] {
  return annotations.filter((annotation): annotation is SuggestionAnnotation => annotation.kind === 'suggestion');
}

test('a pending suggestion is revised in place of a second one, and only the new version can be accepted', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  const first = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der erste Satz ist zu lang und sagt wenig.', new_text: 'Der erste Satz ist kurz.' }], summary: 'Kürzer' });
  assert.equal(first.isError, false, first.content);

  const blocked = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der erste Satz ist zu lang und sagt wenig.', new_text: 'Der erste Satz.' }], summary: 'Noch kürzer' });
  assert.equal(blocked.isError, true, 'without replaces the overlap is refused as before');
  assert.match(blocked.content, /pass its label in replaces/);

  const revised = await h.call('edit_note', {
    note: 'n1',
    edits: [{ old_text: 'Der erste Satz ist zu lang und sagt wenig.', new_text: 'Der erste Satz ist kurz und klar.' }],
    summary: 'Kürzer und klarer',
    replaces: ['s1'],
  });
  assert.equal(revised.isError, false, revised.content);
  assert.match(revised.content, /replace s1/);
  assert.match(revised.summary, /replaces s1/);
  const [old, fresh] = suggestions(h.session.annotations);
  assert.equal(old.status, 'replaced');
  assert.deepEqual(old.replacedBy, ['s2']);
  assert.equal(fresh.label, 's2');
  assert.equal(fresh.status, 'pending');
  assert.equal(h.doc(NOTE), TEXT, 'nothing is written before the user accepts');
  assert.equal(await h.annotations.acceptSuggestion(old.id), false, 'the withdrawn version cannot be accepted');
  assert.equal(await h.annotations.acceptSuggestion(fresh.id), true);
  assert.match(h.doc(NOTE), /Der erste Satz ist kurz und klar\./);
});

test('replaces only takes the agent\u2019s own pending suggestions on the edited note', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT, 'Andere.md': `Anderer Text hier.\n\n${FILLER}\n` }, share: ['Andere.md'] });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt stehen.' }], summary: 'a' });
  await h.call('edit_note', { note: 'n2', edits: [{ old_text: 'Anderer Text hier.', new_text: 'Anderer Text.' }], summary: 'b' });
  const edit = { old_text: 'Der erste Satz ist zu lang und sagt wenig.', new_text: 'Kurz.' };

  const unknown = await h.call('edit_note', { note: 'n1', edits: [edit], summary: 'x', replaces: ['s9'] });
  assert.equal(unknown.isError, true);
  const elsewhere = await h.call('edit_note', { note: 'n1', edits: [edit], summary: 'x', replaces: ['s2'] });
  assert.equal(elsewhere.isError, true, 'a suggestion on another note is not replaced');
  const comment = await h.call('add_comment', { note: 'n1', quote: 'Der zweite Satz bleibt.', comment: 'Hm' });
  assert.equal(comment.isError, false, comment.content);
  const notSuggestion = await h.call('edit_note', { note: 'n1', edits: [edit], summary: 'x', replaces: ['c1'] });
  assert.equal(notSuggestion.isError, true);
  const malformed = await h.call('edit_note', { note: 'n1', edits: [edit], summary: 'x', replaces: 's1' });
  assert.equal(malformed.isError, true);

  h.annotations.rejectSuggestion(suggestions(h.session.annotations)[0].id);
  const decided = await h.call('edit_note', { note: 'n1', edits: [edit], summary: 'x', replaces: ['s1'] });
  assert.equal(decided.isError, true, 'a suggestion the user rejected is not replaced');
  assert.match(decided.content, /no longer pending/);
  assert.equal(suggestions(h.session.annotations).length, 2, 'no suggestion was created by the refused calls');
  assert.equal(suggestions(h.session.annotations)[1].status, 'pending');
});

test('another chat\u2019s suggestion with the same label still blocks the passage', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  const other = h.sessions.create(NOTE, 'propose', null);
  const at = TEXT.indexOf('Der erste Satz');
  h.annotations.addSuggestions(other, NOTE, TEXT, [{ from: at, to: at + 14, oldText: 'Der erste Satz', newText: 'Ein Satz' }], 'fremd');
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Bleibt.' }], summary: 'eigen' });
  const out = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der erste Satz ist zu lang und sagt wenig.', new_text: 'Kurz.' }], summary: 'x', replaces: ['s1'] });
  assert.equal(out.isError, true, 'own s1 is elsewhere; the other chat\u2019s s1 on this passage stays in the way');
  assert.equal(suggestions(other.annotations)[0].status, 'pending');
  assert.equal(suggestions(h.session.annotations)[0].status, 'pending');
});

test('a suggestion the user decides while a confirmation is open is not replaced', async () => {
  const long = `# Notiz\n\n${'Ein langer Absatz mit vielen Wörtern. '.repeat(40)}\n\nEnde.\n`;
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: long } });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Ende.', new_text: 'Schluss.' }], summary: 'a' });
  const s1 = suggestions(h.session.annotations)[0];
  h.answer = 'approved';
  h.onConsent = () => h.annotations.rejectSuggestion(s1.id);
  // Deleting the long paragraph needs a confirmation; meanwhile the user rejects s1.
  const paragraph = 'Ein langer Absatz mit vielen Wörtern. '.repeat(40).trimEnd();
  const out = await h.call('edit_note', { note: 'n1', edits: [{ old_text: `${paragraph}\n\nEnde.`, new_text: 'Kurz.\n\nSchluss.' }], summary: 'b', replaces: ['s1'] });
  assert.equal(h.consents.length, 1, 'the large deletion asked first');
  assert.equal(out.isError, true, out.content);
  assert.match(out.content, /decided s1 in the meantime/);
  assert.equal(s1.status, 'rejected');
  assert.equal(suggestions(h.session.annotations).length, 1);
});

test('in edit mode a revision is applied and the suggestion it replaces is withdrawn', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt stehen.' }], summary: 'a' });
  h.session.mode = 'edit';
  const out = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt, wie er ist.' }], summary: 'b', replaces: ['s1'] });
  assert.equal(out.isError, false, out.content);
  assert.match(h.doc(NOTE), /bleibt, wie er ist\./);
  const [s1] = suggestions(h.session.annotations);
  assert.equal(s1.status, 'replaced');
  assert.deepEqual(s1.replacedBy, ['e1']);
});

test('revising a base replaces the whole edit, and a revision that breaks it changes nothing', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { 'TODOs.base': BASE } });
  const first = await h.call('edit_note', {
    note: 'n1',
    edits: [
      { old_text: '    - file.inFolder("Aufgaben")', new_text: '    - file.inFolder("Aufgaben")\n    - status == "offen"' },
      { old_text: '    name: Offen', new_text: '    name: Offen\n    limit: 10' },
    ],
    summary: 'Filter und Grenze',
  });
  assert.equal(first.isError, false, first.content);
  const parts = suggestions(h.session.annotations);
  assert.ok(parts.length >= 1);

  const broken = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'views:', new_text: 'views:\n\tbad' }], summary: 'kaputt', replaces: [parts[0].label] });
  assert.equal(broken.isError, true);
  assert.match(broken.content, /would break the base/);
  assert.ok(parts.every((part) => part.status === 'pending'), 'a refused revision withdraws nothing');

  const revised = await h.call('edit_note', { note: 'n1', edits: [{ old_text: '    name: Offen', new_text: '    name: Offen\n    limit: 5' }], summary: 'Nur Grenze', replaces: [parts[0].label] });
  assert.equal(revised.isError, false, revised.content);
  assert.ok(parts.every((part) => part.status === 'replaced'), 'every part of the old edit is withdrawn');
  assert.equal(h.doc('TODOs.base'), BASE);
});

test('the agent revises its own open comments only', async () => {
  const h = await makeHarness({ mode: 'feedback', notes: { [NOTE]: TEXT, 'Andere.md': 'Text.\n' }, share: ['Andere.md'] });
  await h.call('add_comment', { note: 'n1', quote: 'Der zweite Satz bleibt.', comment: 'Unklar.' });
  const out = await h.call('edit_comment', { id: 'c1', comment: 'Unklar: welcher Satz ist gemeint?' });
  assert.equal(out.isError, false, out.content);
  const comment = h.session.annotations.find((annotation) => annotation.kind === 'comment');
  assert.ok(comment && comment.kind === 'comment');
  assert.equal(comment.body, 'Unklar: welcher Satz ist gemeint?');
  assert.ok(comment.editedAt);
  assert.equal(comment.anchor.exact, 'Der zweite Satz bleibt.', 'it stays on its passage');

  assert.equal((await h.call('edit_comment', { id: 'c1', comment: '   ' })).isError, true, 'an empty comment is refused');
  assert.equal((await h.call('edit_comment', { id: 'c7', comment: 'x' })).isError, true);
  await h.call('add_ping', { note: 'n1', quote: 'Der zweite Satz bleibt.', label: 'hier' });
  assert.equal((await h.call('edit_comment', { id: 'p1', comment: 'x' })).isError, true, 'pings are not revised');

  const other = h.sessions.create(NOTE, 'feedback', null);
  h.annotations.addComment(other, NOTE, TEXT, 0, 7, 'Fremd');
  assert.equal(comment.label, 'c1');
  assert.equal(h.annotations.findByLabel(other, 'c1')?.kind, 'comment');
  await h.call('edit_comment', { id: 'c1', comment: 'Eigen' });
  assert.equal(h.annotations.findByLabel(other, 'c1')?.kind === 'comment' && (h.annotations.findByLabel(other, 'c1') as { body: string }).body, 'Fremd', 'another chat\u2019s c1 stays untouched');

  h.annotations.resolveComment(comment.id);
  const resolved = await h.call('edit_comment', { id: 'c1', comment: 'Neu' });
  assert.equal(resolved.isError, true, 'a resolved comment is not revised');
  assert.equal(comment.body, 'Eigen');

  h.annotations.reopenComment(comment.id);
  h.session.scope = h.session.scope.filter((entry) => entry.path !== NOTE);
  const unshared = await h.call('edit_comment', { id: 'c1', comment: 'Neu' });
  assert.equal(unshared.isError, true, 'a comment on a note that is no longer shared is not revised');
  assert.equal(comment.body, 'Eigen');
});

test('an accept in progress is not withdrawn by a revision, and a reject meanwhile is ignored', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt stehen.' }], summary: 'a' });
  const [s1] = suggestions(h.session.annotations);

  const accepting = h.annotations.acceptSuggestion(s1.id);
  const out = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz.' }], summary: 'b', replaces: ['s1'] });
  assert.equal(out.isError, true, 'the user is accepting s1: the revision is refused');
  assert.match(out.content, /accepting/);
  assert.deepEqual(h.annotations.replaceSuggestions([s1.id], ['s9']), [], 'nor can anything else withdraw it meanwhile');
  h.annotations.rejectSuggestion(s1.id);
  assert.equal(await accepting, true);
  assert.equal(s1.status, 'accepted');
  assert.equal(s1.replacedBy, undefined);
  assert.match(h.doc(NOTE), /bleibt stehen\./);
  assert.equal(suggestions(h.session.annotations).length, 1);
});

test('a revision must touch the passage it replaces, and the overlap hint names only own suggestions', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt stehen.' }], summary: 'a' });
  const elsewhere = await h.call('edit_note', { note: 'n1', edits: [{ old_text: '# Notiz', new_text: '# Meine Notiz' }], summary: 'x', replaces: ['s1'] });
  assert.equal(elsewhere.isError, true, 'an edit of another passage does not withdraw s1');
  assert.match(elsewhere.content, /does not touch s1/);
  assert.equal(suggestions(h.session.annotations).length, 1);
  assert.equal(suggestions(h.session.annotations)[0].status, 'pending');

  const own = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Bleibt.' }], summary: 'y' });
  assert.match(own.content, /your pending suggestion s1\. To revise it, pass its label in replaces/);
  const other = h.sessions.create(NOTE, 'propose', null);
  const at = TEXT.indexOf('Der erste Satz');
  h.annotations.addSuggestions(other, NOTE, TEXT, [{ from: at, to: at + 14, oldText: 'Der erste Satz', newText: 'Ein Satz' }], 'fremd');
  const foreign = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der erste Satz ist zu lang und sagt wenig.', new_text: 'Kurz.' }], summary: 'z' });
  assert.equal(foreign.isError, true);
  assert.match(foreign.content, /suggestion of another chat/);
  assert.doesNotMatch(foreign.content, /replaces/, 'another chat\u2019s label is not offered for replaces');

  const absent = await h.call('edit_note', { note: 'n1', edits: [{ old_text: '# Notiz', new_text: '# Notiz!' }], summary: 'n', replaces: null });
  assert.equal(absent.isError, false, 'replaces: null counts as left out');
});

test('reverting an applied revision brings back the suggestion it replaced', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt stehen.' }], summary: 'a' });
  h.session.mode = 'edit';
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt, wie er ist.' }], summary: 'b', replaces: ['s1'] });
  const [s1] = suggestions(h.session.annotations);
  assert.equal(s1.status, 'replaced');
  const e1 = h.session.annotations.find((annotation) => annotation.kind === 'change');
  assert.ok(e1);
  assert.equal(await h.annotations.revertChange(e1.id), true);
  assert.equal(h.doc(NOTE), TEXT);
  assert.equal(s1.status, 'pending', 'the note reads as before, so s1 is open again');
  assert.equal(s1.replacedBy, undefined);
  assert.equal(await h.annotations.acceptSuggestion(s1.id), true);
  assert.match(h.doc(NOTE), /bleibt stehen\./);
});

test('a comment revised to the same text is not marked as revised', async () => {
  const h = await makeHarness({ mode: 'feedback', notes: { [NOTE]: TEXT } });
  await h.call('add_comment', { note: 'n1', quote: 'Der zweite Satz bleibt.', comment: 'Unklar.' });
  const out = await h.call('edit_comment', { id: 'c1', comment: ' Unklar. ' });
  assert.equal(out.isError, false);
  assert.match(out.content, /nothing changed/);
  const comment = h.session.annotations.find((annotation) => annotation.kind === 'comment');
  assert.ok(comment && comment.kind === 'comment');
  assert.equal(comment.editedAt, undefined);
});

test('in edit mode an accept that started while the revision was written ends first, and a failed one is still withdrawn', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt stehen.' }], summary: 'a' });
  const [s1] = suggestions(h.session.annotations);
  h.session.mode = 'edit';
  let accepting: Promise<boolean> | null = null;
  const unsubscribe = h.notes.onWrite(() => {
    // The user clicks Accept right after the agent's write landed, before the tool finishes.
    accepting ??= h.annotations.acceptSuggestion(s1.id);
  });
  const out = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Der zweite Satz bleibt, wie er ist.' }], summary: 'b', replaces: ['s1'] });
  unsubscribe();
  assert.ok(accepting);
  assert.equal(await accepting, false, 'the accept fails: the agent already changed its text');
  assert.equal(out.isError, false, out.content);
  assert.equal(s1.status, 'replaced', 'so the revision still withdraws it');
  assert.match(out.content, /s1 they replace are withdrawn/);
  assert.match(h.doc(NOTE), /bleibt, wie er ist\./);
});

test('a reject count leaves out suggestions that are being accepted', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [NOTE]: TEXT } });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'Der zweite Satz bleibt.', new_text: 'Bleibt.' }], summary: 'a' });
  await h.call('edit_note', { note: 'n1', edits: [{ old_text: '# Notiz', new_text: '# Meine Notiz' }], summary: 'b' });
  const [s1, s2] = suggestions(h.session.annotations);
  const accepting = h.annotations.acceptSuggestion(s1.id);
  assert.equal(h.annotations.rejectAll(NOTE), 1);
  assert.equal(await accepting, true);
  assert.equal(s1.status, 'accepted');
  assert.equal(s2.status, 'rejected');
});
