import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorSelection, EditorState, Text } from '@codemirror/state';
import { editorLivePreviewField } from 'obsidian';
import { buildDecorations } from '../src/editor/decorations';
import { NoteBlocks } from '../src/editor/previewRegion';
import { annotationLayerField, setItemsEffect, setLayoutEffect, toggleExpandedEffect, togglePreviewEffect, type CardLayout, type RenderItem } from '../src/editor/state';
import {
  CardWidget,
  ChangeRemovalWidget,
  DrawnBlockWidget,
  DrawnTextWidget,
  PingWidget,
  PreviewBlockWidget,
  PreviewTextWidget,
  SuggestionBlockWidget,
  SuggestionTextWidget,
  type EditorActions,
} from '../src/editor/widgets';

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
  const doc = 'Davor\n\n| A | B |\n| - | - |\n| 1 | 2 |\nDanach';
  assert.deepEqual(drawnText(doc, 'Davor\n\n| A'), { text: 'Davor\n\n| A | B |\n| - | - |\n| 1 | 2 |', block: true });
  // A line break at the end of a passage does not reach into the line after it.
  assert.equal(drawnText(doc, 'Davor\n\n'), null);
});

test('only what Obsidian draws as a table counts: a header at the line start, a delimiter line, not right after a paragraph', () => {
  assert.equal(drawnText('|x| ist der Betrag von x.', 'Betrag'), null);
  assert.equal(drawnText('Text\n\n| a | b |\n| c | d |', 'c'), null, 'no delimiter line');
  assert.equal(drawnText('Text\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |', '1'), null, 'indented');
  assert.equal(drawnText('- item\n  | a | b |\n  | - | - |\n  | 1 | 2 |', '1'), null, 'in a list');
  assert.equal(drawnText('Absatz\n| a | b |\n| - | - |\n| 1 | 2 |', '1'), null, 'right after a paragraph');
  assert.deepEqual(drawnText('# Titel\n| a | b |\n| - | - |\n| 1 | 2 |', '1'), { text: '| a | b |\n| - | - |\n| 1 | 2 |', block: true }, 'right after a heading');
  assert.deepEqual(
    drawnText('Text\n\n| a | b |\n| :-- | --: |\n| 1 | 2 |\n  | 3 | 4 |', '1'),
    { text: '| a | b |\n| :-- | --: |\n| 1 | 2 |\n  | 3 | 4 |', block: true },
    'widened to the lines of the run, so no part of the table is drawn twice',
  );
});

test('a callout is drawn with the lines that continue it without `>`, up to a blank line, heading or list', () => {
  const doc = '> [!note] Titel\n> Text\nweiter ohne Zeichen\n| a | b |\n\n> [!tip]\n> x\n## H\n\n> [!tip]\n> y\n- Punkt';
  const first = { text: '> [!note] Titel\n> Text\nweiter ohne Zeichen\n| a | b |', block: true };
  assert.deepEqual(drawnText(doc, 'Text'), first);
  assert.deepEqual(drawnText(doc, 'ohne'), first);
  assert.deepEqual(drawnText(doc, 'b |'), first);
  assert.equal(drawnText(doc, 'H', { after: '## ' }), null);
  assert.equal(drawnText(doc, 'Punkt'), null);
});

test('a formula across the lines of a plain quote, and an embed alone on its line, are drawn as blocks', () => {
  assert.deepEqual(drawnText('Text\n\n> Zitat\n> $$\n> x^2\n> $$\n\nEnde', 'x^2'), { text: '> Zitat\n> $$\n> x^2\n> $$', block: true });
  assert.equal(drawnText('Text\n\n> Zitat mit x^2\n\nEnde', 'x^2'), null);
  assert.deepEqual(drawnText('Text\n\n![[Ziel]]\n\nEnde', 'Ziel'), { text: '![[Ziel]]', block: true });
  assert.deepEqual(drawnText('Text\n\n![[Ziel]]  \n\nEnde', 'Ziel'), { text: '![[Ziel]]  ', block: true });
  assert.deepEqual(drawnText('Text\n\n- ![[Ziel]]\n\nEnde', 'Ziel'), { text: '![[Ziel]]', block: false });
});

test('after a code fence that is never closed, and in a part reaching into the frontmatter, nothing is drawn', () => {
  const doc = 'Text\n\n```js\n| 1 | 2 |\n| - | - |\n$y$ hier';
  assert.equal(drawnText(doc, '2'), null);
  assert.equal(drawnText(doc, 'y'), null);
  assert.equal(drawnText('---\ntitle: x\n---\n| a | b |\n| - | - |\n| 1 | 2 |', 'x\n---\n| a'), null);
  assert.deepEqual(drawnText('---\ntitle: x\n---\n| a | b |\n| - | - |\n| 1 | 2 |', '2'), { text: '| a | b |\n| - | - |\n| 1 | 2 |', block: true });
});

