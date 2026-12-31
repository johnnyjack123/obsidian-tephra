// Drafts of the message box: one per chat, kept across restarts in this device's local storage.
import assert from 'node:assert/strict';
import { test } from 'node:test';
// Only for its `window`: the store schedules saves with window.setTimeout and imports nothing at runtime from "obsidian".
import './support/obsidian-mock';
import { chatDraftKey, DraftStore, newChatDraftKey, type DraftChange, type DraftStorage } from '../src/services/DraftStore';

const KEY = 'tephra-drafts';

/** Local storage as Obsidian keeps it: a JSON copy per key. */
class FakeStorage implements DraftStorage {
  readonly stored = new Map<string, string>();
  writes = 0;
  fail = false;
  /** Like Chromium: a write is refused only if it grows the stored value past this size. */
  quota = Infinity;

  loadLocalStorage(key: string): unknown {
    const value = this.stored.get(key);
    return value === undefined ? null : JSON.parse(value);
  }

  saveLocalStorage(key: string, data: unknown): void {
    if (data === null) {
      // Removing needs no space, so it works also when the storage is full.
      this.stored.delete(key);
      return;
    }
    const json = JSON.stringify(data);
    if (this.fail || (json.length > (this.stored.get(key)?.length ?? 0) && json.length > this.quota)) {
      throw new Error('quota exceeded');
    }
    this.writes++;
    this.stored.set(key, json);
  }
}

function restart(storage: FakeStorage): DraftStore {
  const drafts = new DraftStore(storage);
  drafts.load();
  return drafts;
}

/** Runs `body` with `Date.now` under the test's control. */
function atTime(body: (advance: (ms: number) => void) => void): void {
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    body((ms) => {
      now += ms;
    });
  } finally {
    Date.now = realNow;
  }
}

test('every chat keeps its own draft, also after a restart', () => {
  const storage = new FakeStorage();
  const drafts = new DraftStore(storage);
  drafts.set(chatDraftKey('s-a'), 'Frage an A\nzweite Zeile ');
  drafts.set(chatDraftKey('s-b'), 'Frage an B');
  drafts.set(newChatDraftKey('Ordner/Notiz.md'), 'Neuer Chat');
  assert.equal(drafts.get(chatDraftKey('s-a')), 'Frage an A\nzweite Zeile ', 'kept exactly as typed');
  assert.equal(drafts.get(chatDraftKey('s-c')), '', 'a chat without a draft starts empty');
  drafts.flush();

  const restarted = restart(storage);
  assert.equal(restarted.get(chatDraftKey('s-a')), 'Frage an A\nzweite Zeile ');
  assert.equal(restarted.get(chatDraftKey('s-b')), 'Frage an B');
  assert.equal(restarted.get(newChatDraftKey('Ordner/Notiz.md')), 'Neuer Chat');
});

test('an emptied draft is forgotten and leaves the storage', () => {
  const storage = new FakeStorage();
  const drafts = new DraftStore(storage);
  drafts.set(chatDraftKey('s-a'), 'Text');
  drafts.flush();
  drafts.set(chatDraftKey('s-a'), '');
  drafts.flush();
  assert.equal(restart(storage).get(chatDraftKey('s-a')), '');
  assert.ok(!(storage.stored.get(KEY) ?? '').includes('Text'), 'the text is gone from the stored data');
});

test('the draft of a new chat moves to the chat its first action created, and follows a renamed note', () => {
  const drafts = new DraftStore(new FakeStorage());
  const changes: DraftChange[] = [];
  drafts.onChange((change) => changes.push(change));
  drafts.set(newChatDraftKey('Alt.md'), 'Entwurf');
  changes.length = 0;
  drafts.rename('Alt.md', 'Neu.md');
  assert.equal(drafts.get(newChatDraftKey('Alt.md')), '');
  assert.equal(drafts.get(newChatDraftKey('Neu.md')), 'Entwurf');
  assert.deepEqual(changes, [{ key: newChatDraftKey('Neu.md'), text: 'Entwurf', from: newChatDraftKey('Alt.md') }], 'a box showing the old key follows');

  drafts.move(newChatDraftKey('Neu.md'), chatDraftKey('s-new'));
  assert.equal(drafts.get(newChatDraftKey('Neu.md')), '', 'the next new chat of the note starts empty');
  assert.equal(drafts.get(chatDraftKey('s-new')), 'Entwurf');

  drafts.set(newChatDraftKey('Neu.md'), 'zweiter');
  drafts.move(newChatDraftKey('Neu.md'), chatDraftKey('s-new'));
  assert.equal(drafts.get(chatDraftKey('s-new')), 'Entwurf\nzweiter', 'nothing typed is lost');
  drafts.flush();
});

