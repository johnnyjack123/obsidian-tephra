import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { buildDecorations } from '../src/editor/decorations';
import { chooseLayout, stackEntries, type LayoutInput } from '../src/editor/marginLayout';
import {
  activeItemId,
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
import { CardWidget, PreviewBlockWidget, PreviewTextWidget, SuggestionTextWidget, suggestionSummary, type EditorActions } from '../src/editor/widgets';

const OPTIONS = { showChanges: true, commentsExpanded: false, agentName: 'Agent' };

function item(partial: Partial<RenderItem> & Pick<RenderItem, 'id' | 'kind' | 'from' | 'to'>): RenderItem {
  return { label: partial.id, revision: 1, text: '', secondary: '', note: '', outdated: false, revertible: false, idle: false, ...partial };
}

function stateWith(doc: string, items: RenderItem[], layout: CardLayout = 'margin'): EditorState {
  const state = EditorState.create({ doc, extensions: [annotationLayerField] });
  return state.update({ effects: [setItemsEffect.of({ path: 'a.md', items, options: OPTIONS }), setLayoutEffect.of(layout)] }).state;
}

const ACTIONS: EditorActions = {
  acceptSuggestion: () => undefined,
  rejectSuggestion: () => undefined,
  revertChange: () => undefined,
  keepChange: () => undefined,
  resolveComment: () => undefined,
  deleteComment: () => undefined,
  replyToComment: () => undefined,
  dismissPing: () => undefined,
  renderMarkdown: () => {
    throw new Error('not rendered in tests');
  },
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

test('new lines added at the end of a note are previewed as a block after the last line', () => {
  const doc = 'Erste Zeile';
  const suggestion = item({ id: 's1', kind: 'suggestion', from: doc.length, to: doc.length, text: '\n\nNeuer Absatz', secondary: '' });
  let state = stateWith(doc, [suggestion]);
  state = state.update({ effects: togglePreviewEffect.of('s1') }).state;
  const preview = decorationsOf(state).find((d) => d.widget instanceof PreviewBlockWidget);
  assert.ok(preview);
  assert.equal(preview.from, doc.length);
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
