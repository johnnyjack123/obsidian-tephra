import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizeChatMarkdown } from '../src/core/markdownSafety';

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
  assert.equal(sanitizeChatMarkdown('Use `\\(x\\)` literally'), 'Use `\\(x\\)` literally');
  assert.equal(sanitizeChatMarkdown('```latex\n\\[ a<b \\]\n```'), '```latex\n\\[ a<b \\]\n```');
});

test('HTML outside math is still neutralized', () => {
  assert.ok(!sanitizeChatMarkdown('$x$ <img src=x onerror=alert(1)>').includes('<img'));
});
