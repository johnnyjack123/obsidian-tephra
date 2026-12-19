import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addCards,
  buildCheckRequest,
  cardKey,
  createDeck,
  deckStats,
  delayParts,
  MAX_CARDS_PER_CALL,
  migrateDeck,
  ORPHAN_RETENTION_MS,
  shouldPurge,
  nextReview,
  parseCardInputs,
  parseCheck,
  previewDelays,
  studyQueue,
  suggestedRating,
  type CardReview,
} from '../src/core/flashcards';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 12);
let counter = 0;
const id = (): string => `card-${++counter}`;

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

test('adds cards once per question', () => {
  const deck = createDeck('deck-1', 'Notes/Bio.md', NOW);
  const first = addCards(deck, parseCardInputs([{ type: 'basic', front: 'What is ATP?', back: 'Energy carrier.' }]).cards, NOW, id);
  assert.equal(first.added.length, 1);
  assert.equal(first.added[0].review.due, NOW);
  const again = addCards(deck, parseCardInputs([{ type: 'basic', front: 'what is ATP', back: 'Same question.' }, { type: 'basic', front: 'What is ADP?', back: 'x' }]).cards, NOW, id);
  assert.equal(again.added.length, 1);
  assert.equal(again.duplicates, 1);
  assert.equal(deck.cards.length, 2);
  assert.equal(cardKey('Was ist  ATP?!'), cardKey('was ist atp'));
});

test('schedules reviews: new cards 1/2/4 days, learned cards grow', () => {
  const fresh: CardReview = { due: NOW, interval: 0, ease: 2.5, reps: 0, lapses: 0, last: null };
  const delays = previewDelays(fresh, NOW);
  assert.equal(delays.hard, DAY);
  assert.equal(delays.good, 2 * DAY);
  assert.equal(delays.easy, 4 * DAY);
  assert.ok(delays.again < DAY);

  const learned = nextReview(fresh, 'good', NOW);
  assert.equal(learned.interval, 2);
  assert.equal(learned.reps, 1);
  const later = nextReview(learned, 'good', NOW + 2 * DAY);
  assert.equal(later.interval, 5);
  const preview = previewDelays(learned, NOW);
  assert.ok(preview.hard < preview.good && preview.good < preview.easy);

  const forgotten = nextReview(later, 'again', NOW);
  assert.equal(forgotten.reps, 0);
  assert.equal(forgotten.lapses, 1);
  assert.ok(forgotten.ease < later.ease);
  assert.equal(nextReview(fresh, 'again', NOW).lapses, 0);
});

test('counts due cards and orders the study queue', () => {
  const deck = createDeck('deck-2', 'a.md', NOW);
  addCards(deck, parseCardInputs([{ type: 'basic', front: 'A', back: '1' }, { type: 'basic', front: 'B', back: '2' }, { type: 'basic', front: 'C', back: '3' }]).cards, NOW, id);
  const [a, b, c] = deck.cards;
  a.review = { ...a.review, due: NOW - DAY, last: NOW - 3 * DAY, reps: 1, interval: 2 };
  b.review = { ...b.review, due: NOW + DAY, last: NOW - DAY, reps: 1, interval: 2 };
  assert.deepEqual(deckStats(deck, NOW), { total: 3, due: 2, fresh: 1 });
  assert.deepEqual(studyQueue(deck, NOW, false), [a.id, c.id]);
  assert.deepEqual(studyQueue(deck, NOW, true), [a.id, b.id, c.id]);
  assert.deepEqual(deckStats(null, NOW), { total: 0, due: 0, fresh: 0 });
});

test('formats delays in sensible units', () => {
  assert.deepEqual(delayParts(10 * 60_000), { value: 10, unit: 'minute' });
  assert.deepEqual(delayParts(5 * 3_600_000), { value: 5, unit: 'hour' });
  assert.deepEqual(delayParts(3 * DAY), { value: 3, unit: 'day' });
  assert.deepEqual(delayParts(90 * DAY), { value: 3, unit: 'month' });
  assert.deepEqual(delayParts(730 * DAY), { value: 2, unit: 'year' });
});

test('builds the check request and reads the verdict', () => {
  const request = buildCheckRequest({ front: 'Explain osmosis.', back: 'Water moves …', points: ['semi-permeable membrane'] }, '  Water flows to the salty side. ');
  assert.match(request, /<learner_explanation>\nWater flows to the salty side.\n<\/learner_explanation>/);
  assert.match(request, /- semi-permeable membrane/);

  const parsed = parseCheck('```json\n{"verdict":"Partial","summary":"Good start.","correct":["direction"],"missing":["membrane"],"mistakes":[],"tip":"Name the membrane."}\n```');
  assert.equal(parsed.verdict, 'partial');
  assert.deepEqual(parsed.missing, ['membrane']);
  assert.equal(parsed.tip, 'Name the membrane.');
  assert.equal(suggestedRating(parsed.verdict), 'hard');

  const plain = parseCheck('Looks right to me, but mention the membrane.');
  assert.equal(plain.verdict, null);
  assert.equal(plain.summary, 'Looks right to me, but mention the membrane.');
  assert.equal(suggestedRating(null), null);
  assert.equal(parseCheck('{"verdict":"incorrect","summary":""}').verdict, 'incorrect');
});

test('migrates deck files and rejects foreign JSON', () => {
  const deck = migrateDeck({ schema: 1, id: 'deck-9', path: 'x.md', cards: [{ id: 'c', front: 'F', back: 'B', kind: 'explain', review: { due: 5 } }, { front: 'no id' }] });
  assert.ok(deck);
  assert.equal(deck.cards.length, 1);
  assert.equal(deck.cards[0].review.ease, 2.5);
  assert.equal(deck.cards[0].review.last, null);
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
