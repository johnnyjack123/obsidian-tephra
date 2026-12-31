// A deleted chat stays deleted, also when a save for it was still scheduled or under way.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { DataAdapter } from 'obsidian';
import { createSession } from '../src/core/session';
import { PluginFolder } from '../src/security/FileGuard';
import { SessionStore } from '../src/store/SessionStore';
import { MemoryAdapter, PLUGIN_DIR } from './support/harness';

/** Holds every write until it is released, like slow phone storage. */
class SlowAdapter extends MemoryAdapter {
  private readonly held: (() => void)[] = [];
  /** Writes begun so far. */
  started = 0;

  async write(path: string, data: string): Promise<void> {
    this.started++;
    await new Promise<void>((resolve) => {
      this.held.push(resolve);
    });
    await super.write(path, data);
  }

  /** Waits until `count` writes have begun. */
  async begun(count: number): Promise<void> {
    while (this.started < count) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** Lets the oldest held write finish. */
  finishWrite(): void {
    this.held.shift()?.();
  }
}

function storeOn(adapter: MemoryAdapter): SessionStore {
  return new SessionStore(PluginFolder.open(adapter as unknown as DataAdapter, PLUGIN_DIR));
}

const sessionFiles = (adapter: MemoryAdapter): string[] => [...adapter.files.keys()].filter((path) => path.includes('/sessions/'));

test('a save scheduled after the delete, e.g. when the stopped run ends, does not bring the chat back', async () => {
  const adapter = new MemoryAdapter();
  const store = storeOn(adapter);
  await store.loadAll();
  const session = createSession('Notiz.md', 'propose', 'Chat');
  store.scheduleSave(session);
  await store.saveNow(session.id);
  assert.equal(sessionFiles(adapter).length, 1);

  store.scheduleSave(session);
  await store.delete(session.id);
  store.scheduleSave(session);
  await store.flush();
  assert.deepEqual(sessionFiles(adapter), []);
  assert.deepEqual(await storeOn(adapter).loadAll(), [], 'also not after a restart');
});

test('deleting waits for a write under way, so that it does not land after the removal', async () => {
  const adapter = new SlowAdapter();
  const store = storeOn(adapter);
  await store.loadAll();
  const session = createSession('Notiz.md', 'propose', 'Chat');
  store.scheduleSave(session);
  const saving = store.saveNow(session.id);
  await adapter.begun(1);
  const deleting = store.delete(session.id);
  adapter.finishWrite();
  await Promise.all([saving, deleting]);
  assert.deepEqual(sessionFiles(adapter), []);
});

test('writes of one chat happen one after another, so that the newest state lands last', async () => {
  const adapter = new SlowAdapter();
  const store = storeOn(adapter);
  await store.loadAll();
  const session = createSession('Notiz.md', 'propose', 'Alt');
  store.scheduleSave(session);
  const first = store.saveNow(session.id);
  await adapter.begun(1);
  session.title = 'Neu';
  store.scheduleSave(session);
  const second = store.saveNow(session.id);
  // Not begun yet: it waits for the first.
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(adapter.started, 1);
  adapter.finishWrite();
  await adapter.begun(2);
  adapter.finishWrite();
  await Promise.all([first, second]);
  const [file] = sessionFiles(adapter);
  assert.equal((JSON.parse(adapter.files.get(file) ?? '{}') as { title?: string }).title, 'Neu');
});
