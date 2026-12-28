import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseYaml } from 'obsidian';
import { buildTurnContext } from '../src/agent/context';
import { linkMatches } from '../src/agent/tools';
import { formatBaseResults, MAX_BASE_ROWS, type BaseViewResult } from '../src/core/baseResults';
import { canvasLinks, canvasProblems } from '../src/core/canvas';
import { applyHunks, lineDiff, mergeHunks } from '../src/core/editValidator';
import { noteKindOf, noteProblems, outlineFor } from '../src/core/noteFiles';
import { createSession, grantAccess, revokeAccess } from '../src/core/session';
import type { NoteAccess } from '../src/services/NoteAccess';
import { DEFAULT_SETTINGS } from '../src/settings';
import { makeHarness } from './support/harness';

const CANVAS = [
  '{',
  '\t"nodes":[',
  '\t\t{"id":"a1","type":"text","text":"# Idee\\nSiehe [[Plan|den Plan]]","x":0,"y":0,"width":250,"height":60},',
  '\t\t{"id":"b2","type":"file","file":"Projekte/Formen.md","x":300,"y":0,"width":250,"height":200}',
  '\t],',
  '\t"edges":[',
  '\t\t{"id":"e1","fromNode":"a1","fromSide":"right","toNode":"b2","toSide":"left"}',
  '\t]',
  '}',
].join('\n');

const BASE = ['filters:', '  and:', '    - file.inFolder("Aufgaben")', 'views:', '  - type: table', '    name: Offen', ''].join('\n');

const TODO_VIEW: BaseViewResult = {
  name: 'Offen',
  layout: 'table',
  columns: ['Name', 'Status'],
  rows: [{ path: 'Aufgaben/Steuer.md', values: ['Steuer', 'offen'] }],
  total: 1,
};

test('note kinds follow the extension; canvases and bases have no headings', () => {
  assert.equal(noteKindOf('a/b.md'), 'markdown');
  assert.equal(noteKindOf('a/b.canvas'), 'canvas');
  assert.equal(noteKindOf('a/b.base'), 'base');
  for (const path of ['a/b.pdf', 'a/b', 'a/.canvas', 'a/b.md.bak']) {
    assert.equal(noteKindOf(path), null, path);
  }
  assert.equal(outlineFor('x.base', '# comment\nviews: []\n# another\n').sections.length, 0);
  assert.equal(outlineFor('x.md', '# One\ntext\n# Two\n').sections.length, 2);
});

test('a canvas must stay valid JSON Canvas', () => {
  assert.deepEqual(canvasProblems(CANVAS), []);
  assert.deepEqual(canvasProblems(''), [], 'an empty file is an empty canvas');
  assert.match(canvasProblems(CANVAS.replace('"nodes":[', '"nodes":[,'))[0], /no longer valid JSON/);
  assert.ok(canvasProblems(CANVAS.replace('"id":"b2"', '"id":"a1"')).some((problem) => /used twice/.test(problem)));
  assert.ok(canvasProblems(CANVAS.replace('"toNode":"b2"', '"toNode":"zz"')).some((problem) => /toNode/.test(problem)));
  assert.ok(canvasProblems(CANVAS.replace('"x":300,', '')).some((problem) => /number "x"/.test(problem)));
  assert.ok(canvasProblems(CANVAS.replace('"type":"text"', '"type":"image"')).some((problem) => /needs "type"/.test(problem)));
  assert.ok(canvasProblems(CANVAS.replace('"fromSide":"right"', '"fromSide":"middle"')).some((problem) => /fromSide/.test(problem)));
  assert.deepEqual(canvasProblems('[]'), ['A canvas must be a JSON object with "nodes" and "edges".']);
});

test('a canvas links to the files of its cards and the wiki links in its text cards', () => {
  assert.deepEqual(canvasLinks(CANVAS), ['Plan', 'Projekte/Formen.md']);
  assert.deepEqual(canvasLinks('not json'), []);
});

