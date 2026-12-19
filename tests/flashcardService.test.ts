// F14 regression: deleting a note does not destroy its flashcards right away.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataAdapter } from 'obsidian';
import { ORPHAN_RETENTION_MS, type CardInput } from '../src/core/flashcards';
import { FlashcardService } from '../src/services/FlashcardService';
import { MemoryAdapter } from './support/harness';

const DIR = '.obsidian/plugins/scoped-agent';
const card: CardInput = { kind: 'basic', front: 'Was ist X?', back: 'X ist Y.', points: [], source: null };

function service(adapter: MemoryAdapter): FlashcardService {
  return new FlashcardService(adapter as unknown as DataAdapter, DIR, () => ({ ok: false, message: 'none' }) as never);
}

test('a deleted note keeps its deck aside; restoring the note brings the cards back, also after a restart', async () => {
  const adapter = new MemoryAdapter();
  const cards = service(adapter);
  cards.add('Lernen.md', [card]);
  await cards.flush();

  cards.orphanDeck('Lernen.md');
  assert.equal(cards.deck('Lernen.md'), null, 'not shown while the note is gone');
  await cards.flush();
  assert.equal(adapter.files.size, 1, 'the deck file is still there');

  const restarted = service(adapter);
  await restarted.load();
  assert.equal(restarted.deck('Lernen.md'), null);
  restarted.adoptDeck('Lernen.md');
  assert.equal(restarted.deck('Lernen.md')?.cards[0].front, 'Was ist X?');
  await restarted.flush();
});

test('reconcile: decks of missing notes are set aside, then removed after the retention time', async () => {
  const adapter = new MemoryAdapter();
  const cards = service(adapter);
  cards.add('Weg.md', [card]);
  cards.add('Da.md', [card]);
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
