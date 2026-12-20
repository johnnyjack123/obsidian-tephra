// Sharing folders: rules for adding, revoking and following moves of notes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folderDeleted, folderRenamed, groupScope, isInFolder, noteCreated, noteMoved, parseDroppedText, reconcileFolder, revokeNote, shareFolder, shareNote, subfolderOf, unshareFolder } from '../src/core/folders';
import { createSession, grantAccess, migrateSession, renamePath, scopeEntryFor } from '../src/core/session';
import type { Session } from '../src/types';

function session(): Session {
  const s = createSession('Start.md', 'propose', 't');
  grantAccess(s, 'Start.md', 'origin');
  return s;
}

const paths = (s: Session): string[] => s.scope.map((entry) => entry.path).sort();

test('isInFolder matches whole path segments only', () => {
  assert.ok(isInFolder('Projekte/A.md', 'Projekte'));
  assert.ok(isInFolder('Projekte/Alt/B.md', 'Projekte'));
  assert.ok(!isInFolder('Projekte-Archiv/C.md', 'Projekte'));
  assert.ok(!isInFolder('Projekte', 'Projekte'));
});

test('sharing a folder shares its notes, recursively, with their own handles', () => {
  const s = session();
  const added = shareFolder(s, 'Projekte/', ['Projekte/A.md', 'Projekte/Alt/B.md', 'Projekte/bild.png']);
  assert.deepEqual(added.map((entry) => entry.path), ['Projekte/A.md', 'Projekte/Alt/B.md']);
  assert.ok(added.every((entry) => entry.source === 'folder' && entry.folder === 'Projekte'));
  assert.deepEqual(new Set(added.map((entry) => entry.handle)).size, 2);
  assert.deepEqual(s.folders?.map((grant) => grant.path), ['Projekte']);
});

test('notes added to a shared folder later are shared too; others are not', () => {
  const s = session();
  shareFolder(s, 'Projekte', ['Projekte/A.md']);
  assert.equal(noteCreated(s, 'Projekte/Neu.md'), true);
  assert.equal(noteCreated(s, 'Privat/Tagebuch.md'), false);
  assert.equal(noteCreated(s, 'Projekte/anhang.pdf'), false);
  assert.deepEqual(paths(s), ['Projekte/A.md', 'Projekte/Neu.md', 'Start.md']);
});

test('a note revoked inside a shared folder stays out until shared again', () => {
  const s = session();
  shareFolder(s, 'Projekte', ['Projekte/A.md', 'Projekte/B.md']);
  s.messages.push({ id: 't', createdAt: 1, role: 'tool', toolCallId: 'c', name: 'read_note', content: 'GEHEIM aus B', isError: false, summary: '', icon: '', embeddedPath: 'Projekte/B.md' } as never);
  assert.equal(revokeNote(s, 'Projekte/B.md'), true);
  assert.ok(!JSON.stringify(s.messages).includes('GEHEIM'), 'its content is removed from the history');
  reconcileFolder(s, 'Projekte', ['Projekte/A.md', 'Projekte/B.md']);
  assert.equal(scopeEntryFor(s, 'Projekte/B.md'), null, 'the folder does not share it again');
  shareNote(s, 'Projekte/B.md');
  assert.equal(scopeEntryFor(s, 'Projekte/B.md')?.source, 'user');
  assert.deepEqual(s.folders?.[0].excluded, []);
});

test('unsharing a folder revokes its notes but keeps notes shared on their own', () => {
  const s = session();
  grantAccess(s, 'Projekte/Wichtig.md', 'user');
  shareFolder(s, 'Projekte', ['Projekte/A.md', 'Projekte/Wichtig.md', 'Projekte/Start.md']);
  const revoked = unshareFolder(s, 'Projekte');
  assert.deepEqual(revoked, ['Projekte/A.md', 'Projekte/Start.md']);
  assert.deepEqual(paths(s), ['Projekte/Wichtig.md', 'Start.md']);
  assert.deepEqual(s.folders, []);
});

test('nested shared folders: unsharing the outer one keeps the inner one', () => {
  const s = session();
  shareFolder(s, 'A', ['A/x.md', 'A/B/y.md']);
  shareFolder(s, 'A/B', ['A/B/y.md']);
  unshareFolder(s, 'A');
  assert.deepEqual(paths(s), ['A/B/y.md', 'Start.md']);
  assert.equal(scopeEntryFor(s, 'A/B/y.md')?.folder, 'A/B');
});

