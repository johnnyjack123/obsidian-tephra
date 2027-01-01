import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorSelection, EditorState, Text } from '@codemirror/state';
import { editorLivePreviewField } from 'obsidian';
import { buildDecorations } from '../src/editor/decorations';
import { NoteBlocks } from '../src/editor/previewRegion';
import { annotationLayerField, setItemsEffect, setLayoutEffect, toggleExpandedEffect, togglePreviewEffect, type CardLayout, type RenderItem } from '../src/editor/state';
import { CardWidget, DrawnBlockWidget, DrawnTextWidget, PreviewBlockWidget, SuggestionTextWidget, type EditorActions } from '../src/editor/widgets';

const OPTIONS = { showChanges: true, commentsExpanded: false, agentName: 'Agent' };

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

function blocksOf(doc: string): NoteBlocks {
  return NoteBlocks.of(Text.of(doc.split('\n')));
}

/** The passage drawn for the text `needle` (the first one after `after`) in `doc`, as the text it covers. */
function drawnText(doc: string, needle: string, options: { insert?: boolean; after?: string } = {}): { text: string; block: boolean } | null {
  const start = doc.indexOf(needle, options.after ? doc.indexOf(options.after) : 0);
  assert.ok(start >= 0, `${needle} not found`);
  const found = blocksOf(doc).drawnPassage(start, options.insert ? start : start + needle.length);
  return found && { text: doc.slice(found.from, found.to), block: found.block };
}

function item(partial: Partial<RenderItem> & Pick<RenderItem, 'id' | 'kind' | 'from' | 'to'>): RenderItem {
  return { label: partial.id, revision: 1, text: '', secondary: '', note: '', outdated: false, revertible: false, idle: false, ...partial };
}

function suggestion(doc: string, id: string, oldText: string, newText: string): RenderItem {
  const from = doc.indexOf(oldText);
  assert.ok(from >= 0, `${oldText} not found`);
  return item({ id, kind: 'suggestion', from, to: from + oldText.length, text: newText, secondary: oldText });
}

function stateWith(doc: string, items: RenderItem[], options: { live?: boolean; cursor?: number; layout?: CardLayout } = {}): EditorState {
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(options.cursor ?? 0),
    extensions: [annotationLayerField, editorLivePreviewField.init(() => options.live ?? true)],
  });
  return state.update({ effects: [setItemsEffect.of({ path: 'a.md', items, options: OPTIONS }), setLayoutEffect.of(options.layout ?? 'margin')] }).state;
}

interface Found {
  from: number;
  to: number;
  widget: unknown;
  cls: string;
  block: boolean;
}

function decorationsOf(state: EditorState): Found[] {
  const found: Found[] = [];
  const cursor = buildDecorations(state, ACTIONS).iter();
  while (cursor.value) {
    const spec = cursor.value.spec as { widget?: unknown; class?: string; block?: boolean };
    found.push({ from: cursor.from, to: cursor.to, widget: spec.widget, cls: spec.class ?? '', block: spec.block === true });
    cursor.next();
  }
  return found;
}

// ---------------------------------------------------------------------------
// What Obsidian draws in place of the text
// ---------------------------------------------------------------------------

test('a line holding only a display formula, and a formula block, are drawn as a whole', () => {
  assert.deepEqual(drawnText('Text\n\n$$x^2$$\n\nEnde', '2'), { text: '$$x^2$$', block: true });
  const doc = 'A\n\n$$\n\\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix}\n$$\n\nB';
  assert.deepEqual(drawnText(doc, '2'), { text: '$$\n\\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix}\n$$', block: true });
});

test('tables and callouts are drawn as a whole; plain quotes and code show as text', () => {
  const doc = [
    '| Name | Wert |',
    '| ---- | ---- |',
    '| Alpha | 12 |',
    '',
    '> [!note] Hinweis',
    '> ungefähr zwölf',
    '',
    '> ein Zitat mit zwölf',
    '',
    '```',
    '$$x$$ und $y$',
    '```',
  ].join('\n');
  assert.deepEqual(drawnText(doc, '12'), { text: '| Name | Wert |\n| ---- | ---- |\n| Alpha | 12 |', block: true });
  assert.deepEqual(drawnText(doc, 'zwölf'), { text: '> [!note] Hinweis\n> ungefähr zwölf', block: true });
  assert.equal(drawnText(doc, 'zwölf', { after: 'Zitat' }), null);
  assert.equal(drawnText(doc, '$y$'), null);
});

