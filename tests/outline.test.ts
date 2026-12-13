import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  carryOverEdit,
  findSection,
  formatOutline,
  mergeRanges,
  outlineBlocks,
  outlineSignature,
  parseOutline,
  PREAMBLE_KEY,
  readsBySection,
  recordRead,
  summarizeCoverage,
} from '../src/core/outline';

const NOTE = [
  '---',
  'title: Plan',
  '# not a heading (frontmatter)',
  '---',
  'Intro text.',
  '# Project',
  'Overview #tag',
  '## Background',
  'Why we do it.',
  '```md',
  '# not a heading (code)',
  '```',
  '## Method',
  'How we do it.',
  '### Results',
  'What came out.',
  '# Appendix ##',
  '## Results',
  'Raw numbers.',
].join('\n');

test('parses ATX headings and skips frontmatter, code blocks and tags', () => {
  const outline = parseOutline(NOTE);
  assert.deepEqual(
    outline.sections.map((s) => `${s.level} ${s.title}`),
    ['1 Project', '2 Background', '2 Method', '3 Results', '1 Appendix', '2 Results'],
  );
  assert.equal(outline.sections[0].start, NOTE.indexOf('# Project'));
  assert.equal(outline.preambleEnd, NOTE.indexOf('# Project'));
});

test('sections end at the next heading of the same or a higher level', () => {
  const outline = parseOutline(NOTE);
  const method = outline.sections[2];
  assert.equal(method.title, 'Method');
  assert.equal(method.ownEnd, NOTE.indexOf('### Results'));
  assert.equal(method.end, NOTE.indexOf('# Appendix'));
  assert.deepEqual(outline.sections[3].path, ['Project', 'Method', 'Results']);
  assert.equal(outline.sections[0].end, NOTE.indexOf('# Appendix'));
  assert.equal(outline.sections[5].end, NOTE.length);
});

test('blocks tile the whole note exactly once', () => {
  const outline = parseOutline(NOTE);
  const blocks = outlineBlocks(outline);
  assert.equal(blocks[0].key, PREAMBLE_KEY);
  let position = 0;
  for (const block of blocks) {
    assert.equal(block.start, position);
    position = block.end;
  }
  assert.equal(position, NOTE.length);
});

test('finds sections by number, heading text and heading path', () => {
  const outline = parseOutline(NOTE);
  const byNumber = findSection(outline, '3');
  assert.ok(byNumber.ok && byNumber.section.title === 'Method');
  const byTitle = findSection(outline, '## method');
  assert.ok(byTitle.ok && byTitle.section.index === 3);
  const partial = findSection(outline, 'backgr');
  assert.ok(partial.ok && partial.section.title === 'Background');

  const ambiguous = findSection(outline, 'Results');
  assert.ok(!ambiguous.ok && ambiguous.candidates.length === 2);
  const byPath = findSection(outline, 'Appendix > Results');
  assert.ok(byPath.ok && byPath.section.index === 6);

  const missing = findSection(outline, 'Budget');
  assert.ok(!missing.ok && missing.candidates.length === 0);
  assert.ok(!findSection(outline, '42').ok);
});

test('formats the outline with numbers and sizes and collapses deep levels', () => {
  const outline = parseOutline(NOTE);
  const lines = formatOutline(outline, NOTE);
  assert.match(lines[0], /^0\. \(before the first heading\)/);
  assert.match(lines[1], /^1\. # Project \(\d+ chars\)$/);
  assert.equal(lines.length, 7);

  const collapsed = formatOutline(outline, NOTE, 2);
  assert.ok(collapsed.some((line) => line.includes('4 deeper headings not listed')));
});

test('long notes with headings are read by section', () => {
  const outline = parseOutline(NOTE);
  assert.equal(readsBySection(outline, 50), true);
  assert.equal(readsBySection(outline, 10_000), false);
  assert.equal(readsBySection(outline, 0), false);
  assert.equal(readsBySection(parseOutline('x'.repeat(500)), 50), false);
});

test('the outline signature ignores text changes but not heading changes', () => {
  const before = outlineSignature(parseOutline(NOTE));
  assert.equal(outlineSignature(parseOutline(NOTE.replace('Why we do it.', 'Why we really do it.'))), before);
  assert.notEqual(outlineSignature(parseOutline(NOTE.replace('## Method', '## Approach'))), before);
});

test('merges overlapping ranges', () => {
  assert.deepEqual(
    mergeRanges([
      [10, 20],
      [0, 5],
      [15, 30],
      [30, 31],
      [40, 40],
    ]),
    [
      [0, 5],
      [10, 31],
    ],
  );
});

test('coverage counts read sections and reports changed ones', () => {
  const outline = parseOutline(NOTE);
  const method = outline.sections[2];
  let record = recordRead(undefined, NOTE, outline, method.start, method.end);
  let coverage = summarizeCoverage(record, NOTE, outline);
  assert.equal(coverage.complete, false);
  assert.deepEqual(
    coverage.readSections.map((s) => s.title),
    ['Method', 'Results'],
  );
  assert.ok(coverage.readChars >= method.end - method.start);
  assert.deepEqual(coverage.changed, []);

  const edited = NOTE.replace('How we do it.', 'How we do it, step by step.');
  const editedOutline = parseOutline(edited);
  coverage = summarizeCoverage(record, edited, editedOutline);
  assert.deepEqual(coverage.changed, ['Method']);
  assert.deepEqual(
    coverage.readSections.map((s) => s.title),
    ['Results'],
  );

  record = recordRead(record, NOTE, outline, 0, NOTE.length);
  assert.equal(summarizeCoverage(record, NOTE, outline).complete, true);
});

test('chunked reads add up to complete coverage', () => {
  const outline = parseOutline(NOTE);
  const middle = Math.floor(NOTE.length / 2);
  let record = recordRead(undefined, NOTE, outline, 0, middle);
  assert.equal(summarizeCoverage(record, NOTE, outline).complete, false);
  record = recordRead(record, NOTE, outline, middle, NOTE.length);
  const coverage = summarizeCoverage(record, NOTE, outline);
  assert.equal(coverage.complete, true);
  assert.equal(coverage.readChars, NOTE.length);
});

test('a renamed heading shows up as changed and its new name as unread', () => {
  const outline = parseOutline(NOTE);
  const record = recordRead(undefined, NOTE, outline, 0, NOTE.length);
  const renamed = NOTE.replace('## Background', '## Motivation');
  const coverage = summarizeCoverage(record, renamed, parseOutline(renamed));
  assert.ok(coverage.changed.includes('Background'));
  assert.ok(!coverage.readSections.some((s) => s.title === 'Motivation'));
});

test("the agent's own edits keep the sections it knew known", () => {
  const outline = parseOutline(NOTE);
  const record = recordRead(undefined, NOTE, outline, 0, NOTE.length);
  const after = NOTE.replace('How we do it.', 'How we do it, in detail.');
  const carried = carryOverEdit(record, NOTE, after);
  const coverage = summarizeCoverage(carried, after, parseOutline(after));
  assert.equal(coverage.complete, true);
  assert.deepEqual(coverage.changed, []);
});
