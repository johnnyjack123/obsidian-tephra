import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayName, findCommand, matchCommands, parseEffort, parseSlash } from '../src/ui/slashCommands';
import { effectiveEffort, effortLevels } from '../src/settings';

test('parseSlash splits name and argument and rejects multi-line text', () => {
  assert.deepEqual(parseSlash('/Model  Strata local '), { name: 'model', argument: 'Strata local' });
  assert.deepEqual(parseSlash('/web'), { name: 'web', argument: '' });
  assert.equal(parseSlash('/web\nmore'), null);
  assert.equal(parseSlash('no slash'), null);
});

test('German aliases resolve to the same commands', () => {
  assert.equal(findCommand('vorschläge')?.id, 'propose');
  assert.equal(findCommand('bearbeiten')?.id, 'edit');
  assert.equal(findCommand('denken')?.id, 'effort');
  assert.equal(findCommand('hilfe')?.id, 'help');
  assert.equal(findCommand('nope'), undefined);
});

test('matching prefers prefixes and shows the typed alias', () => {
  const matches = matchCommands('ed');
  assert.equal(matches[0].id, 'edit');
  const effort = findCommand('effort');
  assert.ok(effort);
  assert.equal(displayName(effort, 'den'), 'denken');
  assert.equal(displayName(effort, ''), 'effort');
});

test('effort levels are read in English and German', () => {
  assert.equal(parseEffort('high'), 'high');
  assert.equal(parseEffort('Mittel'), 'medium');
  assert.equal(parseEffort('aus'), 'none');
  assert.equal(parseEffort('sehr hoch'), 'xhigh');
  assert.equal(parseEffort('default'), null);
  assert.equal(parseEffort('banana'), undefined);
});

test('effort maps to what the API family supports', () => {
  assert.equal(effectiveEffort('anthropic', 'none'), 'low');
  assert.equal(effectiveEffort('anthropic', 'max'), 'max');
  assert.equal(effectiveEffort('openai-compatible', 'max'), 'high');
  assert.equal(effectiveEffort('openai-compatible', 'none'), 'none');
  assert.equal(effectiveEffort('openai-compatible', 'default'), 'default');
  assert.ok(!effortLevels('anthropic').includes('none'));
  assert.ok(effortLevels('openai-compatible').includes('none'));
});