test("a draft left under a renamed note's new path belonged to a note that is gone and is replaced", () => {
  const drafts = new DraftStore(new FakeStorage());
  drafts.set(newChatDraftKey('Ideen.md'), 'alt');
  drafts.set(newChatDraftKey('Entwurf.md'), 'mein');
  drafts.rename('Entwurf.md', 'Ideen.md');
  assert.equal(drafts.get(newChatDraftKey('Ideen.md')), 'mein');

  const changes: DraftChange[] = [];
  drafts.onChange((change) => changes.push(change));
  drafts.set(newChatDraftKey('Weg.md'), 'veraltet');
  changes.length = 0;
  drafts.rename('Leer.md', 'Weg.md');
  assert.equal(drafts.get(newChatDraftKey('Weg.md')), '', 'also when the renamed note had no draft');
  assert.deepEqual(changes, [{ key: newChatDraftKey('Weg.md'), text: '', from: newChatDraftKey('Leer.md') }]);
  drafts.flush();
});

test('renaming a note without any draft is still announced, so that its empty box follows the note', () => {
  const drafts = new DraftStore(new FakeStorage());
  const changes: DraftChange[] = [];
  drafts.onChange((change) => changes.push(change));
  drafts.rename('Untitled.md', 'Meeting.md');
  assert.deepEqual(changes, [{ key: newChatDraftKey('Meeting.md'), text: '', from: newChatDraftKey('Untitled.md') }]);
  // The box now types under the new path; sending moves it to the chat and leaves nothing behind.
  drafts.set(newChatDraftKey('Meeting.md'), 'Frage');
  drafts.move(newChatDraftKey('Meeting.md'), chatDraftKey('s-m'));
  assert.equal(drafts.get(newChatDraftKey('Untitled.md')), '', 'the next new note of that name starts empty');
  assert.equal(drafts.get(chatDraftKey('s-m')), 'Frage');
  drafts.rename('Gleich.md', 'Gleich.md');
  assert.equal(changes.length, 4, 'no change for a rename onto the same path');
  drafts.flush();
});

test('a chat missing at startup keeps its draft until it has been missing for the whole grace period', () => {
  atTime((advance) => {
    const DAY = 24 * 60 * 60 * 1000;
    const storage = new FakeStorage();
    const drafts = new DraftStore(storage);
    drafts.set(chatDraftKey('s-alt'), 'lange nicht angefasst');
    drafts.flush();
    advance(40 * DAY);
    let start = restart(storage);
    start.retainChats(() => true, 30 * DAY);
    start.flush();
    advance(5 * DAY);
    start = restart(storage);
    start.retainChats(() => false, 30 * DAY);
    assert.equal(start.get(chatDraftKey('s-alt')), 'lange nicht angefasst', 'an old draft whose chat was found 5 days ago stays');
    start.flush();
    advance(31 * DAY);
    start = restart(storage);
    start.retainChats(() => false, 30 * DAY);
    assert.equal(start.get(chatDraftKey('s-alt')), '', 'missing since its last sighting for more than 30 days');
    start.flush();
  });
});

test('only chats that disappear while running lose their drafts, not chats that were never loaded', () => {
  const drafts = new DraftStore(new FakeStorage());
  drafts.set(chatDraftKey('s-a'), 'A');
  drafts.set(chatDraftKey('s-b'), 'B');
  drafts.set(chatDraftKey('s-unloaded'), 'Datei kaputt oder noch nicht da');
  drafts.trackChats(['s-a', 's-b']);
  assert.equal(drafts.get(chatDraftKey('s-unloaded')), 'Datei kaputt oder noch nicht da', 'the first call only notes the chats');
  drafts.trackChats(['s-a', 's-b', 's-new']);
  drafts.trackChats(['s-a', 's-new']);
  assert.equal(drafts.get(chatDraftKey('s-a')), 'A');
  assert.equal(drafts.get(chatDraftKey('s-b')), '', 'deleted');
  assert.equal(drafts.get(chatDraftKey('s-unloaded')), 'Datei kaputt oder noch nicht da');
  drafts.flush();
});

