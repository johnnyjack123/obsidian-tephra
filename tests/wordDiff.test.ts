// A suggestion or change marks only the words it really changes, and never leaves a change unmarked.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { editorLivePreviewField } from 'obsidian';
import { buildDecorations } from '../src/editor/decorations';
import { annotationLayerField, setItemsEffect, setLayoutEffect, toggleExpandedEffect, type RenderItem } from '../src/editor/state';
import { CardWidget, ChangeRemovalWidget, DrawnBlockWidget, SuggestionBlockWidget, SuggestionTextWidget, type EditorActions } from '../src/editor/widgets';
import { lineChanges, wordChanges, type WordChange } from '../src/core/wordDiff';

function apply(before: string, after: string, changes: WordChange[]): string {
  let result = '';
  let at = 0;
  for (const change of changes) {
    assert.ok(change.from >= at, 'changes are in order and do not overlap');
    result += before.slice(at, change.from) + after.slice(change.newFrom, change.newTo);
    at = change.to;
  }
  return result + before.slice(at);
}

const parts = (before: string, after: string): Array<[string, string]> =>
  wordChanges(before, after).map((change) => [before.slice(change.from, change.to), after.slice(change.newFrom, change.newTo)]);

const OLD_LIST = '1. Ein Schnittpunkt (Durchstoßpunkt)\n   → Eine Lösung\n2. Parallel\n   → Widerspruch\n3. Gerade liegt in der Ebene\n   → Unendlich viele Lösungen';
const NEW_LIST = '1. Ein Schnittpunkt (Durchstoßpunkt)\n   -> Eine Lösung\n2. Parallel (echt parallel)\n   -> Widerspruch\n3. Gerade liegt in der Ebene (identisch)\n   -> Unendlich viele Lösungen';

test('a list with a few changed words marks only those words', () => {
  assert.deepEqual(parts(OLD_LIST, NEW_LIST), [
    ['→', '->'],
    ['', ' (echt parallel)'],
    ['→', '->'],
    ['', ' (identisch)'],
    ['→', '->'],
  ]);
});

test('neighbouring changed words are shown as one change, formulas and links stay whole', () => {
  assert.deepEqual(parts('Es gibt Ein Schnittpunkt hier.', 'Es gibt Zwei Schnittpunkte hier.'), [['Ein Schnittpunkt', 'Zwei Schnittpunkte']]);
  assert.deepEqual(parts('Fläche $A = x^2$ in m².', 'Fläche $A = x^3$ in m².'), [['$A = x^2$', '$A = x^3$']]);
  assert.deepEqual(parts('Siehe [[Plan A]] dazu.', 'Siehe [[Plan B]] dazu.'), [['[[Plan A]]', '[[Plan B]]']]);
  assert.deepEqual(parts('Code `a + b` hier', 'Code `a - b` hier'), [['`a + b`', '`a - b`']]);
  assert.deepEqual(parts('gleich', 'gleich'), []);
});

test('a new line follows the line above instead of standing before the next list marker', () => {
  const before = '- eins\n- drei';
  const after = '- eins\n- zwei\n- drei';
  const changes = wordChanges(before, after);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].from, '- eins'.length, 'at the end of the line above');
  assert.equal(after.slice(changes[0].newFrom, changes[0].newTo), '\n- zwei');
});

test('applying the marked changes always gives the new text exactly', () => {
  const words = ['Ebene', 'Gerade', ' ', '  ', '\n', '\n\n', '→', '->', '$x^2$', '`code`', '[[Link]]', '(', ')', '.', ',', 'ß', 'Äpfel', '😀', '- ', '1. ', '|', '**'];
  let seed = 7;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const text = (length: number): string => Array.from({ length }, () => words[random(words.length)]).join('');
  for (let round = 0; round < 3000; round++) {
    const before = text(random(40));
    let after = before;
    for (let edit = random(5); edit >= 0; edit--) {
      const at = random(after.length + 1);
      const cut = random(6);
      after = after.slice(0, at) + (random(3) === 0 ? '' : text(random(4))) + after.slice(at + cut);
    }
    assert.equal(apply(before, after, wordChanges(before, after)), after, JSON.stringify({ before, after }));
  }
});

