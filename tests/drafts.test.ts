// Drafts of the message box: one per chat, kept across restarts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataAdapter } from 'obsidian';
import { PluginFolder } from '../src/security/FileGuard';
import { chatDraftKey, DraftStore, newChatDraftKey } from '../src/services/DraftStore';
import { MemoryAdapter } from './support/harness';

const DIR = '.obsidian/plugins/tephra';

function store(adapter: MemoryAdapter): DraftStore {
  return new DraftStore(PluginFolder.open(adapter as unknown as DataAdapter, DIR));
}

test('every chat keeps its own draft, also after a restart', async () => {
  const adapter = new MemoryAdapter();
  const drafts = store(adapter);
  drafts.set(chatDraftKey('s-a'), 'Frage an A\nzweite Zeile ');
  drafts.set(chatDraftKey('s-b'), 'Frage an B');
  drafts.set(newChatDraftKey('Ordner/Notiz.md'), 'Neuer Chat');
  assert.equal(drafts.get(chatDraftKey('s-a')), 'Frage an A\nzweite Zeile ', 'kept exactly as typed');
  assert.equal(drafts.get(chatDraftKey('s-c')), '', 'a chat without a draft starts empty');
  await drafts.flush();

  const restarted = store(adapter);
  await restarted.load();
  assert.equal(restarted.get(chatDraftKey('s-a')), 'Frage an A\nzweite Zeile ');
  assert.equal(restarted.get(chatDraftKey('s-b')), 'Frage an B');
  assert.equal(restarted.get(newChatDraftKey('Ordner/Notiz.md')), 'Neuer Chat');
});

test('an emptied draft is forgotten and leaves the file', async () => {
  const adapter = new MemoryAdapter();
  const drafts = store(adapter);
  drafts.set(chatDraftKey('s-a'), 'Text');
  await drafts.flush();
  drafts.set(chatDraftKey('s-a'), '');
  await drafts.flush();
  const restarted = store(adapter);
  await restarted.load();
  assert.equal(restarted.get(chatDraftKey('s-a')), '');
  assert.ok(![...adapter.files.values()].some((content) => content.includes('Text')), 'the text is gone from the stored file');
});

test('the draft of a new chat moves to the chat its first action created, and follows a renamed note', () => {
  const drafts = store(new MemoryAdapter());
  drafts.set(newChatDraftKey('Alt.md'), 'Entwurf');
  drafts.rename('Alt.md', 'Neu.md');
  assert.equal(drafts.get(newChatDraftKey('Alt.md')), '');
  assert.equal(drafts.get(newChatDraftKey('Neu.md')), 'Entwurf');

  drafts.move(newChatDraftKey('Neu.md'), chatDraftKey('s-new'));
  assert.equal(drafts.get(newChatDraftKey('Neu.md')), '', 'the next new chat of the note starts empty');
  assert.equal(drafts.get(chatDraftKey('s-new')), 'Entwurf');

  drafts.set(newChatDraftKey('Neu.md'), 'zweiter');
  drafts.move(newChatDraftKey('Neu.md'), chatDraftKey('s-new'));
  assert.equal(drafts.get(chatDraftKey('s-new')), 'Entwurf\nzweiter', 'nothing typed is lost');
});

test('drafts of deleted chats and of the new chat of a deleted note are forgotten', () => {
  const drafts = store(new MemoryAdapter());
  drafts.set(chatDraftKey('s-keep'), 'bleibt');
  drafts.set(chatDraftKey('s-gone'), 'weg');
  drafts.set(newChatDraftKey('Weg.md'), 'auch weg');
  drafts.set(newChatDraftKey('Da.md'), 'bleibt auch');
  drafts.retainChats((id) => id === 's-keep');
  drafts.forgetNote('Weg.md');
  assert.equal(drafts.get(chatDraftKey('s-keep')), 'bleibt');
  assert.equal(drafts.get(chatDraftKey('s-gone')), '');
  assert.equal(drafts.get(newChatDraftKey('Weg.md')), '');
  assert.equal(drafts.get(newChatDraftKey('Da.md')), 'bleibt auch', 'new-chat drafts are not chats that could be missing');
});

test('a broken or foreign file starts without drafts; the oldest drafts go beyond the limit', async () => {
  const adapter = new MemoryAdapter();
  await adapter.write(`${DIR}/drafts.json`, '{ kaputt');
  const broken = store(adapter);
  await broken.load();
  assert.equal(broken.get(chatDraftKey('s-a')), '');

  await adapter.write(`${DIR}/drafts.json`, JSON.stringify({ schema: 1, drafts: { 'chat:s-a': { text: 7, at: 1 }, other: { text: 'x', at: 1 }, 'chat:s-b': { text: 'ok', at: 2 } } }));
  const foreign = store(adapter);
  await foreign.load();
  assert.equal(foreign.get(chatDraftKey('s-a')), '');
  assert.equal(foreign.get('other'), '');
  assert.equal(foreign.get(chatDraftKey('s-b')), 'ok');

  const many = store(new MemoryAdapter());
  for (let i = 0; i < 205; i++) {
    many.set(chatDraftKey(`s-${i}`), `Entwurf ${i}`);
  }
  // Changing an old draft makes it recent again.
  many.set(chatDraftKey('s-5'), 'geändert');
  many.set(chatDraftKey('s-205'), 'neu');
  assert.equal(many.get(chatDraftKey('s-0')), '');
  assert.equal(many.get(chatDraftKey('s-5')), 'geändert');
  assert.equal(many.get(chatDraftKey('s-205')), 'neu');
});
