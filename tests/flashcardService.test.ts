// Flashcard storage: sets, favorites, old files, and (F14) decks of deleted notes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataAdapter } from 'obsidian';
import { ORPHAN_RETENTION_MS, type CardInput } from '../src/core/flashcards';
import { PluginFolder } from '../src/security/FileGuard';
import { FlashcardService } from '../src/services/FlashcardService';
import { MemoryAdapter } from './support/harness';

const DIR = '.obsidian/plugins/tephra';
const card: CardInput = { kind: 'basic', front: 'Was ist X?', back: 'X ist Y.', points: [], source: null };

function service(adapter: MemoryAdapter): FlashcardService {
  return new FlashcardService(PluginFolder.open(adapter as unknown as DataAdapter, DIR), () => ({ ok: false, message: 'none' }) as never);
}

test('a deleted note keeps its deck aside; restoring the note brings the cards back, also after a restart', async () => {
  const adapter = new MemoryAdapter();
  const cards = service(adapter);
  cards.add('Lernen.md', { title: 'Grundlagen' }, [card]);
  await cards.flush();

  cards.orphanDeck('Lernen.md');
  assert.equal(cards.deck('Lernen.md'), null, 'not shown while the note is gone');
  await cards.flush();
  assert.equal(adapter.files.size, 1, 'the deck file is still there');

  const restarted = service(adapter);
  await restarted.load();
  assert.equal(restarted.deck('Lernen.md'), null);
  restarted.adoptDeck('Lernen.md');
  assert.equal(restarted.deck('Lernen.md')?.sets[0].cards[0].front, 'Was ist X?');
  await restarted.flush();
});

test('reconcile: decks of missing notes are set aside, then removed after the retention time', async () => {
  const adapter = new MemoryAdapter();
  const cards = service(adapter);
  cards.add('Weg.md', { title: 'A' }, [card]);
  cards.add('Da.md', { title: 'B' }, [card]);
  await cards.flush();

  const now = Date.now();
  await cards.reconcile((path) => path === 'Da.md', now);
  await cards.flush();
  assert.equal(cards.deck('Weg.md'), null);
  assert.ok(cards.deck('Da.md'));
  assert.equal(adapter.files.size, 2);

  await cards.reconcile((path) => path === 'Da.md', now + ORPHAN_RETENTION_MS + 60_000);
  await cards.flush();
  assert.equal(adapter.files.size, 1, 'only the deck of the existing note is left');
});

test('the agent starts sets and extends them by id; unknown ids and missing titles add nothing', async () => {
  const adapter = new MemoryAdapter();
  const cards = service(adapter);
  const created = cards.add('Bio.md', { title: ' Zellen ' }, [card]);
  assert.ok(created.ok && created.created);
  const setId = created.set.id;
  const extended = cards.add('Bio.md', { setId }, [{ ...card, front: 'Was ist Z?' }, card]);
  assert.ok(extended.ok && !extended.created);
  assert.equal(extended.added, 1);
  assert.equal(extended.duplicates, 1);
  assert.deepEqual(cards.add('Bio.md', { setId: 'set-erfunden' }, [card]), { ok: false, reason: 'unknown-set' });
  assert.deepEqual(cards.add('Bio.md', {}, [card]), { ok: false, reason: 'missing-title' });
  const duplicateOnly = cards.add('Bio.md', { title: 'Leer' }, []);
  assert.ok(duplicateOnly.ok && !duplicateOnly.created);
  assert.equal(cards.stats('Bio.md').sets, 1, 'a new set without cards is not kept');
  await cards.flush();
});

test('favorites, study marks and deletions are saved; an emptied set disappears', async () => {
  const adapter = new MemoryAdapter();
  const cards = service(adapter);
  const result = cards.add('Bio.md', { title: 'Zellen' }, [card, { ...card, front: 'Was ist Z?' }]);
  assert.ok(result.ok);
  const [first, second] = result.set.cards;
  assert.equal(cards.toggleFavorite('Bio.md', first.id), true);
  cards.markStudied('Bio.md', result.set.id);
  await cards.flush();

  const restarted = service(adapter);
  await restarted.load();
  const set = restarted.set('Bio.md', result.set.id);
  assert.equal(set?.cards[0].favorite, true);
  assert.equal(typeof set?.studiedAt, 'number');

  restarted.remove('Bio.md', first.id);
  restarted.remove('Bio.md', second.id);
  assert.equal(restarted.deck('Bio.md'), null, 'no sets left: the deck is gone');
  await restarted.flush();
  assert.equal(adapter.files.size, 0);
});

test('a deck file of the first format is converted once and keeps its cards', async () => {
  const adapter = new MemoryAdapter();
  const file = `${DIR}/flashcards/deck-old.json`;
  await adapter.mkdir(`${DIR}/flashcards`);
  await adapter.write(file, JSON.stringify({ schema: 1, id: 'deck-old', path: 'Kurs.md', cards: [{ id: 'c1', front: 'F', back: 'B', review: { due: 1, interval: 3 } }] }));
  const cards = service(adapter);
  await cards.load();
  assert.equal(cards.deck('Kurs.md')?.sets[0].title, 'Kurs');
  await cards.flush();
  const saved = JSON.parse(adapter.files.get(file) ?? '{}') as { schema: number; sets: Array<{ cards: unknown[] }> };
  assert.equal(saved.schema, 2);
  assert.equal(saved.sets[0].cards.length, 1);
});