test('a note moved out of a shared folder is revoked; moved in, it is shared', () => {
  const s = session();
  shareFolder(s, 'Projekte', ['Projekte/A.md']);
  renamePath(s, 'Projekte/A.md', 'Privat/A.md');
  assert.equal(noteMoved(s, 'Projekte/A.md', 'Privat/A.md'), 'revoked');
  assert.equal(scopeEntryFor(s, 'Privat/A.md'), null);
  assert.equal(noteMoved(s, 'Privat/C.md', 'Projekte/C.md'), 'added');
  assert.equal(scopeEntryFor(s, 'Projekte/C.md')?.folder, 'Projekte');
});

test('reconcile revokes folder notes that disappeared while the plugin was off', () => {
  const s = session();
  shareFolder(s, 'Projekte', ['Projekte/A.md', 'Projekte/B.md']);
  const { added, revoked } = reconcileFolder(s, 'Projekte', ['Projekte/B.md', 'Projekte/C.md']);
  assert.deepEqual(added.map((entry) => entry.path), ['Projekte/C.md']);
  assert.deepEqual(revoked, ['Projekte/A.md']);
});

test('renaming a shared folder keeps it shared', () => {
  const s = session();
  shareFolder(s, 'Projekte', ['Projekte/A.md']);
  revokeNote(s, 'Projekte/B.md');
  assert.equal(folderRenamed(s, 'Projekte', 'Archiv/Projekte'), true);
  renamePath(s, 'Projekte/A.md', 'Archiv/Projekte/A.md');
  assert.deepEqual(s.folders?.[0], { ...s.folders?.[0], path: 'Archiv/Projekte', excluded: ['Archiv/Projekte/B.md'] });
  assert.equal(noteMoved(s, 'Projekte/A.md', 'Archiv/Projekte/A.md'), 'none');
  assert.equal(scopeEntryFor(s, 'Archiv/Projekte/A.md')?.folder, 'Archiv/Projekte');
  assert.equal(folderDeleted(s, 'Archiv'), true);
  assert.deepEqual(s.folders, []);
});

test('groupScope separates individual notes and folders', () => {
  const s = session();
  shareFolder(s, 'P', ['P/b.md', 'P/a.md']);
  const groups = groupScope(s);
  assert.deepEqual(groups.notes.map((entry) => entry.path), ['Start.md']);
  assert.deepEqual(groups.folders.map((group) => [group.grant.path, group.entries.map((entry) => entry.path)]), [['P', ['P/a.md', 'P/b.md']]]);
});

test('stored sessions: malformed grants are dropped, orphaned folder notes become individual grants', () => {
  const s = session();
  shareFolder(s, 'P', ['P/a.md']);
  const stored = JSON.parse(JSON.stringify(s)) as Session;
  stored.folders = [];
  stored.scope.push({ handle: 'x1', path: 'Fremd.md', grantedAt: 1, source: 'user' }, { handle: 'n9', path: '', grantedAt: 1, source: 'user' }, { handle: 'n8', path: 'Y.md', grantedAt: 1, source: 'evil' } as never);
  (stored.handles as Record<string, unknown>)['Z.md'] = { toString: 1 };
  const migrated = migrateSession(stored);
  assert.deepEqual(migrated.scope.map((entry) => [entry.path, entry.source]), [['Start.md', 'origin'], ['P/a.md', 'user']]);
  assert.equal('Z.md' in migrated.handles, false);
});

test('dropped text: obsidian:// addresses of this vault and wiki links', () => {
  const text = ['obsidian://open?vault=Mein%20Vault&file=Projekte%2FA.md', 'obsidian://open?vault=Anderer&file=Geheim.md', '[[Notiz B|Alias]] und ![[Bild.png]]', 'https://example.org'].join('\n');
  assert.deepEqual(parseDroppedText(text, 'Mein Vault'), [
    { kind: 'path', path: 'Projekte/A.md' },
    { kind: 'link', link: 'Notiz B' },
    { kind: 'link', link: 'Bild.png' },
  ]);
});

test('a note under a shared folder shows only its subfolder', () => {
  assert.equal(subfolderOf('Kurse/Bio/Enzyme.md', 'Kurse/Bio'), '');
  assert.equal(subfolderOf('Kurse/Bio/Übungen/Blatt 3.md', 'Kurse/Bio'), 'Übungen');
  assert.equal(subfolderOf('Kurse/Bio/a/b/c.md', 'Kurse/Bio'), 'a/b');
  assert.equal(subfolderOf('Top.md', ''), '', 'vault root');
  assert.equal(subfolderOf('Sub/Top.md', ''), 'Sub', 'vault root');
});
