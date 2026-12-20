import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addCards,
  addToRound,
  answerCard,
  buildCheckRequest,
  calendarDaysAgo,
  cardKey,
  cleanSetTitle,
  createDeck,
  createSet,
  deckStats,
  favoriteCards,
  findCard,
  MAX_CARDS_PER_CALL,
  MAX_SETS_PER_DECK,
  migrateDeck,
  ORPHAN_RETENTION_MS,
  parseCardInputs,
  parseCheck,
  pruneRound,
  shouldPurge,
  startRound,
  studyCards,
  suggestedAnswer,
} from '../src/core/flashcards';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 12);
let counter = 0;
const id = (): string => `card-${++counter}`;

function basics(...fronts: string[]) {
  return parseCardInputs(fronts.map((front) => ({ type: 'basic', front, back: `Answer to ${front}` }))).cards;
}

test('reads tool input, skipping invalid cards and capping each call', () => {
  const { cards, errors } = parseCardInputs([
    { type: 'basic', front: ' What is X? ', back: 'An x.' },
    { type: 'explain', front: 'Explain Y.', back: 'Because z.', points: ['z', '', 7], section: 'Basics' },
    { type: 'basic', front: '', back: 'missing front' },
    'nope',
    { type: 'basic', front: 'Points on basic?', back: 'Dropped.', points: ['ignored'] },
  ]);
  assert.equal(cards.length, 3);
  assert.equal(cards[0].front, 'What is X?');
  assert.deepEqual(cards[1].points, ['z']);
  assert.equal(cards[1].source, 'Basics');
  assert.deepEqual(cards[2].points, []);
  assert.equal(errors.length, 2);
  const many = parseCardInputs(Array.from({ length: MAX_CARDS_PER_CALL + 3 }, (_, i) => ({ type: 'basic', front: `Q${i}`, back: 'A' })));
  assert.equal(many.cards.length, MAX_CARDS_PER_CALL);
  assert.equal(many.errors.length, 3);
  assert.deepEqual(parseCardInputs('x').cards, []);
});

test('sets hold cards on one topic; a question is added once per set', () => {
  const deck = createDeck('deck-1', 'Notes/Bio.md', NOW);
  const energy = createSet(deck, 'set-1', 'Energie', NOW);
  const cells = createSet(deck, 'set-2', 'Zellen', NOW);
  assert.ok(energy && cells);
  const first = addCards(energy, basics('What is ATP?'), NOW, id);
  assert.equal(first.added.length, 1);
  assert.equal(first.added[0].favorite, false);
  const again = addCards(energy, basics('what is ATP', 'What is ADP?'), NOW, id);
  assert.equal(again.added.length, 1);
  assert.equal(again.duplicates, 1);
  assert.equal(addCards(cells, basics('What is ATP?'), NOW, id).added.length, 1, 'another set may ask the same');
  assert.equal(cardKey('Was ist  ATP?!'), cardKey('was ist atp'));
  assert.deepEqual(deckStats(deck), { sets: 2, cards: 3, favorites: 0 });
  assert.equal(findCard(deck, cells.cards[0].id)?.set, cells);
});

test('set titles are one short line, and a note has a limited number of sets', () => {
  assert.equal(cleanSetTitle('  Photosynthese:\n  Lichtreaktion  '), 'Photosynthese: Lichtreaktion');
  assert.equal(cleanSetTitle('x'.repeat(200)).length, 80);
  assert.equal(cleanSetTitle(7), '');
  const deck = createDeck('deck-1', 'a.md', NOW);
  for (let i = 0; i < MAX_SETS_PER_DECK; i++) {
    assert.ok(createSet(deck, `set-${i}`, `T${i}`, NOW));
  }
  assert.equal(createSet(deck, 'set-x', 'Too many', NOW), null);
});

test('a round: known cards are checked off, unknown ones come back at the end until all are known', () => {
  const round = startRound(['a', 'b', 'c']);
  answerCard(round, 'a', false);
  assert.deepEqual(round.queue, ['b', 'c', 'a']);
  answerCard(round, 'b', true);
  answerCard(round, 'c', true);
  assert.deepEqual(round.queue, ['a']);
  answerCard(round, 'a', false);
  assert.deepEqual(round.queue, ['a'], 'the last unknown card comes again right away');
  answerCard(round, 'a', true);
  assert.deepEqual(round.queue, []);
  assert.deepEqual(round.known, ['b', 'c', 'a']);
  assert.equal(round.misses, 2);
  answerCard(round, 'zzz', true);
  assert.deepEqual(round.known, ['b', 'c', 'a'], 'unknown ids are ignored');
});

test('a round follows changes of its set: new cards join, deleted ones leave', () => {
  const round = startRound(['a', 'b']);
  answerCard(round, 'a', true);
  addToRound(round, ['a', 'b', 'c']);
  assert.deepEqual(round.queue, ['b', 'c'], 'a known card is not asked again');
  pruneRound(round, (card) => card !== 'b');
  assert.deepEqual(round.queue, ['c']);
});

