import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState, Text } from '@codemirror/state';
import { editorLivePreviewField } from 'obsidian';
import { realignPassage, sameTableText } from '../src/core/realign';
import { buildDecorations } from '../src/editor/decorations';
import { chooseLayout, stackEntries, type LayoutInput } from '../src/editor/marginLayout';
import { NoteBlocks, previewMarkdown } from '../src/editor/previewRegion';
import {
  activeItemId,
  agentEditAnnotation,
  annotationLayerField,
  isExpanded,
  isPreviewing,
  itemAtCursor,
  setActiveEffect,
  setItemsEffect,
  setLayoutEffect,
  toggleExpandedEffect,
  togglePreviewEffect,
  type AnnotationLayerState,
  type CardLayout,
  type RenderItem,
} from '../src/editor/state';
import { addsActiveContent, CardWidget, cardCopyText, PreviewBlockWidget, PreviewTextWidget, SuggestionTextWidget, suggestionSummary, type EditorActions } from '../src/editor/widgets';

const OPTIONS = { showChanges: true, commentsExpanded: false, agentName: 'Agent' };

function item(partial: Partial<RenderItem> & Pick<RenderItem, 'id' | 'kind' | 'from' | 'to'>): RenderItem {
  return { label: partial.id, revision: 1, text: '', secondary: '', note: '', outdated: false, revertible: false, idle: false, ...partial };
}

/** A note in live preview, as Obsidian opens it, or in source mode. */
function stateWith(doc: string, items: RenderItem[], layout: CardLayout = 'margin', live = true): EditorState {
  const state = EditorState.create({ doc, extensions: [annotationLayerField, editorLivePreviewField.init(() => live)] });
  return state.update({ effects: [setItemsEffect.of({ path: 'a.md', items, options: OPTIONS }), setLayoutEffect.of(layout)] }).state;
}

const ACTIONS: EditorActions = {
  acceptSuggestion: () => undefined,
  rejectSuggestion: () => undefined,
  revertChange: () => undefined,
  keepChange: () => undefined,
  resolveComment: () => undefined,
  deleteComment: () => undefined,
  replyTo: () => undefined,
  dismissPing: () => undefined,
  renderMarkdown: () => {
    throw new Error('not rendered in tests');
  },
  renderMath: () => null,
};

interface Found {
  from: number;
  to: number;
  widget: unknown;
  cls: string;
  block: boolean;
}

function decorationsOf(state: EditorState): Found[] {
  const found: Found[] = [];
  const set = buildDecorations(state, ACTIONS);
  const cursor = set.iter();
  while (cursor.value) {
    const spec = cursor.value.spec as { widget?: unknown; class?: string; block?: boolean };
    found.push({ from: cursor.from, to: cursor.to, widget: spec.widget, cls: spec.class ?? '', block: spec.block === true });
    cursor.next();
  }
  return found;
}

// ---------------------------------------------------------------------------
// Stacking and layout
// ---------------------------------------------------------------------------

test('cards start at their passage and never overlap', () => {
  const tops = stackEntries(
    [
      { id: 'b', anchor: 100, height: 80 },
      { id: 'a', anchor: 0, height: 60 },
      { id: 'c', anchor: 120, height: 40 },
      { id: 'd', anchor: 900, height: 40 },
    ],
    8,
    null,
  );
  assert.equal(tops.get('a'), 0);
  assert.equal(tops.get('b'), 100);
  assert.equal(tops.get('c'), 188, 'pushed below b');
  assert.equal(tops.get('d'), 900, 'room enough: stays at its passage');
});

test('the active card sits at its passage and the cards above it move up', () => {
  const entries = [
    { id: 'a', anchor: 200, height: 60 },
    { id: 'b', anchor: 210, height: 60 },
    { id: 'c', anchor: 220, height: 60 },
  ];
  const tops = stackEntries(entries, 10, 'c');
  assert.equal(tops.get('c'), 220);
  assert.equal(tops.get('b'), 150);
  assert.equal(tops.get('a'), 80);
});

test('without room above, the active card moves down instead of overlapping', () => {
  const entries = [
    { id: 'a', anchor: 100, height: 60 },
    { id: 'b', anchor: 110, height: 60 },
    { id: 'c', anchor: 120, height: 60 },
  ];
  const tops = stackEntries(entries, 10, 'c');
  assert.equal(tops.get('a'), 0, 'cannot go above the top');
  const values = ['a', 'b', 'c'].map((id) => tops.get(id) ?? NaN);
  for (let i = 1; i < values.length; i++) {
    assert.ok(values[i] >= values[i - 1] + 60 + 10, 'no overlap after clamping at the top');
  }
});

test('the margin column appears only with cards and enough width', () => {
  const base: LayoutInput = { width: 1200, inset: 32, marginWidth: 272, gap: 24, minTextWidth: 440, hasCards: true, phone: false, embedded: false };
  assert.equal(chooseLayout(base), 'margin');
  assert.equal(chooseLayout({ ...base, hasCards: false }), 'inline');
  assert.equal(chooseLayout({ ...base, phone: true }), 'inline');
  assert.equal(chooseLayout({ ...base, embedded: true }), 'inline', 'a canvas card or hover preview cannot make room');
  assert.equal(chooseLayout({ ...base, width: 32 * 2 + 272 + 24 + 440 }), 'margin', 'exactly the minimum text width');
  assert.equal(chooseLayout({ ...base, width: 32 * 2 + 272 + 24 + 439 }), 'inline');
});

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