test('changed lines are found as runs, and applying them always gives the new lines exactly', () => {
  assert.deepEqual(lineChanges('a\nb\nc', 'a\nB\nc\nd'), [
    { from: 1, to: 2, newFrom: 1, newTo: 2 },
    { from: 3, to: 3, newFrom: 3, newTo: 4 },
  ]);
  assert.deepEqual(lineChanges('gleich', 'gleich'), []);
  const lines = ['', '', 'Ebene', 'Gerade', '- eins', '| a |', '```', '$$', 'x', 'y'];
  let seed = 11;
  const random = (n: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % n;
  };
  const text = (length: number): string[] => Array.from({ length }, () => lines[random(lines.length)]);
  for (let round = 0; round < 2000; round++) {
    const before = text(1 + random(12));
    const after = [...before];
    for (let edit = random(4); edit >= 0; edit--) {
      after.splice(random(after.length + 1), random(3), ...text(random(3)));
    }
    if (after.length === 0) {
      after.push('');
    }
    let result: string[] = [];
    let at = 0;
    for (const change of lineChanges(before.join('\n'), after.join('\n'))) {
      assert.ok(change.from >= at, 'runs are in order and do not overlap');
      result = [...result, ...before.slice(at, change.from), ...after.slice(change.newFrom, change.newTo)];
      at = change.to;
    }
    result = [...result, ...before.slice(at)];
    assert.deepEqual(result, after, JSON.stringify({ before, after }));
  }
});

test('a long rewrite or a huge text is shown as one change', () => {
  const before = Array.from({ length: 200 }, (_, i) => `w${i}`).join(' ');
  const after = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? `w${i}` : `x${i}`)).join(' ');
  assert.ok(wordChanges(before, after).length <= 40);
  assert.equal(apply(before, after, wordChanges(before, after)), after);
  const big = 'a '.repeat(12_000);
  assert.deepEqual(wordChanges(big, `${big}b`), [{ from: 0, to: big.length, newFrom: 0, newTo: big.length + 1 }]);
});

test('very many lines are compared as one run, fewer line by line', () => {
  const lines = (count: number): string => Array.from({ length: count }, (_, i) => `z${i}`).join('\n');
  const many = lines(3000);
  assert.deepEqual(lineChanges(many, many.replace('z5\n', 'neu\n')), [{ from: 0, to: 3000, newFrom: 0, newTo: 3000 }]);
  const fewer = lines(2000);
  assert.deepEqual(lineChanges(fewer, fewer.replace('z5\n', 'neu\n')), [{ from: 5, to: 6, newFrom: 5, newTo: 6 }]);
});

const ACTIONS = { renderMath: () => null } as unknown as EditorActions;
const OPTIONS = { showChanges: true, commentsExpanded: false, agentName: 'Agent' };

function item(partial: Partial<RenderItem> & Pick<RenderItem, 'id' | 'kind' | 'from' | 'to'>): RenderItem {
  return { label: partial.id, revision: 1, text: '', secondary: '', note: '', outdated: false, revertible: false, idle: false, ...partial };
}

interface Drawn {
  from: number;
  to: number;
  cls: string;
  text?: string;
  removal?: boolean;
  /** Added lines drawn as a block, and whether above the line at `from`. */
  block?: string;
  above?: boolean;
  /** An opened card below the line, with its side. */
  card?: number;
  /** A block Obsidian draws, drawn with the suggestions in it: their versions. */
  drawn?: string[];
}

/** The decorations of a note in live preview, as Obsidian opens it, or in source mode. */
function drawn(doc: string, items: RenderItem[], open?: string, live = true): Drawn[] {
  const effects = [setItemsEffect.of({ path: 'a.md', items, options: OPTIONS }), ...(open ? [setLayoutEffect.of('inline'), toggleExpandedEffect.of(open)] : [])];
  const state = EditorState.create({ doc, extensions: [annotationLayerField, editorLivePreviewField.init(() => live)] }).update({ effects }).state;
  const found: Drawn[] = [];
  const cursor = buildDecorations(state, ACTIONS).iter();
  while (cursor.value) {
    const spec = cursor.value.spec as { widget?: unknown; class?: string; side?: number };
    const widget = spec.widget;
    found.push({
      from: cursor.from,
      to: cursor.to,
      cls: spec.class ?? '',
      ...(widget instanceof SuggestionTextWidget ? { text: (widget as unknown as { text: string }).text } : {}),
      ...(widget instanceof ChangeRemovalWidget ? { removal: true } : {}),
      ...(widget instanceof SuggestionBlockWidget ? { block: widget.markdown, above: (spec.side ?? 0) < 0 } : {}),
      ...(widget instanceof CardWidget ? { card: spec.side ?? 0 } : {}),
      ...(widget instanceof DrawnBlockWidget ? { drawn: widget.proposals.map((proposal) => proposal.markdown) } : {}),
    });
    cursor.next();
  }
  return found;
}