test('drafts of deleted chats, of chats missing for long and of new chats on missing notes are forgotten', () => {
  atTime((advance) => {
    const drafts = new DraftStore(new FakeStorage());
    drafts.set(chatDraftKey('s-keep'), 'bleibt');
    drafts.set(chatDraftKey('s-gone'), 'weg');
    drafts.set(chatDraftKey('s-old'), 'lange vermisst');
    advance(40 * 24 * 60 * 60 * 1000);
    drafts.set(chatDraftKey('s-young'), 'Datei kommt noch');
    drafts.set(newChatDraftKey('Weg.md'), 'auch weg');
    drafts.set(newChatDraftKey('Ordner/Drin.md'), 'mit dem Ordner weg');
    drafts.set(newChatDraftKey('Da.md'), 'bleibt auch');
    const changes: DraftChange[] = [];
    drafts.onChange((change) => changes.push(change));

    drafts.forgetChats(['s-gone']);
    drafts.retainChats((id) => id === 's-keep', 30 * 24 * 60 * 60 * 1000);
    drafts.forgetNote('Weg.md');
    drafts.retainNotes((path) => !path.startsWith('Ordner/'));
    assert.equal(drafts.get(chatDraftKey('s-keep')), 'bleibt');
    assert.equal(drafts.get(chatDraftKey('s-gone')), '');
    assert.equal(drafts.get(chatDraftKey('s-old')), '', 'missing for more than the grace period');
    assert.equal(drafts.get(chatDraftKey('s-young')), 'Datei kommt noch', 'its chat may still be syncing');
    assert.equal(drafts.get(newChatDraftKey('Weg.md')), '');
    assert.equal(drafts.get(newChatDraftKey('Ordner/Drin.md')), '');
    assert.equal(drafts.get(newChatDraftKey('Da.md')), 'bleibt auch');
    assert.deepEqual(
      changes.map((change) => change.key),
      [chatDraftKey('s-gone'), chatDraftKey('s-old'), newChatDraftKey('Weg.md'), newChatDraftKey('Ordner/Drin.md')],
      'boxes showing them are emptied',
    );
    assert.ok(changes.every((change) => change.text === ''));

    drafts.clear();
    assert.equal(drafts.get(chatDraftKey('s-keep')), '');
    assert.equal(drafts.get(newChatDraftKey('Da.md')), '', 'deleting all chats also takes the drafts of new chats');
    drafts.flush();
  });
});

test('broken or foreign stored data starts without drafts', () => {
  const storage = new FakeStorage();
  storage.stored.set(KEY, JSON.stringify('kaputt'));
  assert.equal(restart(storage).get(chatDraftKey('s-a')), '');

  storage.stored.set(KEY, JSON.stringify({ schema: 2, drafts: { 'chat:s-a': { text: 'neu', at: 1 } } }));
  assert.equal(restart(storage).get(chatDraftKey('s-a')), '', 'a newer format is not guessed at');

  storage.stored.set(
    KEY,
    JSON.stringify({ schema: 1, drafts: { 'chat:s-a': { text: 7, at: 1 }, other: { text: 'x', at: 1 }, 'chat:s-c': { text: 'y', at: 'gestern' }, 'chat:s-b': { text: 'ok', at: 2 } } }),
  );
  const foreign = restart(storage);
  assert.equal(foreign.get(chatDraftKey('s-a')), '');
  assert.equal(foreign.get('other'), '');
  assert.equal(foreign.get(chatDraftKey('s-c')), '');
  assert.equal(foreign.get(chatDraftKey('s-b')), 'ok');

  const throwing: DraftStorage = {
    loadLocalStorage: () => {
      throw new SyntaxError('Unexpected token');
    },
    saveLocalStorage: () => undefined,
  };
  const realWarn = console.warn;
  const warnings: unknown[] = [];
  console.warn = (...data: unknown[]) => warnings.push(data);
  try {
    const drafts = new DraftStore(throwing);
    drafts.load();
    assert.equal(drafts.get(chatDraftKey('s-b')), '');
  } finally {
    console.warn = realWarn;
  }
  assert.equal(warnings.length, 1, 'reported in the console');
});

