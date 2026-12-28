import assert from 'node:assert/strict';
import { test } from 'node:test';
import { revokeNote, shareNote } from '../src/core/folders';
import { createSession, grantAccess, migrateSession, reconcileAlwaysShared, renamePath, scopeEntryFor } from '../src/core/session';
import { mergeSettings, MAX_ALWAYS_SHARED } from '../src/settings';
import { makeHarness } from './support/harness';

const exists = (path: string): boolean => !path.startsWith('Gone');

test('notes from the settings are shared without asking and unshared when removed there', () => {
  const session = createSession('a.md', 'propose', 'Test');
  const first = reconcileAlwaysShared(session, ['TODOs.base', 'Gone.md'], exists);
  assert.deepEqual(
    first.added.map((entry) => [entry.path, entry.source]),
    [['TODOs.base', 'always']],
  );
  assert.equal(scopeEntryFor(session, 'Gone.md'), null, 'a missing note is not shared');
  assert.deepEqual(reconcileAlwaysShared(session, ['TODOs.base'], exists), { added: [], revoked: [] });

  const removed = reconcileAlwaysShared(session, [], exists);
  assert.deepEqual(removed.revoked, ['TODOs.base']);
  assert.equal(scopeEntryFor(session, 'TODOs.base'), null);
});

test('a note the chat got another way keeps its entry', () => {
  const session = createSession('a.md', 'propose', 'Test');
  grantAccess(session, 'Plan.md', 'user');
  reconcileAlwaysShared(session, ['Plan.md'], exists);
  assert.equal(scopeEntryFor(session, 'Plan.md')?.source, 'user');
  reconcileAlwaysShared(session, [], exists);
  assert.ok(scopeEntryFor(session, 'Plan.md'), 'removing it from the settings does not unshare it');
});

test('a note unshared in one chat stays out of that chat until it is shared there again', () => {
  const session = createSession('a.md', 'propose', 'Test');
  reconcileAlwaysShared(session, ['TODOs.base'], exists);
  assert.equal(revokeNote(session, 'TODOs.base'), true);
  assert.deepEqual(session.optedOut, ['TODOs.base']);
  reconcileAlwaysShared(session, ['TODOs.base'], exists);
  assert.equal(scopeEntryFor(session, 'TODOs.base'), null);

  shareNote(session, 'TODOs.base');
  assert.deepEqual(session.optedOut, []);
  assert.equal(scopeEntryFor(session, 'TODOs.base')?.source, 'user');
});

test('the opt-out list follows renames and survives loading only as strings', () => {
  const session = createSession('a.md', 'propose', 'Test');
  session.optedOut = ['Old.base'];
  renamePath(session, 'Old.base', 'New.base');
  assert.deepEqual(session.optedOut, ['New.base']);
  const loaded = migrateSession(JSON.parse(JSON.stringify({ ...session, optedOut: ['x.md', 3, null], scope: [{ handle: 'n1', path: 'T.base', grantedAt: 1, source: 'always' }] })));
  assert.deepEqual(loaded.optedOut, ['x.md']);
  assert.equal(loaded.scope[0].source, 'always', 'the new source is kept');
});

test('the settings keep distinct paths of notes, canvases and bases only', () => {
  const settings = mergeSettings({ alwaysShared: ['TODOs.base', 'TODOs.base', 'Plan.md', 'Brainstorm.canvas', 'bild.png', 7] });
  assert.deepEqual(settings.alwaysShared, ['TODOs.base', 'Plan.md', 'Brainstorm.canvas']);
  assert.deepEqual(mergeSettings({}).alwaysShared, []);
  const many = Array.from({ length: MAX_ALWAYS_SHARED + 5 }, (_, i) => `n${i}.md`);
  assert.equal(mergeSettings({ alwaysShared: many }).alwaysShared.length, MAX_ALWAYS_SHARED);
});

test('new chats get the notes at once, existing chats when the settings change, with a line in the chat', async () => {
  const h = await makeHarness({ mode: 'feedback', notes: { 'a.md': 'A', 'b.md': 'B', 'TODOs.base': 'views: []' } });
  const always: string[] = [];
  h.sessions.useAlwaysShared(() => ({ paths: always, exists: (path) => h.notes.getFile(path) !== null }));

  always.push('TODOs.base');
  h.session.messages.push({ id: 'm', createdAt: 1, role: 'event', text: 'start', tone: 'info' });
  assert.equal(h.sessions.applyAlwaysShared(), 1);
  assert.equal(scopeEntryFor(h.session, 'TODOs.base')?.source, 'always');
  assert.match(JSON.stringify(h.session.messages.at(-1)), /TODOs\.base/);

  const fresh = h.sessions.create('b.md', 'feedback', null);
  assert.equal(scopeEntryFor(fresh, 'TODOs.base')?.source, 'always');
  assert.equal(fresh.messages.length, 0, 'a new chat starts without a line about it');

  // The agent of another chat does not count as "also shared" on the base itself.
  assert.deepEqual(h.sessions.foreignAccess('TODOs.base'), []);
  const read = await h.call('read_note', { note: scopeEntryFor(h.session, 'TODOs.base')?.handle ?? '' });
  assert.equal(read.isError, false, read.content);

  always.length = 0;
  h.sessions.applyAlwaysShared();
  assert.equal(scopeEntryFor(h.session, 'TODOs.base'), null);
  assert.equal(scopeEntryFor(fresh, 'TODOs.base'), null);
});