test('in the note, a suggestion strikes through only the changed words and adds the new ones right after them', () => {
  const doc = `Intro\n${OLD_LIST}\nEnde`;
  const from = doc.indexOf('1.');
  const found = drawn(doc, [item({ id: 's1', kind: 'suggestion', from, to: from + OLD_LIST.length, text: NEW_LIST, secondary: OLD_LIST })]);
  const struck = found.filter((d) => d.cls.includes('suggestion-old')).map((d) => doc.slice(d.from, d.to));
  assert.deepEqual(struck, ['→', '→', '→']);
  assert.deepEqual(found.filter((d) => d.text !== undefined).map((d) => d.text), ['->', ' (echt parallel)', '->', ' (identisch)', '->']);
  assert.equal(found.find((d) => d.text === ' (echt parallel)')?.from, doc.indexOf('Parallel') + 'Parallel'.length);

  const outdated = drawn(doc, [item({ id: 's1', kind: 'suggestion', from, to: from + OLD_LIST.length, text: NEW_LIST, secondary: OLD_LIST, outdated: true })]);
  assert.deepEqual(outdated.filter((d) => d.cls.includes('suggestion-old')).map((d) => [d.from, d.to]), [[from, from + OLD_LIST.length]], 'an outdated one is marked as a whole');
});

test('in the note, a change marks only the words it wrote, and a marker where it removed some', () => {
  const doc = 'Die Gerade liegt in der Ebene (identisch).';
  const found = drawn(doc, [item({ id: 'e1', kind: 'change', from: 0, to: doc.length, text: 'Die lange Gerade liegt in der Ebene.', secondary: doc })]);
  assert.deepEqual(found.filter((d) => d.cls.includes('tephra-mark--change')).map((d) => doc.slice(d.from, d.to)), [' (identisch)']);
  const removals = found.filter((d) => d.removal).map((d) => d.from);
  assert.equal(removals.length, 1);
  assert.ok(removals[0] === 3 || removals[0] === 4, 'where "lange" was');

  const edited = drawn(`${doc}!`, [item({ id: 'e1', kind: 'change', from: 0, to: doc.length, text: 'Die lange Gerade liegt in der Ebene.', secondary: 'anders' })]);
  assert.deepEqual(edited.filter((d) => d.cls.includes('tephra-mark--change')).map((d) => [d.from, d.to]), [[0, doc.length]], 'text edited since is marked as a whole');
});

test('in the note, lines a suggestion adds are a block between the lines, also right after a formula', () => {
  const doc = 'Koordinatenform:\n$$x + 3y - 4z = 7$$\nFür den umgekehrten Weg siehe hier.\n\nFall:\n$$\nx + y = 1\n$$\nWeiter.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
  const afterFormula = doc.indexOf('= 7$$') + 5;
  const afterFence = doc.indexOf('$$\nWeiter') + 2;
  const inTable = doc.indexOf('| 1 | 2 |') - 1;
  const word = doc.indexOf(' Weg');
  const items = [
    item({ id: 's1', kind: 'suggestion', from: afterFormula, to: afterFormula, text: '\n> **Probe:** $2+9-4=7$' }),
    item({ id: 's2', kind: 'suggestion', from: afterFence, to: afterFence, text: '\nProbe B: $x=1$' }),
    item({ id: 's3', kind: 'suggestion', from: word, to: word, text: ' kurzen' }),
    item({ id: 's4', kind: 'suggestion', from: inTable, to: inTable, text: '\n| 0 | 0 |' }),
  ];
  const found = drawn(doc, items, undefined, false);
  const blocks = found.filter((d) => d.block !== undefined);
  assert.deepEqual(
    blocks.map((d) => [d.from, d.block, d.above]),
    [
      [doc.indexOf('Für den'), '> **Probe:** $2+9-4=7$', true],
      [doc.indexOf('Weiter.'), 'Probe B: $x=1$', true],
    ],
    'shown above the next line, not as text at the end of the formula, which Obsidian draws over',
  );
  assert.deepEqual(found.filter((d) => d.text !== undefined).map((d) => d.text), [' kurzen', '\n| 0 | 0 |'], 'words in a line, and rows inside a table, stay in the line');
  const live = drawn(doc, items);
  assert.deepEqual(live.filter((d) => d.block !== undefined).map((d) => [d.from, d.block, d.above]), blocks.map((d) => [d.from, d.block, d.above]), 'the same in live preview');
  assert.deepEqual(live.filter((d) => d.text !== undefined).map((d) => d.text), [' kurzen']);
  assert.deepEqual(
    live.flatMap((d) => d.drawn ?? []),
    ['| a | b |\n|---|---|\n| 0 | 0 |\n| 1 | 2 |'],
    'in live preview Obsidian draws the table over the row: it is drawn with the table',
  );
});

