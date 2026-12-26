import assert from 'node:assert/strict';
import { test } from 'node:test';
import { restoreNeutralized, sanitizeChatMarkdown, splitMath } from '../src/core/markdownSafety';

/** What the user sees once the renderer removed the invisible neutralizers. */
const visible = (markdown: string): string => restoreNeutralized(sanitizeChatMarkdown(markdown));

test('LaTeX delimiters become Obsidian math delimiters', () => {
  assert.equal(sanitizeChatMarkdown('Area \\( \\pi r^2 \\) here'), 'Area $\\pi r^2$ here');
  assert.equal(sanitizeChatMarkdown('\\[\nE = mc^2\n\\]'), '$$\nE = mc^2\n$$');
});

test('comparison signs inside math cannot open HTML tags', () => {
  assert.equal(sanitizeChatMarkdown('$a<b$'), '$a\\lt b$');
  assert.equal(sanitizeChatMarkdown('$$\nx<script>\n$$'), '$$\nx\\lt script\\gt \n$$');
});

test('currency amounts are not mistaken for math', () => {
  const text = 'It costs $5 and later $10.';
  assert.equal(sanitizeChatMarkdown(text), text);
});

test('an unclosed display formula is closed', () => {
  assert.equal(sanitizeChatMarkdown('$$\na+b'), '$$\na+b\n$$');
});

test('math in code spans and code blocks stays untouched', () => {
  assert.equal(visible('Use `\\(x\\)` literally'), 'Use `\\(x\\)` literally');
  assert.equal(visible('```latex\n\\[ a<b \\]\n```'), '```latex\n\\[ a<b \\]\n```');
});

test('HTML outside math is still neutralized', () => {
  assert.ok(!sanitizeChatMarkdown('$x$ <img src=x onerror=alert(1)>').includes('<img'));
});

/** The formulas splitMath finds, as `[tex, display]`. */
const formulas = (text: string): Array<[string, boolean]> =>
  splitMath(text).flatMap((segment) => (segment.tex === undefined ? [] : [[segment.tex, segment.display ?? false] as [string, boolean]]));

test('note text is split into plain runs and the formulas Obsidian renders', () => {
  const text = 'Satz $a^2 + b^2$ und $$\\int_0^1 x\\,dx$$ Ende';
  assert.deepEqual(formulas(text), [['a^2 + b^2', false], ['\\int_0^1 x\\,dx', true]]);
  assert.equal(splitMath(text).map((segment) => segment.raw).join(''), text, 'joining the segments gives the text back');
  assert.deepEqual(formulas('$$\nE = mc^2\n$$'), [['\nE = mc^2\n', true]], 'display math across lines');
});

test('only what Obsidian renders as a formula is split out', () => {
  assert.deepEqual(formulas('It costs $5 and later $10.'), [], 'currency');
  assert.deepEqual(formulas('Escaped \\$x\\$ stays'), [], 'escaped dollar signs');
  assert.deepEqual(formulas('Code `$x$` stays'), [], 'code span');
  assert.deepEqual(formulas('Chat style \\(x\\) and \\[y\\]'), [], 'delimiters Obsidian does not render in notes');
  assert.deepEqual(formulas('$a\nb$'), [], 'inline math ends at the line');
  assert.deepEqual(formulas('$$ $$ and $$'), [], 'empty or unclosed display math');
  for (const text of ['$', '$$', '\\', '`', 'a $b', 'x `y']) {
    assert.equal(splitMath(text).map((segment) => segment.raw).join(''), text, `unchanged: ${text}`);
  }
});
