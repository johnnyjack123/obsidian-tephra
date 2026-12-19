// Which code in a note belongs to plugins (and so needs a confirmation to change).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPluginLanguage, pluginCode, pluginCodeChanged } from '../src/core/codeBlocks';

test('classic languages are listings; everything else may be run by a plugin', () => {
  for (const language of ['python', 'TS', 'js', 'bash', 'json', 'mermaid', 'html', '']) {
    assert.equal(isPluginLanguage(language), false, language);
  }
  for (const language of ['dataview', 'dataviewjs', 'tasks', 'query', 'ad-note', 'plantuml', 'meta-bind-button', 'chart', 'irgendwas']) {
    assert.equal(isPluginLanguage(language), true, language);
  }
});

test('finds plugin blocks in quotes, lists and tilde fences, and inline queries', () => {
  const doc = [
    '```js', 'const a = 1;', '```',
    '> ```dataviewjs', '> dv.paragraph(1)', '> ```',
    '- ~~~tasks', '  not done', '  ~~~',
    'Name: `= this.file.name`, Wert: `$= dv.current().x`, Feld: `INPUT[toggle:done]`, Code: `const x = 1`',
  ].join('\n');
  assert.deepEqual(pluginCode(doc), [
    '`$= dv.current().x`',
    '`= this.file.name`',
    '`INPUT[toggle:done]`',
    'dataviewjs\n> dv.paragraph(1)',
    'tasks\n  not done',
  ]);
});

test('a plugin fence shown inside a longer classic fence is only an example', () => {
  const doc = ['````markdown', '```dataviewjs', 'dv.paragraph(1)', '```', '````'].join('\n');
  assert.deepEqual(pluginCode(doc), []);
});

test('an unclosed plugin fence runs to the end of the note', () => {
  assert.equal(pluginCodeChanged('Text\nmehr', '```dataview\nText\nmehr'), true);
});

test('changes only count when the plugin code itself differs', () => {
  const before = 'A\n\n```dataview\nLIST\n```\n\nB';
  assert.equal(pluginCodeChanged(before, before.replace('B', 'C')), false);
  assert.equal(pluginCodeChanged(before, before.replace('LIST', 'TABLE')), true);
  assert.equal(pluginCodeChanged(before, 'A\n\nB'), true);
  assert.equal(pluginCodeChanged('A', 'A `$= 1+1`'), true);
  assert.equal(pluginCodeChanged('A', 'A\n```python\nx\n```'), false);
});