test('a preview is only a display state and ends when the suggestion goes away', () => {
  const doc = 'Der alte Satz steht hier.';
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 4, to: 8, text: 'neue', secondary: 'alte' });
  let state = stateWith(doc, [suggestion]);
  const layer = (): AnnotationLayerState => state.field(annotationLayerField);

  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  assert.equal(isPreviewing(layer(), suggestion), true);
  assert.equal(state.doc.toString(), doc, 'the note text is unchanged');

  // Outdated suggestions are never previewed.
  assert.equal(isPreviewing(layer(), { ...suggestion, outdated: true }), false);

  state = state.update({ effects: setItemsEffect.of({ path: 'a.md', items: [], options: OPTIONS }) }).state;
  assert.equal(layer().previewing.size, 0);
  state = state.update({ effects: setItemsEffect.of({ path: 'a.md', items: [suggestion], options: OPTIONS }) }).state;
  assert.equal(isPreviewing(layer(), suggestion), false, 'a suggestion that comes back starts without preview');
});

test('the card at the cursor is active; pointing at a card overrides it until the cursor moves', () => {
  const doc = 'eins zwei drei vier';
  const comment = item({ id: 'c1', kind: 'comment', from: 5, to: 9, text: 'Hinweis' });
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 10, to: 14, text: 'DREI', secondary: 'drei' });
  let state = stateWith(doc, [comment, suggestion]);
  assert.equal(activeItemId(state), null);

  state = state.update({ selection: { anchor: 6 } }).state;
  assert.equal(itemAtCursor(state), 'c1');
  assert.equal(activeItemId(state), 'c1');

  state = state.update({ effects: setActiveEffect.of('s1') }).state;
  assert.equal(activeItemId(state), 's1');
  assert.equal(itemAtCursor(state), 'c1', 'pointing does not move the aligned card');

  state = state.update({ selection: { anchor: 11 } }).state;
  assert.equal(state.field(annotationLayerField).active, null);
  assert.equal(activeItemId(state), 's1', 'now from the cursor');
});

test('comments follow the expand setting, suggestions and changes start closed', () => {
  const comment = item({ id: 'c1', kind: 'comment', from: 0, to: 3 });
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 4, to: 7 });
  let state = stateWith('abc def', [comment, suggestion]);
  const layer = (): AnnotationLayerState => state.field(annotationLayerField);
  assert.equal(isExpanded(layer(), comment), false);
  assert.equal(isExpanded(layer(), suggestion), false);
  state = state.update({ effects: [toggleExpandedEffect.of('c1'), toggleExpandedEffect.of('s1')] }).state;
  assert.equal(isExpanded(layer(), comment), true);
  assert.equal(isExpanded(layer(), suggestion), true);
  state = state.update({ effects: setItemsEffect.of({ path: 'a.md', items: [comment, suggestion], options: { ...OPTIONS, commentsExpanded: true } }) }).state;
  assert.equal(isExpanded(layer(), comment), false, 'toggled against the setting');
});

// ---------------------------------------------------------------------------
// Decorations
// ---------------------------------------------------------------------------

test('a suggestion shows the old text struck through and the new text after it, without buttons in the text', () => {
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 4, to: 8, text: 'neue', secondary: 'alte' });
  const found = decorationsOf(stateWith('Der alte Satz.', [suggestion]));
  assert.ok(found.some((d) => d.from === 4 && d.to === 8 && d.cls.includes('tephra-mark--suggestion-old')));
  assert.ok(found.some((d) => d.from === 8 && d.widget instanceof SuggestionTextWidget));
  assert.ok(!found.some((d) => d.widget instanceof CardWidget), 'the card is in the margin column');
});

test('without a margin column a card opens below its line only when opened', () => {
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 4, to: 8, text: 'neue', secondary: 'alte' });
  let state = stateWith('Der alte Satz.\nZweite Zeile', [suggestion], 'inline');
  assert.ok(!decorationsOf(state).some((d) => d.widget instanceof CardWidget));
  state = state.update({ effects: toggleExpandedEffect.of('s1') }).state;
  const card = decorationsOf(state).find((d) => d.widget instanceof CardWidget);
  assert.ok(card, 'opened from its marker');
  assert.equal(card.from, 'Der alte Satz.'.length, 'below the first line');
  assert.equal(card.block, true);
});

test('a preview inside a line replaces the old text with the new one', () => {
  const doc = 'Der alte Satz.';
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 4, to: 8, text: 'neue', secondary: 'alte' });
  let state = stateWith(doc, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const found = decorationsOf(state);
  const preview = found.find((d) => d.widget instanceof PreviewTextWidget);
  assert.ok(preview);
  assert.equal(preview.from, 4);
  assert.equal(preview.to, 8, 'covers the old text');
  assert.ok(!found.some((d) => d.cls.includes('tephra-mark--suggestion-old')), 'no struck-through text');
  assert.ok(!found.some((d) => d.widget instanceof SuggestionTextWidget));
  assert.equal(state.doc.toString(), doc);
});