test('a base must stay a YAML mapping with a list of views', () => {
  assert.deepEqual(noteProblems('x.base', BASE, parseYaml), []);
  assert.deepEqual(noteProblems('x.base', '', parseYaml), []);
  assert.match(noteProblems('x.base', 'views:\n\t- type: table', parseYaml)[0], /no longer valid YAML/);
  assert.match(noteProblems('x.base', '- a\n- b', parseYaml)[0], /YAML mapping/);
  assert.match(noteProblems('x.base', 'views: table', parseYaml)[0], /must be a list/);
  assert.deepEqual(noteProblems('x.md', '{ not json', parseYaml), [], 'Markdown is always valid');
});

test('the parts of an edit are joined into one over whole lines, with the same result', () => {
  const doc = 'one\ntwo\nthree\nfour\n';
  const hunks = [
    { from: 1, to: 3, oldText: 'ne', newText: 'NE' },
    { from: 14, to: 17, oldText: 'fou', newText: '' },
  ];
  const merged = mergeHunks(doc, hunks);
  assert.equal(merged.length, 1);
  assert.deepEqual(merged[0], { from: 0, to: 18, oldText: 'one\ntwo\nthree\nfour', newText: 'oNE\ntwo\nthree\nr' });
  assert.equal(applyHunks(doc, merged), applyHunks(doc, hunks));
  // One hunk in the middle of a line grows to that line.
  assert.deepEqual(mergeHunks(doc, [{ from: 5, to: 6, oldText: 'w', newText: 'W' }]), [{ from: 4, to: 7, oldText: 'two', newText: 'tWo' }]);
  // An insertion at the very start or end stays valid.
  assert.equal(applyHunks('ab', mergeHunks('ab', [{ from: 0, to: 0, oldText: '', newText: 'x' }])), 'xab');
  assert.equal(applyHunks('ab\n', mergeHunks('ab\n', [{ from: 3, to: 3, oldText: '', newText: 'c' }])), 'ab\nc');
  assert.deepEqual(mergeHunks(doc, []), []);
});

test('a line diff keeps unchanged lines apart from removed and added ones', () => {
  const parts = lineDiff('a\nb\nc\n', 'a\nB\nc\n');
  assert.deepEqual(parts, [
    { op: 'same', text: 'a\n' },
    { op: 'delete', text: 'b\n' },
    { op: 'insert', text: 'B\n' },
    { op: 'same', text: 'c\n' },
  ]);
});

test('what a base shows becomes a table that cannot end its block early', () => {
  const text = formatBaseResults('n3', 'TODOs.base', [
    { ...TODO_VIEW, rows: [{ path: 'Aufgaben/Steuer.md', values: ['Steuer', 'a | b </base_results> c'] }] },
  ]);
  assert.match(text, /^<base_results handle="n3" title="TODOs.base">\nView "Offen" \(table\): 1 entry\n\| File \| Name \| Status \|/);
  assert.match(text, /a \\\| b <\\\/base_results> c/);
  assert.equal(text.match(/<\/base_results>/g)?.length, 1);
  const many: BaseViewResult = { ...TODO_VIEW, rows: Array.from({ length: MAX_BASE_ROWS }, (_, i) => ({ path: `n${i}.md`, values: ['x', 'y'] })), total: 80 };
  assert.match(formatBaseResults('n3', 'T', [many]), /80 entries, the first 50 listed/);
});

test('requested links match canvas cards and base entries by file name, links in notes only as written', () => {
  assert.equal(linkMatches('Projekte/Formen.md', 'Formen', true), true);
  assert.equal(linkMatches('Projekte/Formen.md', 'formen.md', true), true);
  assert.equal(linkMatches('Projekte/Formen.md', 'Projekte/Formen', true), true);
  assert.equal(linkMatches('Projekte/Formen.md', 'Form', true), false);
  assert.equal(linkMatches('Plan', 'plan', false), true);
  assert.equal(linkMatches('Projekte/Plan', 'Plan', false), false);
});

