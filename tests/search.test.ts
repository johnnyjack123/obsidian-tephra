import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOutline, sectionAt } from '../src/core/outline';
import { searchNote, searchPattern } from '../src/core/search';

const NOTE = [
  '---',
  'tags: ml',
  '---',
  'Intro about the learning rate.',
  '# Method',
  'We tune the Learning Rate first.',
  '## Data',
  'The data set has 10,000 rows (cleaned).',
  '# Results',
  'A smaller learning',
  'rate converged faster.',
].join('\n');

test('a search finds every match regardless of case and names its section', () => {
  const outline = parseOutline(NOTE);
  const result = searchNote(NOTE, outline, 'learning rate');
  assert.ok(result);
  assert.equal(result.total, 3);
  assert.deepEqual(
    result.places.map((place) => place.section?.title ?? null),
    [null, 'Method', 'Results'],
  );
  assert.equal(result.places[1].text, 'We tune the Learning Rate first.');
  assert.equal(NOTE.slice(result.places[1].matchStart, result.places[1].matchEnd), 'Learning Rate');
});

test('a phrase matches across a line break and the excerpt stays on one line', () => {
  const result = searchNote(NOTE, parseOutline(NOTE), 'smaller learning rate');
  assert.ok(result);
  assert.equal(result.total, 1);
  assert.equal(result.places[0].text, 'A smaller learning rate converged faster.');
});

test('special characters are taken literally and alternatives are separated by |', () => {
  const outline = parseOutline(NOTE);
  assert.equal(searchNote(NOTE, outline, '10,000 rows (cleaned)')?.total, 1);
  assert.equal(searchNote(NOTE, outline, 'r.ws')?.total, 0);
  assert.equal(searchNote(NOTE, outline, 'data set | converged ')?.total, 2);
});

test('an empty query is rejected and an unknown word finds nothing', () => {
  const outline = parseOutline(NOTE);
  assert.equal(searchPattern('  | '), null);
  assert.equal(searchNote(NOTE, outline, ''), null);
  assert.deepEqual(searchNote(NOTE, outline, 'gradient'), { total: 0, places: [], shown: 0 });
});

test('long lines are cut at word boundaries and nearby matches share an excerpt', () => {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`);
  words[30] = 'needle';
  words[32] = 'needle';
  const content = words.join(' ');
  const result = searchNote(content, parseOutline(content), 'needle');
  assert.ok(result);
  assert.equal(result.total, 2);
  assert.equal(result.places.length, 1);
  assert.equal(result.places[0].matches, 2);
  const text = result.places[0].text;
  assert.ok(text.startsWith('…word') && text.endsWith('…'), text);
  assert.ok(!/…\S*\d…/.test(text.slice(1, -1)), 'no word is cut in half');
});

test('places beyond the limit are only counted', () => {
  const content = Array.from({ length: 10 }, (_, i) => `Line ${i} mentions Obsidian.`).join('\n');
  const result = searchNote(content, parseOutline(content), 'obsidian', 4);
  assert.ok(result);
  assert.equal(result.total, 10);
  assert.equal(result.places.length, 4);
  assert.equal(result.shown, 4);
});

test('sectionAt returns the closest heading before an offset', () => {
  const outline = parseOutline(NOTE);
  assert.equal(sectionAt(outline, 0), null);
  assert.equal(sectionAt(outline, NOTE.indexOf('10,000'))?.title, 'Data');
  assert.equal(sectionAt(outline, NOTE.indexOf('# Results'))?.title, 'Results');
});