test('a preview of whole lines is a block with the rendered text', () => {
  const doc = 'Titel\nalter Absatz\nnoch eine Zeile\nEnde';
  const from = doc.indexOf('alter');
  const to = doc.indexOf('\nEnde');
  const suggestion = item({ id: 's1', kind: 'suggestion', from, to, text: '## Neu\n\n- Punkt', secondary: doc.slice(from, to) });
  let state = stateWith(doc, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const preview = decorationsOf(state).find((d) => d.widget instanceof PreviewBlockWidget);
  assert.ok(preview);
  assert.equal(preview.from, from);
  assert.equal(preview.to, to);
  assert.equal(preview.block, true);
});

test('new lines added at the end of a note are previewed below the last line, which stays as it is', () => {
  const doc = 'Erste Zeile';
  const suggestion = item({ id: 's1', kind: 'suggestion', from: doc.length, to: doc.length, text: '\n\nNeuer Absatz', secondary: '' });
  let state = stateWith(doc, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const preview = decorationsOf(state).find((d) => d.widget instanceof PreviewBlockWidget);
  assert.ok(preview);
  assert.equal(preview.from, doc.length);
  assert.equal(preview.to, doc.length, 'hides no text');
  assert.equal((preview.widget as PreviewBlockWidget).markdown, 'Neuer Absatz');
});

test('text typed in front of a suggestion is not part of its preview', () => {
  const doc = 'Zuerst steht hier ein Satz.';
  const added = '\n\n3. Aufgabe\ngeg.: $E_1$';
  const suggestion = item({ id: 's1', kind: 'suggestion', from: doc.length, to: doc.length, text: added, secondary: '' });
  let state = stateWith(doc, [suggestion]);
  const typed = '\n\nDabei ist die Schnittgerade nicht eindeutig.';
  state = state.update({ changes: { from: doc.length, insert: typed } }).state;
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const previews = decorationsOf(state).filter((d) => d.widget instanceof PreviewBlockWidget);
  assert.equal(previews.length, 1);
  const end = state.doc.length;
  assert.deepEqual([previews[0].from, previews[0].to], [end, end], 'drawn after the typed paragraph, which stays text');
  assert.equal((previews[0].widget as PreviewBlockWidget).markdown, '3. Aufgabe\ngeg.: $E_1$');
});

test('a preview shows only the lines a suggestion changes, each run on its own', () => {
  const doc = ['## Prüfschema', 'Fall 1: parallel', 'Fall 1: identisch', 'Fall 3: schneiden', '', 'Ende'].join('\n');
  const from = doc.indexOf('Fall 1: parallel');
  const to = doc.indexOf('\n\nEnde');
  const text = ['Fall 1: parallel', 'Fall 2: identisch', 'Fall 3: schneiden', 'Fall 4: windschief'].join('\n');
  const suggestion = item({ id: 's1', kind: 'suggestion', from, to, text, secondary: doc.slice(from, to) });
  let state = stateWith(doc, [suggestion], 'inline');
  state = state.update({ effects: [togglePreviewEffect.of('s1'), toggleExpandedEffect.of('s1')] }).state;
  const found = decorationsOf(state);
  const previews = found.filter((d) => d.widget instanceof PreviewBlockWidget);
  assert.equal(previews.length, 2);
  const second = doc.indexOf('Fall 1: identisch');
  assert.deepEqual([previews[0].from, previews[0].to], [second, second + 'Fall 1: identisch'.length], 'the changed line');
  assert.equal((previews[0].widget as PreviewBlockWidget).markdown, 'Fall 2: identisch');
  const blank = doc.indexOf('\n\nEnde') + 1;
  assert.deepEqual([previews[1].from, previews[1].to], [blank, blank], 'the added line, above the blank line after it');
  assert.equal((previews[1].widget as PreviewBlockWidget).markdown, 'Fall 4: windschief');
  const card = found.find((d) => d.widget instanceof CardWidget);
  assert.ok(card);
  assert.equal(card.from, blank, 'the card follows the last preview');
});

test('lines added between paragraphs are previewed between them', () => {
  const doc = ['Erster Absatz.', '', 'Zweiter Absatz.'].join('\n');
  const at = doc.indexOf('Erster Absatz.') + 'Erster Absatz.'.length;
  const suggestion = item({ id: 's1', kind: 'suggestion', from: at, to: at, text: '\n\n**Neu** dazwischen.', secondary: '' });
  let state = stateWith(doc, [suggestion], 'inline');
  state = state.update({ effects: [togglePreviewEffect.of('s1'), toggleExpandedEffect.of('s1')] }).state;
  const found = decorationsOf(state);
  const preview = found.find((d) => d.widget instanceof PreviewBlockWidget);
  assert.ok(preview);
  assert.equal(preview.to, preview.from, 'hides no text');
  assert.ok(preview.from === at || preview.from === at + 1, 'between the two paragraphs');
  assert.equal((preview.widget as PreviewBlockWidget).markdown, '**Neu** dazwischen.');
  const card = found.find((d) => d.widget instanceof CardWidget);
  assert.ok(card);
  assert.equal(card.from, preview.from, 'the card sits with the preview');
});

test('a removed line is previewed as removed, the lines around it stay', () => {
  const doc = ['Eins', 'Zwei', 'Drei'].join('\n');
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 0, to: doc.length, text: 'Eins\nDrei', secondary: doc });
  let state = stateWith(doc, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const previews = decorationsOf(state).filter((d) => d.widget instanceof PreviewBlockWidget);
  assert.equal(previews.length, 1);
  assert.deepEqual([previews[0].from, previews[0].to], [doc.indexOf('Zwei'), doc.indexOf('Zwei') + 4]);
  assert.equal((previews[0].widget as PreviewBlockWidget).markdown, '');
});

test('a line removed by one suggestion and a line added below it by another are both previewed', () => {
  const doc = ['| a |', '| - |', '| 1 |', '| 2 |', '| 3 |'].join('\n');
  const row = doc.indexOf('| 2 |');
  const items = [
    item({ id: 's1', kind: 'suggestion', from: row - 1, to: row + 5, text: '', secondary: '\n| 2 |' }),
    item({ id: 's2', kind: 'suggestion', from: row + 5, to: row + 5, text: '\n| 9 |', secondary: '' }),
  ];
  let state = stateWith(doc, items);
  state = state.update({ effects: [togglePreviewEffect.of('s1'), togglePreviewEffect.of('s2')] }).state;
  const previews = decorationsOf(state).filter((d) => d.widget instanceof PreviewBlockWidget);
  assert.equal(previews.length, 1, 'one table, shown once');
  assert.equal((previews[0].widget as PreviewBlockWidget).markdown, '| a |\n| - |\n| 1 |\n| 9 |\n| 3 |');
});

test('the card of a suggestion with several previews follows the last one in the note', () => {
  const doc = ['L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8'].join('\n');
  const from = doc.indexOf('L2');
  const to = doc.indexOf('L7') + 2;
  const items = [
    item({ id: 's1', kind: 'suggestion', from, to, text: doc.slice(from, to).replace('L2', 'L2 neu').replace('L7', 'L7 neu'), secondary: doc.slice(from, to) }),
    // Overlaps the first preview of s1, so the two are merged, which moves that group behind the second preview of s1.
    item({ id: 's2', kind: 'suggestion', from, to: from + 2, text: '**L2 B**', secondary: 'L2' }),
  ];
  let state = stateWith(doc, items, 'inline');
  state = state.update({ effects: [togglePreviewEffect.of('s1'), togglePreviewEffect.of('s2'), toggleExpandedEffect.of('s1')] }).state;
  const card = decorationsOf(state).find((d) => d.widget instanceof CardWidget);
  assert.ok(card);
  assert.equal(card.from, to, 'below the preview of L7');
});

test('previews of a long table stay fast when many of its rows change', () => {
  const rows = Array.from({ length: 2000 }, (_, i) => `| ${i} | x |`);
  const doc = ['| n | v |', '| --- | --- |', ...rows].join('\n');
  const changed = ['| n | v |', '| --- | --- |', ...rows.map((row, i) => (i % 2 === 0 ? row.replace('x', 'y') : row))].join('\n');
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 0, to: doc.length, text: changed, secondary: doc });
  let state = stateWith(doc, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const started = performance.now();
  const previews = decorationsOf(state).filter((d) => d.widget instanceof PreviewBlockWidget);
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1500, `took ${Math.round(elapsed)} ms`);
  assert.equal(previews.length, 1, 'one table, shown once');
  assert.equal((previews[0].widget as PreviewBlockWidget).markdown, changed);
});