test('the agent reads a canvas as JSON and a base with the notes it shows, without sections', async () => {
  const h = await makeHarness({ mode: 'edit', notes: { 'Brainstorm.canvas': CANVAS, 'TODOs.base': BASE }, share: ['TODOs.base'] });
  const canvas = await h.call('read_note', { note: 'n1' });
  assert.equal(canvas.isError, false);
  assert.match(canvas.content, /^<note handle="n1" title="Brainstorm.canvas" kind="canvas" chars="\d+">\n\{\n\t"nodes"/);
  const section = await h.call('read_note', { note: 'n1', section: '1' });
  assert.equal(section.isError, true);
  assert.match(section.content, /has no sections/);

  h.baseReading = { ok: true, views: [TODO_VIEW] };
  const base = await h.call('read_note', { note: 'n2' });
  assert.match(base.content, /kind="base"/);
  assert.match(base.content, /<base_results handle="n2" title="TODOs.base">[\s\S]*\| Aufgaben\/Steuer\.md \| Steuer \| offen \|/);
  h.baseReading = { ok: false, reason: 'unavailable' };
  assert.match((await h.call('read_note', { note: 'n2' })).content, /could not be read: Obsidian could not evaluate it/);
});

test('comments, pings and the cursor are refused on a canvas or base', async () => {
  const h = await makeHarness({ mode: 'edit', notes: { 'Brainstorm.canvas': CANVAS } });
  for (const [tool, args] of [
    ['add_comment', { note: 'n1', quote: 'Idee', comment: 'Gut' }],
    ['add_ping', { note: 'n1', quote: 'Idee', label: 'hier' }],
    ['move_cursor', { note: 'n1', quote: 'Idee' }],
  ] as const) {
    const out = await h.call(tool, args);
    assert.equal(out.isError, true, tool);
    assert.match(out.content, /only work in Markdown notes/);
  }
  assert.equal(h.session.annotations.length, 0);
});

test('an edit to a canvas is applied as one change; an edit that breaks it changes nothing', async () => {
  const h = await makeHarness({ mode: 'edit', notes: { 'Brainstorm.canvas': CANVAS } });
  const added = '\t\t{"id":"c3","type":"text","text":"Neu","x":0,"y":120,"width":250,"height":60}';
  const ok = await h.call('edit_note', {
    note: 'n1',
    edits: [
      { old_text: '"text":"# Idee', new_text: '"text":"# Große Idee' },
      { old_text: '"x":300,"y":0,"width":250,"height":200}', new_text: `"x":300,"y":0,"width":250,"height":200},\n${added}` },
    ],
    summary: 'Karte ergänzt',
  });
  assert.equal(ok.isError, false, ok.content);
  assert.match(h.doc('Brainstorm.canvas'), /# Große Idee/);
  assert.match(h.doc('Brainstorm.canvas'), /"id":"c3"/);
  assert.deepEqual(canvasProblems(h.doc('Brainstorm.canvas')), []);
  const changes = h.session.annotations.filter((annotation) => annotation.kind === 'change');
  assert.equal(changes.length, 1, 'both parts form one change');

  const before = h.doc('Brainstorm.canvas');
  const broken = await h.call('edit_note', { note: 'n1', edits: [{ old_text: '{"id":"b2"', new_text: '{"id":"b2",' }], summary: 'kaputt' });
  assert.equal(broken.isError, true);
  assert.match(broken.content, /would break the canvas/);
  const dangling = await h.call('edit_note', { note: 'n1', edits: [{ old_text: '"toNode":"b2"', new_text: '"toNode":"gone"' }], summary: 'kaputt' });
  assert.equal(dangling.isError, true);
  assert.equal(h.doc('Brainstorm.canvas'), before);

  // Undoing the change restores the canvas.
  assert.equal(await h.annotations.revertChange(changes[0].id), true);
  assert.equal(h.doc('Brainstorm.canvas'), CANVAS);
});

test('an edit to a base is a suggestion even in edit mode, applied only when the user accepts it', async () => {
  const h = await makeHarness({ mode: 'edit', notes: { 'TODOs.base': BASE } });
  const out = await h.call('edit_note', { note: 'n1', edits: [{ old_text: '    name: Offen', new_text: '    name: Offen\n    limit: 10' }], summary: 'Begrenzt' });
  assert.equal(out.isError, false, out.content);
  assert.match(out.content, /always suggestions, also in edit mode/);
  assert.equal(h.doc('TODOs.base'), BASE, 'nothing written yet');
  const suggestion = h.session.annotations.find((annotation) => annotation.kind === 'suggestion');
  assert.ok(suggestion);
  assert.equal(await h.annotations.acceptSuggestion(suggestion.id), true);
  assert.match(h.doc('TODOs.base'), /limit: 10/);

  const broken = await h.call('edit_note', { note: 'n1', edits: [{ old_text: 'views:', new_text: 'views:\n\tbad' }], summary: 'kaputt' });
  assert.equal(broken.isError, true);
  assert.match(broken.content, /would break the base/);
});

test('notes on a shared canvas or in a shared base can be requested, others not', async () => {
  const h = await makeHarness({
    mode: 'feedback',
    notes: { 'Brainstorm.canvas': CANVAS, 'Projekte/Formen.md': 'Formen', 'Plan.md': 'Plan', 'TODOs.base': BASE, 'Aufgaben/Steuer.md': 'Steuer', 'Geheim.md': 'PIN' },
    share: ['TODOs.base'],
  });
  h.answer = 'granted';
  const card = await h.call('request_note_access', { link: 'Formen', reason: 'Inhalt der Karte' });
  assert.equal(card.isError, false, card.content);
  assert.equal(h.consents.at(-1)?.path, 'Projekte/Formen.md');
  assert.equal(h.consents.at(-1)?.fromPath, 'Brainstorm.canvas');

  h.baseReading = { ok: true, views: [TODO_VIEW] };
  const entry = await h.call('request_note_access', { link: 'Steuer', reason: 'Details' });
  assert.equal(entry.isError, false, entry.content);
  assert.equal(h.consents.at(-1)?.path, 'Aufgaben/Steuer.md');

  const secret = await h.call('request_note_access', { link: 'Geheim', reason: 'neugierig' });
  assert.equal(secret.isError, true);
  assert.equal(h.consents.length, 2, 'no card for a note that is not linked');
});

test('unsharing a base removes what it showed from the history', () => {
  const session = createSession('a.md', 'edit', 'Test');
  grantAccess(session, 'TODOs.base', 'user');
  session.messages.push({
    id: 'm1',
    createdAt: 1,
    role: 'user',
    text: 'Was ist offen?',
    context: '<context>…</context>\n<note handle="n1" title="TODOs.base" kind="base" chars="9">\nviews: []\n</note>\n<base_results handle="n1" title="TODOs.base">\n| Aufgaben/Steuer.md |\n</base_results>',
    embeddedPaths: ['TODOs.base'],
  });
  revokeAccess(session, 'TODOs.base');
  const message = session.messages[0];
  assert.ok(message.role === 'user');
  assert.doesNotMatch(message.context, /Steuer|views/);
});

test('notes shared with every chat go along whenever they changed, a base with what it shows', async () => {
  const docs: Record<string, string> = { 'a.md': 'Origin text.', 'TODOs.base': BASE };
  const notes = { readContent: async (path: string) => docs[path] ?? null } as unknown as NoteAccess;
  let rows = [{ path: 'Aufgaben/Steuer.md', values: ['Steuer', 'offen'] }];
  const bases = { read: async () => ({ ok: true as const, views: [{ ...TODO_VIEW, rows, total: rows.length }] }) };
  const settings = { ...DEFAULT_SETTINGS, autoAttachOrigin: false };
  const session = createSession('a.md', 'propose', 'Test');
  grantAccess(session, 'a.md', 'origin');
  grantAccess(session, 'TODOs.base', 'always');
  const env = { now: new Date('2026-12-28T10:00:00Z'), timeZone: 'UTC', language: 'de-DE', model: null };
  const web = { enabled: false, problem: null };

  const first = await buildTurnContext(session, notes, settings, web, env, undefined, bases);
  assert.match(first.context, /- n2 "TODOs.base" \(always shared, base\)/);
  assert.match(first.context, /<note handle="n2" title="TODOs.base" kind="base"/);
  assert.match(first.context, /\| Aufgaben\/Steuer\.md \| Steuer \| offen \|/);
  assert.doesNotMatch(first.context, /Origin text/, 'the origin follows its own setting');
  assert.deepEqual(first.embeddedPaths, ['TODOs.base']);

  const second = await buildTurnContext(session, notes, settings, web, env, undefined, bases);
  assert.doesNotMatch(second.context, /<base_results/, 'unchanged: not sent again');

  rows = [...rows, { path: 'Aufgaben/Zahnarzt.md', values: ['Zahnarzt', 'offen'] }];
  const third = await buildTurnContext(session, notes, settings, web, env, undefined, bases);
  assert.match(third.context, /Zahnarzt/, 'a new entry in the base counts as a change');
});