test('limits: the newest 200 drafts, long drafts not across a restart, and a cap on all stored text', () => {
  atTime((advance) => {
    const many = new DraftStore(new FakeStorage());
    for (let i = 0; i < 205; i++) {
      many.set(chatDraftKey(`s-${i}`), `Entwurf ${i}`);
      advance(1);
    }
    // Changing an old draft makes it recent again.
    many.set(chatDraftKey('s-5'), 'geändert');
    many.set(chatDraftKey('s-205'), 'neu');
    assert.equal(many.get(chatDraftKey('s-0')), '');
    assert.equal(many.get(chatDraftKey('s-5')), 'geändert');
    assert.equal(many.get(chatDraftKey('s-205')), 'neu');
    many.flush();

    const storage = new FakeStorage();
    const drafts: Record<string, { text: string; at: number }> = {};
    for (let i = 0; i < 1000; i++) {
      drafts[chatDraftKey(`s-${i}`)] = { text: `Entwurf ${i}`, at: i };
    }
    drafts[chatDraftKey('riesig')] = { text: 'x'.repeat(100_001), at: 2000 };
    storage.stored.set(KEY, JSON.stringify({ schema: 1, drafts }));
    const loaded = restart(storage);
    assert.equal(loaded.get(chatDraftKey('s-799')), '', 'stored data from elsewhere is cut to the limit on loading');
    assert.equal(loaded.get(chatDraftKey('s-800')), 'Entwurf 800');
    assert.equal(loaded.get(chatDraftKey('s-999')), 'Entwurf 999');
    assert.equal(loaded.get(chatDraftKey('riesig')), '');

    const sized = new FakeStorage();
    const store = new DraftStore(sized);
    assert.equal(store.set(chatDraftKey('s-lang'), 'x'.repeat(100_000)), true);
    advance(1);
    assert.equal(store.set(chatDraftKey('s-zu-lang'), 'y'.repeat(100_001)), false, 'too long to outlast a restart');
    assert.equal(store.get(chatDraftKey('s-zu-lang')).length, 100_001, 'but kept in memory');
    for (let i = 0; i < 5; i++) {
      advance(1);
      store.set(chatDraftKey(`s-voll-${i}`), 'z'.repeat(100_000));
    }
    store.flush();
    const after = restart(sized);
    assert.equal(after.get(chatDraftKey('s-zu-lang')), '');
    assert.equal(after.get(chatDraftKey('s-lang')), '', 'the oldest give way when all stored text would pass the cap');
    assert.equal(after.get(chatDraftKey('s-voll-4')).length, 100_000);
    assert.ok((sized.stored.get(KEY) ?? '').length < 520_000);
  });
});

test('saving: nothing pending writes nothing, a failed save is tried again, and continuous typing is saved now and then', () => {
  const storage = new FakeStorage();
  const drafts = new DraftStore(storage);
  drafts.flush();
  assert.equal(storage.writes, 0);

  storage.fail = true;
  const realError = console.error;
  console.error = () => undefined;
  try {
    drafts.set(chatDraftKey('s-a'), 'wichtig');
    drafts.flush();
  } finally {
    console.error = realError;
  }
  storage.fail = false;
  drafts.flush();
  assert.equal(restart(storage).get(chatDraftKey('s-a')), 'wichtig', 'the next flush writes what failed');
  drafts.flush();
  assert.equal(storage.writes, 1, 'and only once');

  // Full storage when a sent draft is cleared: the older copy must not bring the text back.
  storage.fail = true;
  console.error = () => undefined;
  try {
    drafts.set(chatDraftKey('s-a'), '');
    drafts.flush();
  } finally {
    console.error = realError;
  }
  assert.equal(restart(storage).get(chatDraftKey('s-a')), '', 'the stale copy is removed');
  storage.fail = false;

  atTime((advance) => {
    const typing = new FakeStorage();
    const store = new DraftStore(typing);
    let text = '';
    for (let i = 0; i < 30; i++) {
      text += 'a';
      store.set(chatDraftKey('s-a'), text);
      advance(200);
    }
    assert.ok(typing.writes >= 1, 'saved without a pause in typing');
    store.flush();
    assert.equal(restart(typing).get(chatDraftKey('s-a')), text);
  });
});