test('a proposal with very many blank or indented lines is previewed without stalling', () => {
  const doc = Text.of(['a']);
  const started = performance.now();
  assert.equal(previewMarkdown(doc, 0, 1, [{ from: 0, to: 1, text: `${' \n'.repeat(50_000)}a${'\n '.repeat(50_000)}` }]), 'a');
  const indented = Array.from({ length: 200_000 }, () => '  x').join('\n');
  assert.equal(previewMarkdown(doc, 0, 1, [{ from: 0, to: 1, text: indented }]).slice(0, 4), 'x\nx\n', 'indentation shared by all lines removed');
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1500, `took ${Math.round(elapsed)} ms`);
});

// ---------------------------------------------------------------------------
// Blocks Obsidian draws itself (tables, callouts, code)
// ---------------------------------------------------------------------------

const TABLE_NOTE = ['## Arten', '', '| Art | Ziel |', '| --- | --- |', '| deskriptiv | beschreiben |', '| narrativ | erzählen |', '', '> [!tip] Hinweis', '> Ein Satz im Callout.', '', 'Ende'].join('\n');

test('a suggestion in a table is previewed as the whole table with the change applied', () => {
  const from = TABLE_NOTE.indexOf('| Art | Ziel |');
  const to = from + '| Art | Ziel |'.length;
  const suggestion = item({ id: 's1', kind: 'suggestion', from, to, text: '| Art | Ziel / Zweck |', secondary: '| Art | Ziel |' });
  let state = stateWith(TABLE_NOTE, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const preview = decorationsOf(state).find((d) => d.widget instanceof PreviewBlockWidget);
  assert.ok(preview);
  assert.equal(preview.from, from, 'starts at the table');
  assert.equal(preview.to, TABLE_NOTE.indexOf('\n\n> [!tip]'), 'ends with the table');
  assert.equal((preview.widget as PreviewBlockWidget).markdown, '| Art | Ziel / Zweck |\n| --- | --- |\n| deskriptiv | beschreiben |\n| narrativ | erzählen |');
});

test('two previews in the same table are shown together', () => {
  const first = TABLE_NOTE.indexOf('deskriptiv');
  const second = TABLE_NOTE.indexOf('erzählen');
  const items = [
    item({ id: 's1', kind: 'suggestion', from: first, to: first + 'deskriptiv'.length, text: 'beschreibend', secondary: 'deskriptiv' }),
    item({ id: 's2', kind: 'suggestion', from: second, to: second + 'erzählen'.length, text: 'berichten', secondary: 'erzählen' }),
  ];
  let state = stateWith(TABLE_NOTE, items);
  state = state.update({ effects: [togglePreviewEffect.of('s1'), togglePreviewEffect.of('s2')] }).state;
  const previews = decorationsOf(state).filter((d) => d.widget instanceof PreviewBlockWidget || d.widget instanceof PreviewTextWidget);
  assert.equal(previews.length, 1);
  const markdown = (previews[0].widget as PreviewBlockWidget).markdown;
  assert.ok(markdown.includes('| beschreibend | beschreiben |') && markdown.includes('| narrativ | berichten |'));
});

test('a suggestion inside a callout is previewed as the whole callout', () => {
  const from = TABLE_NOTE.indexOf('Ein Satz');
  const suggestion = item({ id: 's1', kind: 'suggestion', from, to: from + 'Ein Satz'.length, text: 'Ein besserer Satz', secondary: 'Ein Satz' });
  let state = stateWith(TABLE_NOTE, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const preview = decorationsOf(state).find((d) => d.widget instanceof PreviewBlockWidget);
  assert.ok(preview);
  assert.equal((preview.widget as PreviewBlockWidget).markdown, '> [!tip] Hinweis\n> Ein besserer Satz im Callout.');
});

test('without a margin column the card of a table passage opens below the table', () => {
  const from = TABLE_NOTE.indexOf('deskriptiv');
  const comment = item({ id: 'c1', kind: 'comment', from, to: from + 'deskriptiv'.length, text: 'Hinweis' });
  let state = stateWith(TABLE_NOTE, [comment], 'inline');
  state = state.update({ effects: toggleExpandedEffect.of('c1') }).state;
  const card = decorationsOf(state).find((d) => d.widget instanceof CardWidget);
  assert.ok(card);
  assert.equal(card.from, TABLE_NOTE.indexOf('\n\n> [!tip]'), 'inside the table Obsidian draws, the card would be hidden');
});

test('preview regions: in place inside plain text, rendered for markup, lines and blocks', () => {
  const doc = Text.of(['Ein Satz mit Wort.', '', '```js', 'const a = 1;', '', 'const b = 2;', '```', '', '  - eingerückt']);
  const blocks = new NoteBlocks(doc);
  const at = (needle: string): number => doc.toString().indexOf(needle);
  assert.deepEqual(blocks.previewRegions(at('Wort'), at('Wort') + 4, 'Begriff'), [{ kind: 'inline', from: at('Wort'), to: at('Wort') + 4 }]);
  assert.equal(blocks.previewRegions(at('Wort'), at('Wort') + 4, '**Begriff**')[0].kind, 'block', 'markup is shown rendered');
  const [code] = blocks.previewRegions(at('b = 2'), at('b = 2') + 5, 'b = 3');
  assert.equal(code.kind, 'block');
  assert.deepEqual([code.from, code.to], [at('```js'), at('```\n\n  -') + 3], 'the whole fenced block, blank line inside included');
  const [nested] = blocks.previewRegions(at('eingerückt'), at('eingerückt') + 10, 'neu\n  - zwei');
  assert.equal(nested.kind, 'block');
  assert.equal(previewMarkdown(doc, nested.from, nested.to, [{ from: at('eingerückt'), to: at('eingerückt') + 10, text: 'neu\n  - zwei' }]), '- neu\n- zwei', 'shared indentation removed');
  assert.equal(blocks.inTable(at('Wort')), false);
});

test('a formula closed at the end of a line ends there, so the text after it stays plain text', () => {
  const doc = Text.of([
    'Davor.',
    '$$\\begin{align*}',
    'a &= 1 \\\\',
    'b &= 2',
    '\\end{align*}$$',
    'So seien zum Beispiel $x = 2$ und $y = -2$, ergibt sich:',
    '$$\\begin{align*}',
    'E: 2x &= 6',
    '\\end{align*}$$',
    'Preis `$$` im Code, $$x$$ inline und \\$$ escaped.',
    '> $$',
    '> q = 1',
    '> $$',
    'Ende.',
  ]);
  const blocks = new NoteBlocks(doc);
  const at = (needle: string): number => doc.toString().indexOf(needle);
  const word = at('-2$') + 3;
  assert.deepEqual(blocks.previewRegions(word, word, ' gewählt'), [{ kind: 'inline', from: word, to: word }], 'between two formulas the text is plain');
  const [first] = blocks.previewRegions(at('b &= 2'), at('b &= 2') + 6, 'b &= 3');
  assert.deepEqual(first.kind === 'block' && [first.from, first.to], [at('$$\\begin'), at('\\end{align*}$$') + 14], 'the formula from its opening to its closing line');
  const inline = at('inline');
  assert.equal(blocks.previewRegions(inline, inline + 6, 'mittig')[0].kind, 'inline', 'code spans, one-line formulas and escapes open no formula');
  const [quote] = blocks.previewRegions(at('q = 1'), at('q = 1') + 5, 'q = 2');
  assert.deepEqual(quote.kind === 'block' && [quote.from, quote.to], [at('> $$'), at('Ende.') - 1], 'a formula in a quote is shown with the quote');
  const end = at('Ende.');
  assert.equal(blocks.previewRegions(end, end + 4, 'Schluss')[0].kind, 'inline', 'after a formula in a quote the text is plain');
});

test('formulas are paired the way Obsidian pairs them in live preview', () => {
  const doc = Text.of([
    '---',
    'price: $$',
    '---',
    'Text $a$$b$ Ende.',
    '',
    '$$',
    'e = 5',
    '',
    'f = 6',
    '$$',
    'Zeile C',
    '$$',
    'g = 7 `',
    '$$` D',
    'Offen $$ hier',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```',
    'code',
    '```',
    'Schluss.',
  ]);
  const blocks = new NoteBlocks(doc);
  const at = (needle: string): number => doc.toString().indexOf(needle);
  const lines = (needle: string, length: number, text: string): [number, number] | string => {
    const [region] = blocks.previewRegions(at(needle), at(needle) + length, text);
    return region.kind === 'block' ? [doc.lineAt(region.from).number, doc.lineAt(region.to).number] : region.kind;
  };
  assert.equal(lines('Ende', 4, 'Schluss'), 'inline', 'frontmatter and inline formulas open no formula');
  assert.deepEqual(lines('e = 5', 5, 'e = 6'), [6, 10], 'a blank line does not end a formula');
  assert.deepEqual(lines('g = 7', 5, 'g = 8'), [12, 14], 'inside a formula the next $$ closes it, also after a backtick');
  assert.equal(lines('hier', 4, 'da'), 'inline', 'a $$ that nothing closes is text');
  assert.equal(blocks.inTable(at('| 1 |')), true, 'and the table after it is still found');
  assert.deepEqual(lines('code', 4, 'kode'), [21, 23], 'and so is the code block');

  const dollars = Text.of(['kostet $$$ heute', 'x', '$$', 'Ende.']);
  const x = dollars.toString().indexOf('x');
  const [three] = new NoteBlocks(dollars).previewRegions(x, x + 1, 'y');
  assert.deepEqual(three.kind === 'block' && [three.from, three.to], [0, dollars.line(3).to], '$$$ opens a formula, as in Obsidian');

  const stray = Text.of(['$$\\begin{align*}', 'a &= 1', '\\end{align*}$$ kostet $$$', 'text', '```', 'c', '```']);
  const strayBlocks = new NoteBlocks(stray);
  const a = stray.toString().indexOf('a &= 1');
  const [formula] = strayBlocks.previewRegions(a, a + 6, 'a &= 2');
  assert.deepEqual(formula.kind === 'block' && [formula.from, formula.to], [0, stray.line(3).to], 'a $$ left open on the closing line keeps the formula before it');
  const c = stray.toString().indexOf('\nc\n') + 1;
  const [code] = strayBlocks.previewRegions(c, c + 1, 'd');
  assert.deepEqual(code.kind === 'block' && [code.from, code.to], [stray.line(5).from, stray.line(7).to], 'and the code block after it is found');
});

test('added lines join the table, quote or code block they continue or go into', () => {
  const doc = Text.of(['Vorher', '| a | b |', '| --- | --- |', '| 1 | 2 |', '', '```', 'x = 1', '```', 'Nachher']);
  const blocks = new NoteBlocks(doc);
  const at = (needle: string): number => doc.toString().indexOf(needle);
  const tableEnd = at('| 1 | 2 |') + '| 1 | 2 |'.length;
  const [row] = blocks.previewRegions(tableEnd, tableEnd, '\n| 3 | 4 |');
  assert.equal(row.kind, 'block');
  assert.deepEqual([row.from, row.to], [at('| a |'), tableEnd], 'a new row is shown with its table');
  assert.equal(row.kind === 'block' && previewMarkdown(doc, row.from, row.to, [row.replacement]), '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 3 | 4 |');
  const [paragraph] = blocks.previewRegions(tableEnd, tableEnd, '\n\nEin Absatz');
  assert.equal(paragraph.kind, 'block');
  assert.equal(paragraph.from, paragraph.to, 'after a blank line it is not part of the table');
  const codeEnd = at('x = 1') + 5;
  const [code] = blocks.previewRegions(codeEnd, codeEnd, '\ny = 2');
  assert.deepEqual(code.kind === 'block' && [code.from, code.to], [at('```\nx'), at('```\nNachher') + 3], 'a line inside a code block is shown with it');
  const [blank] = blocks.previewRegions(at('Vorher') + 6, at('Vorher') + 6, '\n');
  assert.deepEqual(blank.kind === 'block' && [blank.from, blank.to], [0, 6], 'a blank line is shown with the line it splits from');
});

test('a line removed from a table, callout or code block leaves it in one piece', () => {
  const doc = Text.of(['| a | b |', '| --- | --- |', '| 1 | 2 |', '| 3 | 4 |', '| 5 | 6 |', '', '> [!note] Titel', '> erste', '> zweite', '', '```', 'x = 1', 'y = 2', '```']);
  const blocks = new NoteBlocks(doc);
  const text = doc.toString();
  const without = (line: string): string => {
    const from = text.indexOf(line);
    const regions = blocks.previewRegions(from, from + line.length + 1, '');
    assert.equal(regions.length, 1);
    const [region] = regions;
    assert.equal(region.kind, 'block');
    return region.kind === 'block' ? previewMarkdown(doc, region.from, region.to, [region.replacement]) : '';
  };
  assert.equal(without('| 3 | 4 |'), '| a | b |\n| --- | --- |\n| 1 | 2 |\n| 5 | 6 |');
  assert.equal(without('> erste'), '> [!note] Titel\n> zweite');
  assert.equal(without('x = 1'), '```\ny = 2\n```');
});

test('a position in a table is matched to the cell as drawn', () => {
  const doc = Text.of(['Text', '', '| Art | Ziel \\| Zweck | Wörter |', '| --- | --- | --- |', '| deskriptiv | beschreiben | „ist“ |', 'kein | Tisch']);
  const blocks = new NoteBlocks(doc);
  const at = (needle: string): number => doc.toString().indexOf(needle);
  assert.deepEqual(blocks.tableCell(at('Art')), { row: 0, column: 0 });
  assert.deepEqual(blocks.tableCell(at('Zweck')), { row: 0, column: 1 }, 'an escaped pipe is cell text');
  assert.deepEqual(blocks.tableCell(at('„ist“')), { row: 1, column: 2 }, 'the delimiter line is no row');
  assert.equal(blocks.tableCell(at('---')), null);
  assert.equal(blocks.tableCell(at('Text')), null);
  assert.equal(blocks.tableCell(at('Tisch')), null);
});

test('a passage keeps its text when Obsidian pads the table around it', () => {
  const doc = '| Art | Ziel |\n| --- | --- |\n| deskriptiv | „ist“ |';
  const padded = '| Art        | Ziel  |\n| ---------- | ----- |\n| deskriptiv | „ist“ |';
  const header = item({ id: 's1', kind: 'suggestion', from: 0, to: '| Art | Ziel |'.length, text: '| Art | Zweck |', secondary: '| Art | Ziel |' });
  const word = item({ id: 'c1', kind: 'comment', from: doc.indexOf('ist'), to: doc.indexOf('ist') + 3, text: 'zu schwach' });
  let state = stateWith(doc, [header, word]);
  // Obsidian replaces the whole table in one change.
  state = state.update({ changes: { from: 0, to: doc.length, insert: padded } }).state;
  const items = state.field(annotationLayerField).items;
  const moved = (id: string): string => {
    const found = items.find((candidate) => candidate.id === id);
    assert.ok(found);
    return padded.slice(found.from, found.to);
  };
  assert.equal(moved('s1'), '| Art        | Ziel  |');
  assert.equal(moved('c1'), 'ist');
  assert.equal(state.field(annotationLayerField).needsReanchor, false, 'a note that is one table is padded, not replaced');
});

test('an insertion point inside a table follows the padding instead of moving to the table end', () => {
  const doc = 'Intro\n\n| a | b |\n| --- | --- |\n| y | 2 |\n\nAfter';
  // A change that deleted the row "| x | 1 |" between the delimiter row and "| y | 2 |".
  const pos = doc.indexOf('\n| y |');
  const change = item({ id: 'e1', kind: 'change', from: pos, to: pos, text: '\n| x | 1 |', secondary: '' });
  let state = stateWith(doc, [change]);
  const table = { from: doc.indexOf('| a |'), to: doc.indexOf('\n\nAfter') };
  state = state.update({ changes: { ...table, insert: '| a   | b   |\n| --- | --- |\n| y   | 2   |' } }).state;
  const moved = state.field(annotationLayerField).items[0];
  const text = state.doc.toString();
  assert.equal(moved.from, moved.to);
  assert.equal(text.slice(0, moved.from).endsWith('| --- | --- |'), true, 'still right after the delimiter row');
  assert.equal(text.slice(moved.from).startsWith('\n| y   | 2   |'), true);
});

test('an insertion point inside replaced text that changed is dropped, not drawn at the edge', () => {
  const doc = 'Erster Satz. Zweiter Satz. Dritter Satz.';
  const pos = doc.indexOf(' Zweiter');
  const change = item({ id: 'e1', kind: 'change', from: pos, to: pos, text: ' Gelöscht.', secondary: '' });
  const comment = item({ id: 'c1', kind: 'comment', from: 0, to: 6, text: 'Hinweis' });
  let state = stateWith(doc, [change, comment]);
  state = state.update({ changes: { from: 7, to: doc.indexOf('Dritter'), insert: 'ganz neuer Text. ' } }).state;
  assert.deepEqual(state.field(annotationLayerField).items.map((found) => found.id), ['c1']);
});

test('a whole table row with its line break keeps its text when the table is padded', () => {
  const doc = 'Text davor, damit die Tabelle nicht die ganze Notiz ist.\n\n| Art | Ziel |\n| --- | --- |\n| eins | zwei |\n| drei | vier |';
  const row = '| eins | zwei |\n';
  const from = doc.indexOf(row);
  const suggestion = item({ id: 's1', kind: 'suggestion', from, to: from + row.length, text: '', secondary: row });
  let state = stateWith(doc, [suggestion]);
  const tableFrom = doc.indexOf('| Art');
  const padded = '| Art  | Ziel |\n| ---- | ---- |\n| eins | zwei |\n| drei | vier |';
  state = state.update({ changes: { from: tableFrom, to: doc.length, insert: padded } }).state;
  const moved = state.field(annotationLayerField).items[0];
  const now = state.doc.sliceString(moved.from, moved.to);
  assert.equal(now, '| eins | zwei |\n');
  assert.equal(sameTableText('| Art | Ziel |\n', '| Art  | Ziel |\n'), true, 'a trailing line break is no reason to give up');
});

test('a passage whose text is really replaced still shrinks, so it is not drawn at a wrong place', () => {
  const doc = 'alter Text hier';
  const comment = item({ id: 'c1', kind: 'comment', from: 6, to: 10, text: 'Hinweis' });
  let state = stateWith(doc, [comment]);
  state = state.update({ changes: { from: 0, to: doc.length, insert: 'ganz anderer Inhalt' } }).state;
  const moved = state.field(annotationLayerField).items[0];
  assert.equal(moved.from, moved.to);
});

test('typing in a previewed passage ends its preview; agent edits do not', () => {
  const doc = 'Der alte Satz.';
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 4, to: 8, text: 'neue', secondary: 'alte' });
  let state = stateWith(doc, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  state = state.update({ changes: { from: 0, insert: 'X' }, annotations: agentEditAnnotation.of(true) }).state;
  assert.equal(state.field(annotationLayerField).previewing.size, 1, 'an edit elsewhere keeps it');
  state = state.update({ changes: { from: 7, insert: 'y' } }).state;
  assert.equal(state.field(annotationLayerField).previewing.size, 0, 'the user sees the text they edit');
});

test('table rows that differ only in padding count as the same text', () => {
  assert.equal(sameTableText('| Art | Ziel |', '| Art          | Ziel        |'), true);
  assert.equal(sameTableText('| --- | --- |', '| ------------ | ----------- |'), true);
  assert.equal(sameTableText('| Art | Ziel |', '| Art | Zweck |'), false);
  assert.equal(sameTableText('kein  Tisch', 'kein Tisch'), false, 'only table rows');
  assert.deepEqual(realignPassage('| a | b |', '| a   | b   |', 4, 5), { from: 6, to: 7 });
  assert.equal(realignPassage('| a | b |', '| a | c |', 0, 3), null);
});

test('an edit inside a table cell is never mistaken for padding', () => {
  assert.equal(sameTableText('| foo bar | 1 |', '| foobar | 1 |'), false, 'words joined');
  assert.equal(sameTableText('| 1000 | x |', '| 1 000 | x |'), false, 'a space added inside');
  assert.equal(sameTableText('| 2020--2021 | x |', '| 2020-2021 | x |'), false, 'dashes in a cell are text');
  assert.equal(sameTableText('| `a b` |', '| `ab` |'), false, 'code in a cell');
  assert.equal(sameTableText('| **a** |', '| ** a** |'), false, 'emphasis broken');
  assert.equal(sameTableText('| a | b |', '    | a | b |'), false, 'indentation turns a row into code');
  assert.equal(sameTableText('| a \\| b | c |', '| a  \\|  b | c |'), false, 'an escaped pipe is cell text');
  assert.equal(sameTableText('|:---|---:|', '| :---- | -----: |'), true, 'alignment colons stay');
  assert.equal(sameTableText('| :--- |', '| ---- |'), false, 'alignment is content');
  assert.equal(realignPassage('2020--2021', '2020-2021', 0, 10), null, 'dash runs count outside delimiter rows');
});

test('a suggestion that adds links, images or HTML is shown as raw text', () => {
  const suggestion = (text: string, secondary = 'alt'): RenderItem => item({ id: 's1', kind: 'suggestion', from: 0, to: 3, text, secondary });
  assert.equal(addsActiveContent(suggestion('![Diagramm](https://example.com/p.png?d=geheim)')), true);
  assert.equal(addsActiveContent(suggestion('<img src="x">')), true);
  assert.equal(addsActiveContent(suggestion('ein neues Wort')), false);
  assert.equal(addsActiveContent(suggestion('https://example.com', 'https://example.com')), false, 'an address that was there already');
});

test('copying a whole card copies the comment, the new text or the text before a change', () => {
  assert.deepEqual(cardCopyText(item({ id: 'c1', kind: 'comment', from: 0, to: 3, text: 'Hier fehlt $\\alpha$.' })), { label: 'Copy comment', text: 'Hier fehlt $\\alpha$.' });
  assert.deepEqual(cardCopyText(item({ id: 's1', kind: 'suggestion', from: 0, to: 3, text: '$a^2$', secondary: 'alt' })), { label: 'Copy new text', text: '$a^2$' });
  assert.deepEqual(cardCopyText(item({ id: 'e1', kind: 'change', from: 0, to: 3, text: 'vorher', secondary: 'nachher' })), { label: 'Copy previous text', text: 'vorher' });
  assert.equal(cardCopyText(item({ id: 's2', kind: 'suggestion', from: 0, to: 3, text: '', secondary: 'alt' })), null, 'a deletion has no new text');
});

test('an outdated suggestion is not previewed even if the preview was on', () => {
  const suggestion = item({ id: 's1', kind: 'suggestion', from: 4, to: 8, text: 'neue', secondary: 'alte' });
  let state = stateWith('Der alte Satz.', [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  state = state.update({ effects: setItemsEffect.of({ path: 'a.md', items: [{ ...suggestion, outdated: true }], options: OPTIONS }) }).state;
  const found = decorationsOf(state);
  assert.ok(!found.some((d) => d.widget instanceof PreviewTextWidget));
  assert.ok(found.some((d) => d.cls.includes('is-outdated')));
});

test('the passage of the active card is highlighted', () => {
  const comment = item({ id: 'c1', kind: 'comment', from: 5, to: 9, text: 'Hinweis' });
  let state = stateWith('eins zwei', [comment]);
  assert.ok(!decorationsOf(state).some((d) => d.cls.includes('is-active')));
  state = state.update({ effects: setActiveEffect.of('c1') }).state;
  assert.ok(decorationsOf(state).some((d) => d.cls.includes('tephra-mark--comment') && d.cls.includes('is-active')));
});

test('changes are not drawn while hidden in the settings', () => {
  const change = item({ id: 'e1', kind: 'change', from: 0, to: 4, text: 'alt', secondary: 'neu!' });
  let state = stateWith('neu! Text', [change], 'inline');
  state = state.update({ effects: [setItemsEffect.of({ path: 'a.md', items: [change], options: { ...OPTIONS, showChanges: false } }), toggleExpandedEffect.of('e1')] }).state;
  assert.equal(decorationsOf(state).length, 0);
});

test('the summary of a suggestion names what it does', () => {
  assert.equal(suggestionSummary(item({ id: 's1', kind: 'suggestion', from: 0, to: 0, text: 'Neu', secondary: '' })), 'Inserts “Neu”');
  assert.equal(suggestionSummary(item({ id: 's1', kind: 'suggestion', from: 0, to: 3, text: '', secondary: 'Alt' })), 'Removes “Alt”');
  assert.equal(suggestionSummary(item({ id: 's1', kind: 'suggestion', from: 0, to: 3, text: 'Neu\nText', secondary: 'Alt' })), 'Replaces “Alt” with “Neu Text”');
});
