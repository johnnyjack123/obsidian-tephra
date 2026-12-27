import assert from 'node:assert/strict';
import { test } from 'node:test';
import { noteShown, type EditorNoteState } from '../src/core/noteFollow';

const start: EditorNoteState = { shown: 'A.md', held: null };

test('the chat follows every change of the note in the editor', () => {
  const change = noteShown(start, 'B.md', false);
  assert.equal(change.follow, 'B.md');
  assert.deepEqual(change.state, { shown: 'B.md', held: null });
});

test('the same note again changes nothing, so a chat the user picked stays', () => {
  const change = noteShown(start, 'A.md', false);
  assert.equal(change.follow, null);
  assert.equal(change.state, start);
});

test('a note opened from the chat keeps the chat until the editor moves on', () => {
  const held: EditorNoteState = { shown: 'A.md', held: 'B.md' };
  const opened = noteShown(held, 'B.md', false);
  assert.equal(opened.follow, null);
  assert.deepEqual(opened.state, { shown: 'B.md', held: 'B.md' });
  // Going on to a third note ends the hold, and coming back is a change like any other.
  const onward = noteShown(opened.state, 'C.md', false);
  assert.equal(onward.follow, 'C.md');
  assert.deepEqual(onward.state, { shown: 'C.md', held: null });
  assert.equal(noteShown(onward.state, 'B.md', false).follow, 'B.md');
});

test('a pinned chat never follows, but still knows which note is shown', () => {
  const change = noteShown(start, 'B.md', true);
  assert.equal(change.follow, null);
  assert.deepEqual(change.state, { shown: 'B.md', held: null });
});

test('without a note in the editor the chat stays where it is', () => {
  const change = noteShown({ shown: 'A.md', held: 'B.md' }, null, false);
  assert.equal(change.follow, null);
  assert.deepEqual(change.state, { shown: null, held: null });
});