test('a formula or embed inside a line is drawn in its place; text added right next to it is not hidden', () => {
  const doc = 'Inline $a^2$ und ![[Bild.png]] und ![alt](b.png) hier.';
  assert.deepEqual(drawnText(doc, '$a^2$'), { text: '$a^2$', block: false });
  assert.deepEqual(drawnText(doc, '2'), { text: '$a^2$', block: false });
  assert.deepEqual(drawnText(doc, '^', { insert: true }), { text: '$a^2$', block: false });
  assert.equal(drawnText(doc, '$a', { insert: true }), null);
  assert.equal(drawnText(doc, ' und', { insert: true }), null);
  assert.deepEqual(drawnText(doc, 'Bild'), { text: '![[Bild.png]]', block: false });
  assert.deepEqual(drawnText(doc, 'b.png'), { text: '![alt](b.png)', block: false });
  assert.equal(drawnText(doc, 'Inline'), null);
});

test('code spans, escaped embeds and frontmatter show as text', () => {
  assert.equal(drawnText('a `$x$ ![[Bild.png]]` b', 'x'), null);
  assert.equal(drawnText('a `$x$ ![[Bild.png]]` b', 'Bild'), null);
  assert.equal(drawnText('a \\![[Bild.png]] b', 'Bild'), null);
  assert.equal(drawnText('---\nk: $$x$$\n---\n\nText', 'x'), null);
});

test('a passage across lines is drawn as the whole lines, widened to the table it reaches into', () => {
  assert.deepEqual(drawnText('Satz $a$ eins\nzwei drei\n\nEnde', '$a$ eins\nzwei'), { text: 'Satz $a$ eins\nzwei drei', block: true });
  const doc = 'Davor\n| A | B |\n| - | - |\n| 1 | 2 |\nDanach';
  assert.deepEqual(drawnText(doc, 'Davor\n| A'), { text: 'Davor\n| A | B |\n| - | - |\n| 1 | 2 |', block: true });
});

test('a preview inside a formula is drawn as the rendered line, not replaced in place behind the drawing', () => {
  const doc = 'Satz $x^2$ hier.\n\n$$x^2$$\n\nEnde';
  const blocks = blocksOf(doc);
  const inline = doc.indexOf('x^2');
  assert.deepEqual(blocks.previewRegions(inline, inline + 1, 'y').map((r) => [r.kind, doc.slice(r.from, r.to)]), [['block', 'Satz $x^2$ hier.']]);
  const display = doc.indexOf('x^2', doc.indexOf('$$'));
  assert.deepEqual(blocks.previewRegions(display, display + 1, 'y').map((r) => [r.kind, doc.slice(r.from, r.to)]), [['block', '$$x^2$$']]);
  assert.deepEqual(blocks.previewRegions(doc.indexOf('Satz'), doc.indexOf('Satz') + 4, 'Zeile').map((r) => r.kind), ['inline']);
});

// ---------------------------------------------------------------------------
// Suggestions and changes in them
// ---------------------------------------------------------------------------

test('a suggestion in a display formula is drawn with the formula in place of what Obsidian draws there', () => {
  const doc = 'Text\n\n$$x^2$$\n\nEnde';
  const found = decorationsOf(stateWith(doc, [suggestion(doc, 's1', 'x^2', 'x^3')]));
  const drawn = found.filter((d) => d.widget instanceof DrawnBlockWidget);
  assert.equal(drawn.length, 1);
  assert.deepEqual([drawn[0].from, drawn[0].to, drawn[0].block], [6, 13, true]);
  const widget = drawn[0].widget as DrawnBlockWidget;
  assert.equal(widget.markdown, '$$x^2$$');
  assert.equal(widget.mode, 'old');
  assert.deepEqual(widget.proposals.map((p) => p.markdown), ['$$x^3$$']);
  assert.ok(!found.some((d) => d.cls.includes('suggestion-old') || d.widget instanceof SuggestionTextWidget), 'no marks behind the drawing');
});