test('favorites: only marked cards, from one set or from all', () => {
  const deck = createDeck('deck-1', 'a.md', NOW);
  const one = createSet(deck, 'set-1', 'Eins', NOW);
  const two = createSet(deck, 'set-2', 'Zwei', NOW);
  assert.ok(one && two);
  addCards(one, basics('A?', 'B?'), NOW, id);
  addCards(two, basics('C?'), NOW, id);
  one.cards[1].favorite = true;
  two.cards[0].favorite = true;
  assert.deepEqual(studyCards(deck, { setId: 'set-1', favoritesOnly: false }), one.cards.map((card) => card.id));
  assert.deepEqual(studyCards(deck, { setId: 'set-1', favoritesOnly: true }), [one.cards[1].id]);
  assert.deepEqual(studyCards(deck, { setId: null, favoritesOnly: true }), [one.cards[1].id, two.cards[0].id]);
  assert.equal(deckStats(deck).favorites, 2);
  assert.deepEqual(
    favoriteCards(deck).map((favorite) => [favorite.card.front, favorite.set.title]),
    [
      ['B?', 'Eins'],
      ['C?', 'Zwei'],
    ],
  );
});

test('the last round counts in calendar days, not in 24-hour steps', () => {
  const evening = new Date(2026, 11, 18, 23, 30).getTime();
  assert.equal(calendarDaysAgo(evening, new Date(2026, 11, 19, 0, 10).getTime()), 1, 'just after midnight it was yesterday');
  assert.equal(calendarDaysAgo(evening, new Date(2026, 11, 18, 23, 59).getTime()), 0);
  assert.equal(calendarDaysAgo(evening, new Date(2027, 0, 2, 8).getTime()), 15);
});

test('builds the check request and reads the verdict', () => {
  const request = buildCheckRequest({ front: 'Explain osmosis.', back: 'Water moves …', points: ['semi-permeable membrane'] }, '  Water flows to the salty side. ');
  assert.match(request, /<learner_explanation>\nWater flows to the salty side.\n<\/learner_explanation>/);
  assert.match(request, /- semi-permeable membrane/);

  const parsed = parseCheck('```json\n{"verdict":"Partial","summary":"Good start.","correct":["direction"],"missing":["membrane"],"mistakes":[],"tip":"Name the membrane."}\n```');
  assert.equal(parsed.verdict, 'partial');
  assert.deepEqual(parsed.missing, ['membrane']);
  assert.equal(parsed.tip, 'Name the membrane.');
  assert.equal(suggestedAnswer(parsed.verdict), 'unknown', 'only a correct explanation checks the card off');
  assert.equal(suggestedAnswer('correct'), 'known');

  const plain = parseCheck('Looks right to me, but mention the membrane.');
  assert.equal(plain.verdict, null);
  assert.equal(plain.summary, 'Looks right to me, but mention the membrane.');
  assert.equal(suggestedAnswer(null), null);
  assert.equal(parseCheck('{"verdict":"incorrect","summary":""}').verdict, 'incorrect');
});

test('a deck of the first format becomes one set named after the note, cards kept', () => {
  const deck = migrateDeck({
    schema: 1,
    id: 'deck-9',
    path: 'Kurse/Biologie.md',
    updatedAt: 5,
    cards: [{ id: 'c', front: 'F', back: 'B', kind: 'explain', review: { due: 5 }, lastVerdict: 'partial', createdAt: 3 }, { front: 'no id' }],
  });
  assert.ok(deck);
  assert.equal(deck.schema, 2);
  assert.equal(deck.sets.length, 1);
  assert.equal(deck.sets[0].title, 'Biologie');
  assert.deepEqual(
    deck.sets[0].cards.map((card) => [card.id, card.kind, card.lastVerdict, card.favorite]),
    [['c', 'explain', 'partial', false]],
  );
  assert.equal('review' in deck.sets[0].cards[0], false, 'the old schedule is dropped');
  assert.deepEqual(migrateDeck({ schema: 1, id: 'd', path: 'leer.md', cards: [] })?.sets, []);
});

test('current deck files are checked; foreign JSON is rejected', () => {
  const deck = migrateDeck({
    schema: 2,
    id: 'deck-1',
    path: 'a.md',
    sets: [{ id: 'set-1', title: 'T', cards: [{ id: 'c', front: 'F', back: 'B', favorite: true }], studiedAt: 9 }, { title: 'no id' }, null],
  });
  assert.ok(deck);
  assert.equal(deck.sets.length, 1);
  assert.equal(deck.sets[0].cards[0].favorite, true);
  assert.equal(deck.sets[0].studiedAt, 9);
  assert.equal(migrateDeck({ schema: 3, id: 'x', path: 'y', sets: [] }), null);
  assert.equal(migrateDeck({ schema: 2 }), null);
  assert.equal(migrateDeck(null), null);
});

test('F14 regression: decks of deleted notes are kept 30 days, then purged', () => {
  const deck = createDeck('deck-1', 'x.md', NOW);
  assert.equal(shouldPurge(deck, NOW + 365 * DAY), false, 'a deck in use is never purged');
  deck.orphanedAt = NOW;
  assert.equal(shouldPurge(deck, NOW + ORPHAN_RETENTION_MS - 1), false);
  assert.equal(shouldPurge(deck, NOW + ORPHAN_RETENTION_MS + 1), true);
  assert.equal(migrateDeck(JSON.parse(JSON.stringify(deck)))?.orphanedAt, NOW, 'the mark survives saving');
});
