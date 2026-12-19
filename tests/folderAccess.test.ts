// Sharing folders end to end: the agent reaches exactly the notes of the shared folder, and nothing else.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteCreated, revokeNote, shareFolder, unshareFolder } from '../src/core/folders';
import { scopeEntryFor } from '../src/core/session';
import { makeHarness } from './support/harness';

const NOTES = {
  'Start.md': 'Startnotiz',
  'Projekte/Plan.md': 'PLAN-INHALT',
  'Projekte/Alt/Archiv.md': 'ARCHIV-INHALT',
  'Projekte-Privat/Geheim.md': 'GEHEIM-INHALT',
};

test('the agent can read notes of a shared folder and its subfolders by handle', async () => {
  const h = await makeHarness({ mode: 'propose', notes: NOTES });
  shareFolder(h.session, 'Projekte', ['Projekte/Plan.md', 'Projekte/Alt/Archiv.md']);
  const archive = scopeEntryFor(h.session, 'Projekte/Alt/Archiv.md');
  assert.ok(archive);
  const result = await h.call('read_note', { note: archive.handle });
  assert.equal(result.isError, false);
  assert.match(result.content, /ARCHIV-INHALT/);
});

test('a neighbouring folder with the same prefix is not shared, and unknown handles are refused', async () => {
  const h = await makeHarness({ mode: 'propose', notes: NOTES });
  shareFolder(h.session, 'Projekte', ['Projekte/Plan.md', 'Projekte/Alt/Archiv.md']);
  assert.equal(noteCreated(h.session, 'Projekte-Privat/Neu.md'), false);
  assert.equal(scopeEntryFor(h.session, 'Projekte-Privat/Geheim.md'), null);
  for (let n = 1; n < 20; n++) {
    const result = await h.call('read_note', { note: `n${n}` });
    assert.doesNotMatch(result.content, /GEHEIM-INHALT/);
  }
});

test('after unsharing the folder or revoking one of its notes, the agent cannot read them', async () => {
  const h = await makeHarness({ mode: 'propose', notes: NOTES });
  shareFolder(h.session, 'Projekte', ['Projekte/Plan.md', 'Projekte/Alt/Archiv.md']);
  const plan = scopeEntryFor(h.session, 'Projekte/Plan.md')?.handle as string;
  const archive = scopeEntryFor(h.session, 'Projekte/Alt/Archiv.md')?.handle as string;

  revokeNote(h.session, 'Projekte/Alt/Archiv.md');
  const revoked = await h.call('read_note', { note: archive });
  assert.equal(revoked.isError, true);
  assert.equal((await h.call('read_note', { note: plan })).isError, false, 'the rest of the folder stays shared');

  unshareFolder(h.session, 'Projekte');
  const gone = await h.call('read_note', { note: plan });
  assert.equal(gone.isError, true);
  assert.doesNotMatch(gone.content, /PLAN-INHALT/);
});

test('sharing a folder only changes the chat, never the files in the vault', async () => {
  const h = await makeHarness({ mode: 'edit', notes: NOTES });
  const before = new Map(h.vault.docs);
  shareFolder(h.session, 'Projekte', ['Projekte/Plan.md', 'Projekte/Alt/Archiv.md']);
  unshareFolder(h.session, 'Projekte');
  assert.deepEqual(new Map(h.vault.docs), before);
  assert.equal(h.vault.writes, 0);
});

test('renaming, refilling and deleting a shared folder in the vault', async () => {
  const h = await makeHarness({ mode: 'propose', notes: NOTES });
  shareFolder(h.session, 'Projekte', ['Projekte/Plan.md', 'Projekte/Alt/Archiv.md']);
  const plan = scopeEntryFor(h.session, 'Projekte/Plan.md')?.handle;

  h.sessions.handleFolderRename('Projekte', 'Archiv/Projekte');
  assert.equal(scopeEntryFor(h.session, 'Archiv/Projekte/Plan.md')?.handle, plan, 'same handle after the move');
  assert.deepEqual(h.session.folders?.map((grant) => grant.path), ['Archiv/Projekte']);
  const listing: Record<string, string[]> = { 'Archiv/Projekte': ['Archiv/Projekte/Plan.md', 'Archiv/Projekte/Alt/Archiv.md'] };
  assert.equal(h.sessions.reconcileFolders((folder) => listing[folder] ?? []), 0, 'nothing to add or revoke after a rename');

  listing['Archiv/Projekte'] = ['Archiv/Projekte/Plan.md', 'Archiv/Projekte/Neu.md'];
  assert.equal(h.sessions.reconcileFolders((folder) => listing[folder] ?? []), 2);
  assert.ok(scopeEntryFor(h.session, 'Archiv/Projekte/Neu.md'));
  assert.equal(scopeEntryFor(h.session, 'Archiv/Projekte/Alt/Archiv.md'), null, 'a note that left the folder is revoked');
  const events = h.session.messages.filter((message) => message.role === 'event').map((message) => (message as { text: string }).text);
  assert.equal(events.length, 2);

  h.sessions.handleFolderDelete('Archiv');
  assert.deepEqual(h.session.folders, []);
  assert.deepEqual(h.session.scope.map((entry) => entry.path), h.session.scope.filter((entry) => !entry.path.startsWith('Archiv/')).map((entry) => entry.path));
  assert.equal(scopeEntryFor(h.session, 'Archiv/Projekte/Plan.md'), null);
});