test('an embed after an escaped backslash is drawn; an escaped embed is not', () => {
  assert.deepEqual(drawnText('a \\\\![[Bild.png]] b', 'Bild'), { text: '![[Bild.png]]', block: false });
  assert.equal(drawnText('a \\\\\\![[Bild.png]] b', 'Bild'), null);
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

test('lines added right after a formula or table, or before a table, stay a block between the lines in live preview', () => {
  const doc = 'Koordinatenform:\n$$x + 3y - 4z = 7$$\nFür den umgekehrten Weg.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nEnde';
  const afterFormula = doc.indexOf('= 7$$') + 5;
  const tableStart = doc.indexOf('| a |');
  const tableEnd = doc.indexOf('| 1 | 2 |') + 9;
  const items = [
    item({ id: 's1', kind: 'suggestion', from: afterFormula, to: afterFormula, text: '\n> **Probe:** $2+9-4=7$' }),
    item({ id: 's2', kind: 'suggestion', from: tableEnd, to: tableEnd, text: '\n\nZwischen den Blöcken.' }),
    item({ id: 's3', kind: 'suggestion', from: tableStart, to: tableStart, text: 'Neue Zeile davor\n\n' }),
  ];
  const found = decorationsOf(stateWith(doc, items, { cursor: doc.length }));
  assert.ok(!found.some((d) => d.widget instanceof DrawnBlockWidget), 'neither the formula nor the table is struck through');
  assert.equal(found.filter((d) => d.widget instanceof SuggestionBlockWidget).length, 3);
});

test('text a change removed at the edge of a table is marked on a line of its own beside it, not by drawing the table', () => {
  const doc = 'Text\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nEnde';
  const end = doc.indexOf('| 1 | 2 |') + 9;
  const change = item({ id: 'c1', kind: 'change', from: end, to: end, text: '\nweg', secondary: '' });
  const found = decorationsOf(stateWith(doc, [change]));
  assert.ok(!found.some((d) => d.widget instanceof DrawnBlockWidget));
  const removal = found.find((d) => d.widget instanceof ChangeRemovalWidget);
  assert.ok(removal);
  assert.deepEqual([removal.from, removal.block], [end, true]);
  const source = decorationsOf(stateWith(doc, [change], { live: false })).find((d) => d.widget instanceof ChangeRemovalWidget);
  assert.equal(source?.block, false, 'in source mode it stays in the line');
});

test('other suggestions on the lines a drawn block takes along are drawn in it, not hidden behind it', () => {
  const doc = 'Satz $a$ eins\nzwei drei\n\nEnde';
  const s1 = item({ id: 's1', kind: 'suggestion', from: 0, to: doc.indexOf(' drei'), text: 'Neu', secondary: 'anders', outdated: true });
  const s2 = suggestion(doc, 's2', 'drei', 'vier');
  const found = decorationsOf(stateWith(doc, [s1, s2], { cursor: doc.length }));
  const drawn = found.filter((d) => d.widget instanceof DrawnBlockWidget);
  assert.equal(drawn.length, 1);
  assert.deepEqual(
    (drawn[0].widget as DrawnBlockWidget).proposals.map((p) => [p.item.id, p.markdown]),
    [
      ['s1', 'Neu drei'],
      ['s2', 'Satz $a$ eins\nzwei vier'],
    ],
  );
  assert.ok(!found.some((d) => d.cls.includes('suggestion-old') || d.widget instanceof SuggestionTextWidget), 'nothing left behind the block');

  const table = 'Text\n\n| a | b |\n|---|---|\n| 1 | 2 |\nDanach hier\n\nEnde';
  const from = table.indexOf('2 |');
  const reaching = item({ id: 's1', kind: 'suggestion', from, to: table.indexOf(' hier'), text: '3', secondary: 'x', outdated: true });
  const inLine = suggestion(table, 's2', 'hier', 'dort');
  const widget = decorationsOf(stateWith(table, [reaching, inLine], { cursor: table.length })).find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined;
  assert.deepEqual(widget?.proposals.map((p) => p.item.id), ['s1', 's2']);
});

test('a change across plain lines draws only the formula in it; the rest keeps its marks, and suggestions there show', () => {
  const doc = 'Start\n\n## Recherche\nDie Formel $E=mc^2$ gilt.\nQuelle: x\nNoch ein Satz.\n\nEnde';
  const from = doc.indexOf('## Recherche');
  const to = doc.indexOf('Satz.') + 5;
  const c1 = item({ id: 'c1', kind: 'change', from, to, text: '', secondary: doc.slice(from, to) });
  const s2 = suggestion(doc, 's2', 'Noch', 'Nur');
  const found = decorationsOf(stateWith(doc, [c1, s2]));
  assert.ok(!found.some((d) => d.widget instanceof DrawnBlockWidget));
  const formula = found.find((d) => d.widget instanceof DrawnTextWidget);
  assert.ok(formula);
  assert.equal(doc.slice(formula.from, formula.to), '$E=mc^2$');
  assert.deepEqual(
    found.filter((d) => d.cls.includes('tephra-mark--change')).map((d) => doc.slice(d.from, d.to)),
    ['## Recherche\nDie Formel ', ' gilt.\nQuelle: x\nNoch ein Satz.'],
  );
  assert.ok(found.some((d) => d.cls.includes('tephra-mark--suggestion-old') && doc.slice(d.from, d.to) === 'Noch'));
});

test('a change in a table that a suggestion also replaces is marked on the table as it reads, and named for screen readers', () => {
  const doc = 'Davor\n\n| Name | Wert |\n| ---- | ---- |\n| Alpha | 12 |\n| Beta | 7 |\n\nDanach';
  const from = doc.indexOf('12');
  const c1 = item({ id: 'c1', kind: 'change', from, to: from + 2, text: '11', secondary: '12' });
  const s1 = suggestion(doc, 's1', '| Beta | 7 |', '| Beta | 8 |');
  const widget = decorationsOf(stateWith(doc, [c1, s1])).find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined;
  assert.ok(widget);
  assert.deepEqual([widget.mode, widget.current.changed], ['old', true]);
  assert.match(widget.current.label, /s1.*c1/);
});

test('a cursor right after the text drawn with a formula keeps it drawn; inside that text only the formula is drawn; at the formula, the text shows', () => {
  const doc = 'Satz $a + b$ und mehr.';
  const s1 = item({ id: 's1', kind: 'suggestion', from: 5, to: doc.indexOf(' mehr'), text: '$c$ oder', secondary: 'x', outdated: true });
  const drawnAt = (cursor: number): string | null => {
    const found = decorationsOf(stateWith(doc, [s1], { cursor })).find((d) => d.widget instanceof DrawnTextWidget);
    return found ? doc.slice(found.from, found.to) : null;
  };
  assert.equal(drawnAt(doc.indexOf(' mehr')), '$a + b$ und', 'at the end of the passage');
  assert.equal(drawnAt(doc.indexOf('nd ')), '$a + b$', 'inside the text drawn with the formula, which Obsidian still draws');
  assert.equal(drawnAt(doc.indexOf(' und')), null, 'at the formula\u2019s edge');
  assert.equal(drawnAt(0), '$a + b$ und');
});

test('a table a suggestion only adds a row to is not struck through, and a callout line it continues is drawn too', () => {
  const doc = 'Davor\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> [!note] Hinweis\n> Inhalt\n\nDanach';
  const tableEnd = doc.indexOf('| 1 | 2 |') + 9;
  const quoteEnd = doc.indexOf('> Inhalt') + 8;
  const items = [
    item({ id: 's1', kind: 'suggestion', from: tableEnd, to: tableEnd, text: '\n| 3 | 4 |' }),
    item({ id: 's2', kind: 'suggestion', from: quoteEnd, to: quoteEnd, text: '\nmehr Inhalt' }),
  ];
  const widgets = decorationsOf(stateWith(doc, items)).flatMap((d) => (d.widget instanceof DrawnBlockWidget ? [d.widget] : []));
  assert.deepEqual(
    widgets.map((w) => [w.mode, w.proposals.map((p) => p.markdown)]),
    [
      ['kept', ['| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |']],
      ['kept', ['> [!note] Hinweis\n> Inhalt\nmehr Inhalt']],
    ],
  );
  assert.ok(widgets.every((w) => w.estimatedHeight > 0));
});

test('deleting a whole line with a formula draws only that line; the line break does not pull the next line up', () => {
  const doc = 'Erste Zeile\nFormel $x^2$ hier\nDritte Zeile';
  const found = decorationsOf(stateWith(doc, [suggestion(doc, 's1', 'Formel $x^2$ hier\n', '')]));
  const drawn = found.find((d) => d.widget instanceof DrawnTextWidget);
  assert.ok(drawn);
  assert.equal(doc.slice(drawn.from, drawn.to), 'Formel $x^2$ hier');
  assert.ok(!found.some((d) => d.widget instanceof SuggestionTextWidget), 'nothing replaces it');
  const table = 'Text\n\n| a | b |\n|---|---|\n| 3 | 4 |\n## Danach';
  const widget = decorationsOf(stateWith(table, [suggestion(table, 's1', '| 3 | 4 |\n', '')])).find((d) => d.widget instanceof DrawnBlockWidget);
  assert.ok(widget);
  assert.equal(table.slice(widget.from, widget.to), '| a | b |\n|---|---|\n| 3 | 4 |', 'the heading below stays out');
  const formula = 'Text\n$$x^2$$\n\nEnde';
  const removed = decorationsOf(stateWith(formula, [suggestion(formula, 's1', '\n$$x^2$$', '')], { cursor: formula.length })).find((d) => d.widget instanceof DrawnBlockWidget);
  assert.deepEqual((removed?.widget as DrawnBlockWidget | undefined)?.proposals.map((p) => p.markdown), [''], 'a removal with the line break before it');
});

test('replacing only the line break before a table draws both lines', () => {
  const doc = '# H\n| a | b |\n| - | - |\n| 1 | 2 |\n\nEnde';
  const from = doc.indexOf('\n');
  const s1 = item({ id: 's1', kind: 'suggestion', from, to: from + 1, text: ' ', secondary: '\n' });
  const widget = decorationsOf(stateWith(doc, [s1], { cursor: doc.length })).find((d) => d.widget instanceof DrawnBlockWidget);
  assert.ok(widget);
  assert.equal(doc.slice(widget.from, widget.to), '# H\n| a | b |\n| - | - |\n| 1 | 2 |');
  assert.deepEqual((widget.widget as DrawnBlockWidget).proposals.map((p) => p.markdown), ['# H | a | b |\n| - | - |\n| 1 | 2 |']);
});

test('a tap on a formula drawn with text before it puts the cursor at the formula', () => {
  const doc = 'Satz und $a$ hier.';
  const found = decorationsOf(stateWith(doc, [suggestion(doc, 's1', 'und $a$', 'oder $b$')]));
  const drawn = found.find((d) => d.widget instanceof DrawnTextWidget);
  assert.ok(drawn);
  const widget = drawn.widget as DrawnTextWidget;
  const tapped = drawn.from + widget.revealAt;
  assert.equal(doc.slice(tapped, tapped + 3), '$a$');
  assert.ok(!decorationsOf(stateWith(doc, [suggestion(doc, 's1', 'und $a$', 'oder $b$')], { cursor: tapped })).some((d) => d.widget instanceof DrawnTextWidget), 'there the text shows');
});

test('lines, removal markers and pings inside a drawn block are drawn with it or before it, not hidden', () => {
  const doc = 'Satz $a$ eins\nzwei drei\n\nEnde';
  const s1 = item({ id: 's1', kind: 'suggestion', from: 5, to: doc.indexOf(' drei'), text: 'X', secondary: 'anders', outdated: true });
  const lineEnd = doc.indexOf('\n');
  const s2 = item({ id: 's2', kind: 'suggestion', from: lineEnd, to: lineEnd, text: '\nNeue Zeile' });
  const ping = item({ id: 'p1', kind: 'ping', from: doc.indexOf('zwei'), to: doc.indexOf('zwei') + 4, text: 'Hier' });
  const found = decorationsOf(stateWith(doc, [s1, s2, ping], { cursor: doc.length }));
  const drawn = found.find((d) => d.widget instanceof DrawnBlockWidget);
  assert.ok(drawn);
  assert.deepEqual((drawn.widget as DrawnBlockWidget).proposals.map((p) => [p.item.id, p.markdown]), [
    ['s1', 'Satz X drei'],
    ['s2', 'Satz $a$ eins\nNeue Zeile\nzwei drei'],
  ]);
  assert.ok(!found.some((d) => d.widget instanceof SuggestionBlockWidget));
  const pinged = found.find((d) => d.widget instanceof PingWidget);
  assert.deepEqual([pinged?.from, pinged?.block], [drawn.from, true], 'the ping stands before the block');

  const table = 'Text\n\n| a | b |\n|---|---|\n| 1 | 2 |\nDanach hier\n\nEnde';
  const end = table.indexOf('| 1 | 2 |') + 9;
  const reaching = item({ id: 's1', kind: 'suggestion', from: table.indexOf('2 |'), to: table.indexOf(' hier'), text: '3', secondary: 'x', outdated: true });
  const removal = item({ id: 'c1', kind: 'change', from: end, to: end, text: '\nweg', secondary: '' });
  const result = decorationsOf(stateWith(table, [reaching, removal], { cursor: table.length }));
  const block = result.find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined;
  assert.ok(block?.current.changed, 'the removal is drawn with the block');
  assert.match(block.current.label, /c1/);
  assert.ok(!result.some((d) => d.widget instanceof ChangeRemovalWidget));
});

test('lines added after a line that continues a callout are drawn with the callout', () => {
  const doc = 'Text\n\n> [!note] T\n> a\nweiter1\nweiter2\n\nEnde';
  const after = doc.indexOf('weiter1') + 7;
  const s1 = item({ id: 's1', kind: 'suggestion', from: after, to: after, text: '\nneue Zeile' });
  const widget = decorationsOf(stateWith(doc, [s1])).find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined;
  assert.deepEqual(widget?.proposals.map((p) => p.markdown), ['> [!note] T\n> a\nweiter1\nneue Zeile\nweiter2']);
  assert.equal(blocksOf(doc).blockEnd(doc.indexOf('> a')), doc.indexOf('weiter2') + 7, 'a card goes below the whole callout');
});

test('a suggestion reaching from the frontmatter into a drawn table shows its new text with the table and a mark before it', () => {
  const doc = '---\ntitle: x\n---\n| a | b |\n| - | - |\n| 1 | 2 |\n\nEnde';
  const s1 = suggestion(doc, 's1', '| 1 | 2 |', '| 1 | 3 |');
  const s2 = item({ id: 's2', kind: 'suggestion', from: doc.indexOf('x\n'), to: doc.indexOf('| a') + 3, text: 'y', secondary: 'z', outdated: true });
  const found = decorationsOf(stateWith(doc, [s1, s2], { cursor: doc.length }));
  const drawn = found.find((d) => d.widget instanceof DrawnBlockWidget);
  const widget = drawn?.widget as DrawnBlockWidget | undefined;
  assert.deepEqual(widget?.proposals.map((p) => [p.item.id, p.markdown.split('\n')[0]]), [
    ['s1', '| a | b |'],
    ['s2', 'y | b |'],
  ]);
  assert.ok(!found.some((d) => d.widget instanceof SuggestionTextWidget && drawn && d.from >= drawn.from && d.from <= drawn.to), 'nothing is left under the table');
  assert.ok(found.some((d) => d.cls.includes('suggestion-old') && d.from === doc.indexOf('x\n')), 'the frontmatter keeps a mark');
});

test('the labels name suggestions that replace and suggestions that add apart', () => {
  const doc = 'Davor\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nDanach';
  const end = doc.indexOf('| 1 | 2 |') + 9;
  const s1 = suggestion(doc, 's1', '| 1 | 2 |', '| 1 | 3 |');
  const s2 = item({ id: 's2', kind: 'suggestion', from: end, to: end, text: '\n| 5 | 6 |' });
  const widget = decorationsOf(stateWith(doc, [s1, s2])).find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined;
  assert.ok(widget);
  assert.equal(widget.mode, 'old');
  assert.match(widget.current.label, /s1[^;]*;[^;]*s2/);
});

test('images and indented embeds stay in the line; other embeds alone on a line are blocks; no table after a rule or fenced block', () => {
  assert.deepEqual(drawnText('Text\n\n![[pic.png]]\n\nEnde', 'pic'), { text: '![[pic.png]]', block: false });
  assert.deepEqual(drawnText('Text\n\n![](Pic.JPG)\n\nEnde', 'Pic'), { text: '![](Pic.JPG)', block: false });
  assert.deepEqual(drawnText('Text\n\n  ![[Ziel]]\n\nEnde', 'Ziel'), { text: '![[Ziel]]', block: false });
  for (const embed of ['![[x.canvas]]', '![[doc.pdf]]', '![](Ziel.md)', '![[Ziel#Teil|Name]]']) {
    assert.deepEqual(drawnText(`Text\n\n${embed}\n\nEnde`, embed.slice(3, 6)), { text: embed, block: true }, embed);
  }
  assert.equal(drawnText('Text\n\n---\n| a | b |\n| - | - |', 'b'), null);
  assert.equal(drawnText('Text\n\n$$\nx\n$$\n| a | b |\n| - | - |', 'b'), null);
  assert.equal(drawnText('Text\n\n```\ncode\n```\n| a | b |\n| - | - |', 'b'), null);
});

test('long lines of unclosed brackets or dashes are read quickly', () => {
  const started = Date.now();
  const brackets = `${'![[x '.repeat(20000)}\n`;
  assert.equal(blocksOf(brackets).drawnPassage(5, 6), null);
  const dashes = `Text\n\n| a |\n|${'-'.repeat(50000)}x\nEnde`;
  assert.equal(drawnText(dashes, 'a'), null);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test('many formulas in one change are merged quickly, also with the whole note selected', () => {
  const lines = Array.from({ length: 20000 }, (_, i) => `Zeile ${i} mit $a_${i}$ und Text`);
  const doc = lines.join('\n');
  const change = item({ id: 'c1', kind: 'change', from: 0, to: doc.length, text: doc, secondary: '' });
  const started = Date.now();
  const state = stateWith(doc, [change]);
  const found = decorationsOf(state).filter((d) => d.widget instanceof DrawnTextWidget);
  assert.equal(found.length, 20000);
  decorationsOf(state.update({ selection: EditorSelection.single(0, doc.length) }).state);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test('a preview in a line a drawn block would take along keeps the block from being drawn', () => {
  const doc = 'Satz $a$ eins\nzwei drei\n\nEnde';
  const s1 = item({ id: 's1', kind: 'suggestion', from: 5, to: doc.indexOf(' drei'), text: 'X', secondary: 'anders', outdated: true });
  const s2 = suggestion(doc, 's2', 'drei', 'vier');
  const state = stateWith(doc, [s1, s2], { cursor: doc.length }).update({ effects: togglePreviewEffect.of('s2') }).state;
  const found = decorationsOf(state);
  assert.ok(found.some((d) => d.widget instanceof PreviewTextWidget), 'the preview shows');
  assert.ok(!found.some((d) => d.widget instanceof DrawnBlockWidget), 'no block covers it');
});

test('a formula block in the lines that continue a callout belongs to the callout for cards and previews', () => {
  const doc = 'Text\n\n> [!note] T\n$$\nx^2\n$$\nweiter\n\nEnde';
  const blocks = blocksOf(doc);
  assert.equal(blocks.blockEnd(doc.indexOf('x^2')), doc.indexOf('weiter') + 6);
  assert.deepEqual(drawnText(doc, 'x^2'), { text: '> [!note] T\n$$\nx^2\n$$\nweiter', block: true });
});

test('removing the blank line before a table shows the table becoming part of the line above', () => {
  const doc = 'Davor\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\nEnde';
  for (const from of [5, 6]) {
    const s1 = item({ id: 's1', kind: 'suggestion', from, to: from + 1, text: '', secondary: '\n' });
    const widget = decorationsOf(stateWith(doc, [s1], { cursor: doc.length })).find((d) => d.widget instanceof DrawnBlockWidget);
    assert.ok(widget, `removing the line break at ${from}`);
    assert.equal(doc.slice(widget.from, widget.to), 'Davor\n\n| a | b |\n| - | - |\n| 1 | 2 |');
    assert.deepEqual((widget.widget as DrawnBlockWidget).proposals.map((p) => p.markdown), ['Davor\n| a | b |\n| - | - |\n| 1 | 2 |']);
  }
});

test('a long table shows only the rows a suggestion changes below its header', () => {
  const rows = Array.from({ length: 30 }, (_, i) => `| ${i} | x |`);
  const doc = ['Text', '', '| n | v |', '| - | - |', ...rows, '', 'Ende'].join('\n');
  const s1 = suggestion(doc, 's1', '| 10 | x |', '| 10 | y |');
  const s2 = suggestion(doc, 's2', '| 0 | x |', '| 0 | z |');
  const widget = decorationsOf(stateWith(doc, [s1, s2])).find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined;
  assert.ok(widget);
  assert.equal(widget.markdown.split('\n').length, 32, 'the table as it reads stays whole');
  assert.deepEqual(widget.proposals.map((p) => p.markdown), ['| n | v |\n| - | - |\n| … |\n| 10 | y |\n| … |', '| n | v |\n| - | - |\n| 0 | z |\n| … |']);
});

test('the labels speak of several suggestions and changes in the plural', () => {
  const doc = 'Davor\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nDanach';
  const s1 = suggestion(doc, 's1', '| 1 | 2 |', '| 1 | 3 |');
  const s2 = suggestion(doc, 's2', '| a | b |', '| a | c |');
  const widget = decorationsOf(stateWith(doc, [s1, s2])).find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined;
  assert.equal(widget?.current.label, 'Text that suggestions s1, s2 replace');
});

test('an external image stays in the line; angle brackets make a block; a short delimiter row still makes a table', () => {
  assert.deepEqual(drawnText('Text\n\n![](https://example.com/image?id=3)\n\nEnde', 'example'), { text: '![](https://example.com/image?id=3)', block: false });
  assert.deepEqual(drawnText('Text\n\n![](<mein bild.png>)\n\nEnde', 'mein'), { text: '![](<mein bild.png>)', block: true });
  assert.deepEqual(drawnText('Text\n\n| a | b |\n| - |\n| 1 | 2 |\n\nEnde', '1'), { text: '| a | b |\n| - |\n| 1 | 2 |', block: true });
});

test('formulas in indented code and inside inline HTML stay text; those in lists, comments of Obsidian and around HTML are drawn', () => {
  assert.equal(drawnText('Absatz\n\n    Code $y^2$ hier\n\nEnde', 'y^2'), null);
  assert.equal(drawnText('## H\n    nach Kopf $i$\n\nEnde', '$i$'), null);
  assert.deepEqual(drawnText('Absatz\n    weiter $y^2$\n\nEnde', 'y^2'), { text: '$y^2$', block: false }, 'right after a paragraph the line goes on with it');
  assert.deepEqual(drawnText('- Punkt\n\n    weiter $f$ hier\n\n    noch $g$', '$g$'), { text: '$g$', block: false }, 'in a list');
  assert.equal(drawnText('Text <b>fett $c$</b> mitte', '$c$'), null);
  assert.equal(drawnText('<!-- Kommentar $j$ -->', '$j$'), null);
  assert.deepEqual(drawnText('<b>x</b> $d$ danach', '$d$'), { text: '$d$', block: false });
  assert.deepEqual(drawnText('%% Kommentar $y^2$ %%', 'y^2'), { text: '$y^2$', block: false });
});

test('fenced blocks are read only as far as needed, with the same result', () => {
  const doc = ['Text $a$', '```', 'code $b$', '```', '$$', 'x', '$$', 'Rest $c$', '```', 'offen $d$'].join('\n');
  const lazy = blocksOf(doc);
  assert.deepEqual(lazy.drawnPassage(doc.indexOf('$a$') + 1, doc.indexOf('$a$') + 2)?.block, false);
  assert.equal(lazy.drawnPassage(doc.indexOf('$b$') + 1, doc.indexOf('$b$') + 2), null, 'code');
  assert.deepEqual(drawnText(doc, 'x', { after: '$$' }), { text: '$$\nx\n$$', block: true });
  assert.deepEqual(lazy.drawnPassage(doc.indexOf('$c$') + 1, doc.indexOf('$c$') + 2)?.block, false);
  assert.equal(lazy.inUnclosedCode(doc.indexOf('offen')), true);
  assert.equal(blocksOf(doc).inUnclosedCode(doc.indexOf('Rest')), false, 'asked first about a line above the open fence');
});

test('in source mode a suggestion inside an inline formula is previewed in place', () => {
  const doc = 'Satz $x^2$ hier.';
  const at = doc.indexOf('x^2');
  assert.deepEqual(blocksOf(doc).previewRegions(at, at + 1, 'y', false), [{ kind: 'inline', from: at, to: at + 1 }]);
});

test('lines of only spaces in a long indented block are read quickly', () => {
  const lines = ['- Punkt'];
  for (let i = 0; i < 3000; i++) {
    lines.push(`    - Unterpunkt ${i} mit $x_${i}$`, '\t');
  }
  const doc = lines.join('\n');
  const change = item({ id: 'c1', kind: 'change', from: 0, to: doc.length, text: doc, secondary: '' });
  const started = Date.now();
  decorationsOf(stateWith(doc, [change]));
  assert.ok(Date.now() - started < 1500, `took ${Date.now() - started} ms`);
});

test('with the cursor on a line drawn along with a table, the table is still drawn on its own', () => {
  const doc = 'Text\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nDanach steht hier';
  const from = doc.indexOf('2 |');
  const s1 = item({ id: 's1', kind: 'suggestion', from, to: doc.indexOf(' steht'), text: '3 |\nDanach', secondary: '2 |\n\nDanach' });
  const found = decorationsOf(stateWith(doc, [s1], { cursor: doc.length }));
  const drawn = found.find((d) => d.widget instanceof DrawnBlockWidget);
  assert.ok(drawn, 'the table is drawn');
  assert.equal(doc.slice(drawn.from, drawn.to), '| a | b |\n|---|---|\n| 1 | 2 |');
  assert.deepEqual((drawn.widget as DrawnBlockWidget).proposals.map((p) => p.markdown), ['| a | b |\n|---|---|\n| 1 | 3 |']);
  assert.ok(found.some((d) => d.cls.includes('suggestion-old') && d.from >= drawn.to), 'the removed blank line keeps its mark');
  const inline = 'Satz und $a$ hier.';
  const s2 = suggestion(inline, 's2', 'und $a$', 'oder $b$');
  const pieces = decorationsOf(stateWith(inline, [s2], { cursor: inline.indexOf('nd') }));
  const formula = pieces.find((d) => d.widget instanceof DrawnTextWidget);
  assert.equal(formula && inline.slice(formula.from, formula.to), '$a$', 'with the cursor in the word before it the formula is drawn alone');
});

test('a long table is shown whole where a suggestion removes, empties or adds other than rows', () => {
  const rows = Array.from({ length: 20 }, (_, i) => `| ${i} | w${i} |`);
  const doc = ['Text', '', '| n | v |', '| - | - |', ...rows, '', 'Ende'].join('\n');
  const version = (s: RenderItem): string | undefined =>
    (decorationsOf(stateWith(doc, [s])).find((d) => d.widget instanceof DrawnBlockWidget)?.widget as DrawnBlockWidget | undefined)?.proposals[0]?.markdown;
  assert.equal(version(suggestion(doc, 's1', '| 10 | w10 |\n', ''))?.split('\n').length, 21, 'a removed row');
  assert.equal(version(suggestion(doc, 's1', '| 10 | w10 |', ''))?.includes('…'), false, 'an emptied row');
  const after5 = doc.indexOf('| 5 | w5 |') + 10;
  assert.equal(version(item({ id: 's1', kind: 'suggestion', from: after5, to: after5, text: '\n' }))?.includes('…'), false, 'a blank line');
  const last = doc.indexOf('| 19 | w19 |') + 12;
  assert.equal(version(item({ id: 's1', kind: 'suggestion', from: last, to: last, text: '\n| 20 | w20 |' })), '| n | v |\n| - | - |\n| … |\n| 19 | w19 |\n| 20 | w20 |', 'an added row');
});

test('a < inside a formula opens no HTML tag', () => {
  assert.deepEqual(drawnText('Für $a<b$ und <b>fett</b>.', 'a<b'), { text: '$a<b$', block: false });
  assert.deepEqual(drawnText('Für $0<i<n$ gilt <i>kursiv</i>.', '0<i'), { text: '$0<i<n$', block: false });
});

test('a callout line inside a formula opened above it is part of the formula', () => {
  const doc = 'Text\n\n$$\n> [!note] T\n$$\n\nEnde';
  assert.deepEqual(drawnText(doc, '[!note]'), { text: '$$\n> [!note] T\n$$', block: true });
  assert.equal(blocksOf(doc).blockEnd(doc.indexOf('$$')), doc.indexOf('\n\nEnde'));
  assert.deepEqual(drawnText('> [!info] V\nlazy\n$$\nz\n$$\nmehr\n\nEnde', 'z'), { text: '> [!info] V\nlazy\n$$\nz\n$$\nmehr', block: true }, 'a formula in a callout belongs to it');
});

test('where the text a suggestion replaces goes on past a formula in its line, the new text follows that text', () => {
  const doc = '- Punkt $p$\n\nZwei $x$ und $y$ hier';
  const s1 = item({ id: 's1', kind: 'suggestion', from: 7, to: 18, text: 'neu', secondary: doc.slice(7, 18) });
  for (const cursor of [0, 19]) {
    const found = decorationsOf(stateWith(doc, [s1], { cursor }));
    const formula = found.find((d) => d.widget instanceof DrawnTextWidget);
    assert.equal(formula && doc.slice(formula.from, formula.to), '$p$', `cursor ${cursor}`);
    const added = found.filter((d) => d.widget instanceof SuggestionTextWidget);
    assert.deepEqual(added.map((d) => d.from), [18], `cursor ${cursor}: the new text after the old`);
  }
});

test('with the cursor between two formulas a suggestion replaces, both are drawn struck, the new text after the last', () => {
  const doc = 'Zwei $x$ und $y$ hier';
  const s1 = item({ id: 's1', kind: 'suggestion', from: 5, to: 16, text: 'Q', secondary: doc.slice(5, 16) });
  const found = decorationsOf(stateWith(doc, [s1], { cursor: 10 }));
  assert.deepEqual(found.filter((d) => d.widget instanceof DrawnTextWidget).map((d) => doc.slice(d.from, d.to)), ['$x$', '$y$']);
  assert.ok(found.some((d) => d.cls.includes('suggestion-old') && doc.slice(d.from, d.to) === ' und '), 'the text between keeps its mark');
  assert.deepEqual(found.filter((d) => d.widget instanceof SuggestionTextWidget).map((d) => d.from), [16]);
});

test('the new text of a suggestion reaching from a line into a formula beside the cursor is drawn with the formula', () => {
  const doc = 'Es gilt $a$ hier.\n$$\nb + c\n$$\nEnde';
  const s1 = item({ id: 's1', kind: 'suggestion', from: 8, to: 22, text: 'X', secondary: doc.slice(8, 22) });
  const s2 = item({ id: 's2', kind: 'suggestion', from: 25, to: 26, text: 'd', secondary: 'c' });
  const found = decorationsOf(stateWith(doc, [s1, s2], { cursor: 1 }));
  const block = found.find((d) => d.widget instanceof DrawnBlockWidget);
  assert.equal(block && doc.slice(block.from, block.to), '$$\nb + c\n$$');
  assert.deepEqual((block?.widget as DrawnBlockWidget).proposals.map((p) => p.markdown), ['X + c\n$$', '$$\nb + d\n$$']);
  assert.ok(!found.some((d) => d.widget instanceof SuggestionTextWidget && block && d.from > block.from && d.from < block.to), 'no new text under the block');
});

test('blocks drawn beside the cursor where a callout and a formula overlap do not overlap', () => {
  const doc = 'Text\n\n> [!note] T\n$$\nx\n\ny\n$$\nDanach';
  const items = [
    item({ id: 's1', kind: 'suggestion', from: 21, to: 22, text: 'z', secondary: 'x' }),
    item({ id: 's2', kind: 'suggestion', from: 28, to: 29, text: ' ', secondary: '\n' }),
    item({ id: 's3', kind: 'suggestion', from: 24, to: 25, text: 'w', secondary: 'y' }),
  ];
  const drawn = decorationsOf(stateWith(doc, items, { cursor: doc.length })).filter((d) => d.widget instanceof DrawnBlockWidget);
  assert.deepEqual(drawn.map((d) => doc.slice(d.from, d.to)), ['> [!note] T\n$$\nx\n\ny\n$$']);
  assert.equal((drawn[0].widget as DrawnBlockWidget).proposals.length, 2);
});
