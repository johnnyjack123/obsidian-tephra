import assert from 'node:assert/strict';
import { test } from 'node:test';
import { connectedNotes, filterConnectedNotes } from '../src/core/connectedNotes';
import { createSession, grantAccess } from '../src/core/session';

function chat(origin: string, updatedAt: number, shared: string[] = []) {
  const session = createSession(origin, 'propose', 'Chat');
  session.updatedAt = updatedAt;
  grantAccess(session, origin, 'origin');
  for (const path of shared) {
    grantAccess(session, path, 'user');
  }
  return session;
}

test('lists notes with own chats and notes shared in chats, most recent first', () => {
  const notes = connectedNotes([chat('Bio.md', 10, ['Chemie.md']), chat('Bio.md', 30), chat('Physik.md', 20, ['Chemie.md', 'Bio.md'])]);
  assert.deepEqual(
    notes.map((note) => [note.path, note.chats, note.sharedIn, note.lastUsed]),
    [
      ['Bio.md', 2, 1, 30],
      ['Chemie.md', 0, 2, 20],
      ['Physik.md', 1, 0, 20],
    ],
  );
  assert.deepEqual(connectedNotes([]), []);
});

test('a note shared twice in one chat counts once', () => {
  const session = chat('A.md', 1, ['Ordner/B.md']);
  session.scope.push({ ...session.scope[1], handle: 'n9', source: 'folder', folder: 'Ordner' });
  assert.equal(connectedNotes([session]).find((note) => note.path === 'Ordner/B.md')?.sharedIn, 1);
});

test('filters by path, ignoring case', () => {
  const notes = connectedNotes([chat('Kurse/Bio.md', 1), chat('Privat/Tagebuch.md', 2)]);
  assert.deepEqual(
    filterConnectedNotes(notes, ' kurse ').map((note) => note.path),
    ['Kurse/Bio.md'],
  );
  assert.equal(filterConnectedNotes(notes, '').length, 2);
});
