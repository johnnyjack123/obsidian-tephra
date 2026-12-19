// The agent's flashcard tools work on sets: start one, extend it by id, list sets and their cards.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness } from './support/harness';

const NOTE = '# Zellbiologie\n\nATP ist der Energieträger der Zelle.';
const basic = (front: string) => ({ type: 'basic', front, back: `Antwort: ${front}` });

test('create_flashcards starts a set with a title and extends it by its id', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { 'Bio.md': NOTE } });
  const created = await h.call('create_flashcards', { title: 'Energie', cards: [basic('Was ist ATP?'), basic('Wo entsteht ATP?')] });
  assert.equal(created.isError, false);
  const deck = h.flashcards.deck('Bio.md');
  assert.equal(deck?.sets.length, 1);
  const set = deck!.sets[0];
  assert.equal(set.title, 'Energie');
  assert.ok(created.content.includes(set.id), 'the agent learns the id to extend the set later');

  const extended = await h.call('create_flashcards', { set: set.id, cards: [basic('Was ist ADP?'), basic('was ist ATP')] });
  assert.equal(extended.isError, false);
  assert.match(extended.content, /Skipped 1/);
  assert.equal(h.flashcards.set('Bio.md', set.id)?.cards.length, 3);

  await h.call('create_flashcards', { title: 'Membranen', cards: [basic('Was ist Osmose?')] });
  assert.equal(h.flashcards.deck('Bio.md')?.sets.length, 2, 'a different topic gets its own set');
});

test('create_flashcards refuses an unknown set id and a new set without title', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { 'Bio.md': NOTE } });
  const unknown = await h.call('create_flashcards', { set: 'set-erfunden', cards: [basic('Q?')] });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content, /no set with that id/);
  const untitled = await h.call('create_flashcards', { cards: [basic('Q?')] });
  assert.equal(untitled.isError, true);
  assert.match(untitled.content, /title/);
  assert.equal(h.flashcards.deck('Bio.md'), null, 'nothing was stored');
});

test('list_flashcards lists the sets, then the questions of one set', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { 'Bio.md': NOTE } });
  assert.match((await h.call('list_flashcards', {})).content, /no flashcard sets yet/);
  await h.call('create_flashcards', { title: 'Energie', cards: [basic('Was ist ATP?')] });
  const set = h.flashcards.deck('Bio.md')!.sets[0];
  h.flashcards.toggleFavorite('Bio.md', set.cards[0].id);

  const sets = await h.call('list_flashcards', {});
  assert.match(sets.content, new RegExp(`${set.id} "Energie": 1 card\\(s\\), 1 marked as favorite`));
  const cards = await h.call('list_flashcards', { set: set.id });
  assert.match(cards.content, /1\. \[basic\] Was ist ATP\? \(favorite\)/);
  assert.equal((await h.call('list_flashcards', { set: 'nope' })).isError, true);
});