test('with the cursor in the formula, or in source mode, the usual marks show', () => {
  const doc = 'Text\n\n$$x^2$$\n\nEnde';
  const items = [suggestion(doc, 's1', 'x^2', 'x^3')];
  for (const state of [stateWith(doc, items, { cursor: doc.indexOf('x^2') }), stateWith(doc, items, { live: false })]) {
    const found = decorationsOf(state);
    assert.ok(!found.some((d) => d.widget instanceof DrawnBlockWidget));
    assert.ok(found.some((d) => d.cls.includes('tephra-mark--suggestion-old')));
    assert.ok(found.some((d) => d.widget instanceof SuggestionTextWidget));
  }
});

test('suggestions in one table are drawn together: the table once, then each version of it', () => {
  const doc = 'Davor\n\n| Name | Wert |\n| ---- | ---- |\n| Alpha | 12 |\n| Beta | 7 |\n\nDanach';
  const items = [suggestion(doc, 's1', '| Alpha | 12 |', '| Alpha | 13 |'), suggestion(doc, 's2', '| Beta | 7 |', '| Beta | 8 |')];
  const drawn = decorationsOf(stateWith(doc, items)).filter((d) => d.widget instanceof DrawnBlockWidget);
  assert.equal(drawn.length, 1);
  const widget = drawn[0].widget as DrawnBlockWidget;
  assert.equal(doc.slice(drawn[0].from, drawn[0].to), widget.markdown);
  assert.deepEqual(
    widget.proposals.map((p) => [p.item.id, p.markdown]),
    [
      ['s1', '| Name | Wert |\n| ---- | ---- |\n| Alpha | 13 |\n| Beta | 7 |'],
      ['s2', '| Name | Wert |\n| ---- | ---- |\n| Alpha | 12 |\n| Beta | 8 |'],
    ],
  );
});

test('a previewed suggestion in a table leaves no drawn block over its preview', () => {
  const doc = 'Davor\n\n| Name | Wert |\n| ---- | ---- |\n| Alpha | 12 |\n| Beta | 7 |\n\nDanach';
  const items = [suggestion(doc, 's1', '| Alpha | 12 |', '| Alpha | 13 |'), suggestion(doc, 's2', '| Beta | 7 |', '| Beta | 8 |')];
  const state = stateWith(doc, items).update({ effects: togglePreviewEffect.of('s1') }).state;
  const found = decorationsOf(state);
  assert.ok(found.some((d) => d.widget instanceof PreviewBlockWidget));
  assert.ok(!found.some((d) => d.widget instanceof DrawnBlockWidget));
});

test('a formula inside a line is drawn struck through, with the new one right after it', () => {
  const doc = 'Inline $a^2$ hier.';
  const found = decorationsOf(stateWith(doc, [suggestion(doc, 's1', '$a^2$', '$a^3$')]));
  const old = found.find((d) => d.widget instanceof DrawnTextWidget);
  assert.ok(old);
  assert.deepEqual([old.from, old.to, (old.widget as DrawnTextWidget).source], [7, 12, '$a^2$']);
  const proposed = found.find((d) => d.widget instanceof SuggestionTextWidget);
  assert.ok(proposed);
  assert.equal(proposed.from, 12);
  assert.equal((proposed.widget as unknown as { text: string }).text, '$a^3$');
  assert.ok(!found.some((d) => d.cls.includes('suggestion-old')), 'no mark behind the drawing');
});

test('a change in a formula is drawn as changed text', () => {
  const doc = 'A\n\n$$x^3$$\n\nB';
  const from = doc.indexOf('x^3');
  const change = item({ id: 'c1', kind: 'change', from, to: from + 3, text: 'x^2', secondary: 'x^3' });
  const drawn = decorationsOf(stateWith(doc, [change])).filter((d) => d.widget instanceof DrawnBlockWidget);
  assert.equal(drawn.length, 1);
  const widget = drawn[0].widget as DrawnBlockWidget;
  assert.deepEqual([widget.mode, widget.markdown, widget.proposals.length], ['change', '$$x^3$$', 0]);
});

test('a card below a drawn block goes after it, not into it', () => {
  const doc = 'Text\n\n$$x^2$$\n\nEnde';
  const state = stateWith(doc, [suggestion(doc, 's1', 'x^2', 'x^3')], { layout: 'inline' }).update({ effects: toggleExpandedEffect.of('s1') }).state;
  const found = decorationsOf(state);
  const drawn = found.find((d) => d.widget instanceof DrawnBlockWidget);
  const card = found.find((d) => d.widget instanceof CardWidget);
  assert.ok(drawn && card);
  assert.equal(card.from, drawn.to);
});