test('lines added after a block at the end of the note or before another block are a block too; a quote\u2019s continuation stays in its line', () => {
  const doc = 'Text\n\n| a | b |\n|---|---|\n| 1 | 2 |\n> [!note] Hinweis\n> Inhalt\n\n$$\nx = 1\n$$';
  const tableEnd = doc.indexOf('| 1 | 2 |') + 9;
  const quoteEnd = doc.indexOf('> Inhalt') + 8;
  const items = [
    item({ id: 's1', kind: 'suggestion', from: doc.length, to: doc.length, text: '\n\nNach der Formel.' }),
    item({ id: 's2', kind: 'suggestion', from: tableEnd, to: tableEnd, text: '\n\nZwischen den Blöcken.' }),
    item({ id: 's3', kind: 'suggestion', from: quoteEnd, to: quoteEnd, text: '\nmehr Inhalt' }),
  ];
  const found = drawn(doc, items, undefined, false);
  assert.deepEqual(
    found.filter((d) => d.block !== undefined).map((d) => [d.from, d.block, d.above]),
    [
      [tableEnd, 'Zwischen den Blöcken.', false],
      [doc.length, 'Nach der Formel.', false],
    ],
  );
  assert.deepEqual(found.filter((d) => d.text !== undefined).map((d) => d.text), ['\nmehr Inhalt'], 'a line right after a quote line belongs to the quote');
  const live = drawn(doc, items);
  assert.deepEqual(
    live.flatMap((d) => d.drawn ?? []),
    ['> [!note] Hinweis\n> Inhalt\nmehr Inhalt'],
    'in live preview Obsidian draws the callout over the line: it is drawn with the callout',
  );
});

test('an opened card follows added lines, unless the suggestion changes more further down', () => {
  const doc = 'Erste Zeile.\nZweite Zeile.\nDritte Zeile hier.\n';
  const first = doc.indexOf('.') + 1;
  const only = drawn(doc, [item({ id: 's1', kind: 'suggestion', from: first, to: first, text: '\nNeu.' })], 's1');
  const block = only.find((d) => d.block !== undefined);
  const card = only.find((d) => d.card !== undefined);
  assert.ok(block && card);
  assert.deepEqual([card.from, card.card], [block.from, -1], 'right below the added lines');

  const old = doc.slice(0, doc.indexOf(' hier'));
  const mixed = drawn(doc, [item({ id: 's1', kind: 'suggestion', from: 0, to: old.length, text: old.replace('Erste Zeile.', 'Erste Zeile.\nNeu.').replace('Dritte Zeile', 'Dritte Reihe'), secondary: old })], 's1');
  assert.ok(mixed.some((d) => d.block === 'Neu.'));
  assert.equal(mixed.find((d) => d.card !== undefined)?.from, doc.indexOf(' hier') + ' hier.'.length, 'below the line of its last change');
});

test('a suggestion that adds only a blank line, or lines in a code block that is never closed, stays in its line', () => {
  const doc = 'Absatz A. Absatz B.\n\n```js\nlet a;';
  const split = doc.indexOf(' Absatz B');
  const found = drawn(doc, [
    item({ id: 's1', kind: 'suggestion', from: doc.indexOf('A.') + 2, to: doc.indexOf('A.') + 2, text: '\n' }),
    item({ id: 's2', kind: 'suggestion', from: doc.length, to: doc.length, text: '\nlet b;' }),
  ]);
  assert.ok(split > 0);
  assert.deepEqual(found.filter((d) => d.block !== undefined), [], 'no empty block, and no code drawn as text');
  assert.deepEqual(found.filter((d) => d.text !== undefined).map((d) => d.text), ['\n', '\nlet b;']);
});