test('full storage: a growing save keeps the untouched drafts, drops the changed one and tells the user once', () => {
  atTime((advance) => {
    const storage = new FakeStorage();
    let told = 0;
    const drafts = new DraftStore(storage, () => told++);
    for (let i = 0; i < 10; i++) {
      drafts.set(chatDraftKey(`s-${i}`), `Entwurf ${i}`);
    }
    drafts.flush();
    storage.quota = (storage.stored.get(KEY) ?? '').length;

    // Sending clears a draft: the stored value shrinks, which full storage still accepts.
    drafts.set(chatDraftKey('s-0'), '');
    drafts.flush();
    assert.equal(restart(storage).get(chatDraftKey('s-0')), '');
    assert.equal(told, 0);
    // Full again, e.g. by another plugin.
    storage.quota = (storage.stored.get(KEY) ?? '').length;

    const realError = console.error;
    console.error = () => undefined;
    try {
      advance(1);
      drafts.set(chatDraftKey('s-1'), 'Entwurf 1 mit viel mehr Text');
      drafts.flush();
      advance(1);
      drafts.set(chatDraftKey('s-2'), 'Entwurf 2 auch länger');
      drafts.flush();
    } finally {
      console.error = realError;
    }
    const after = restart(storage);
    assert.equal(after.get(chatDraftKey('s-1')), '', 'the changed draft is not stored in its old form');
    assert.equal(after.get(chatDraftKey('s-2')), '');
    for (let i = 3; i < 10; i++) {
      assert.equal(after.get(chatDraftKey(`s-${i}`)), `Entwurf ${i}`, 'the drafts left alone survive');
    }
    assert.equal(drafts.get(chatDraftKey('s-1')), 'Entwurf 1 mit viel mehr Text', 'still in memory');
    assert.equal(told, 1, 'told once, not at every failed save');
  });
});

test('a chat that stays open for weeks counts as seen when Obsidian closes', () => {
  atTime((advance) => {
    const DAY = 24 * 60 * 60 * 1000;
    const storage = new FakeStorage();
    const drafts = new DraftStore(storage);
    drafts.trackChats(['s-a']);
    drafts.set(chatDraftKey('s-a'), 'liegt lange');
    drafts.flush();
    advance(40 * DAY);
    drafts.close();
    const writes = storage.writes;
    drafts.close();
    assert.equal(storage.writes, writes, 'at most once a day');
    const start = restart(storage);
    start.retainChats(() => false, 30 * DAY);
    assert.equal(start.get(chatDraftKey('s-a')), 'liegt lange', 'its file may just be syncing');
    start.flush();
  });
});

test('saving notes only the chats that are there as seen, so a missing chat keeps its old sighting', () => {
  atTime((advance) => {
    const storage = new FakeStorage();
    storage.stored.set(KEY, JSON.stringify({ schema: 1, drafts: { [chatDraftKey('s-missing')]: { text: 'Datei fehlt', at: 1, seen: 2 } } }));
    const drafts = restart(storage);
    drafts.set(chatDraftKey('s-a'), 'da');
    drafts.trackChats(['s-a']);
    advance(1000);
    drafts.flush();
    const stored = JSON.parse(storage.stored.get(KEY) ?? '{}') as { drafts: Record<string, { at: number; seen?: number }> };
    assert.equal(stored.drafts[chatDraftKey('s-a')].seen, Date.now());
    assert.equal(stored.drafts[chatDraftKey('s-missing')].seen, 2);
  });
});

test('a broken sighting time does not drop the draft', () => {
  const storage = new FakeStorage();
  storage.stored.set(KEY, JSON.stringify({ schema: 1, drafts: { 'chat:s-a': { text: 'bleibt', at: 1, seen: 'gestern' } } }));
  assert.equal(restart(storage).get(chatDraftKey('s-a')), 'bleibt');
});

test('every change is announced, so that other chat views showing the draft follow', () => {
  const drafts = new DraftStore(new FakeStorage());
  const changes: DraftChange[] = [];
  const stop = drafts.onChange((change) => changes.push(change));
  drafts.set(chatDraftKey('s-a'), 'abc');
  drafts.set(chatDraftKey('s-a'), 'abc');
  assert.deepEqual(changes, [{ key: chatDraftKey('s-a'), text: 'abc' }], 'an unchanged draft is not announced again');

  changes.length = 0;
  drafts.set(newChatDraftKey('X.md'), 'neu');
  drafts.move(newChatDraftKey('X.md'), chatDraftKey('s-a'));
  assert.deepEqual(changes.slice(1), [
    { key: newChatDraftKey('X.md'), text: '' },
    { key: chatDraftKey('s-a'), text: 'abc\nneu' },
  ]);

  stop();
  changes.length = 0;
  drafts.set(chatDraftKey('s-a'), '');
  assert.equal(changes.length, 0, 'not after the subscription ended');
  drafts.flush();
});
