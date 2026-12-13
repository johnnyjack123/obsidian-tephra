import { Events, type EventRef } from 'obsidian';
import { MAX_REFERENCES, sameReference } from '../core/references';
import type { PassageReference } from '../types';

/** Outcome of {@link ReferenceStore.add}. */
export type AddReferenceResult = 'added' | 'duplicate' | 'full';

/**
 * Holds passages the user attached to the message being written, per chat
 * (keyed by the chat's origin note). Pending passages are highlighted in the
 * editor until the message is sent or the passage is removed.
 */
export class ReferenceStore extends Events {
  private readonly pending = new Map<string, PassageReference[]>();

  /**
   * Subscribes to changes of pending passages.
   *
   * @param callback - Receives the note paths whose highlights changed.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onChanged(callback: (paths: string[]) => void): EventRef {
    return this.on('changed', (...data: unknown[]) => callback(data[0] as string[]));
  }

  /**
   * Lists the passages attached to a chat's draft.
   *
   * @param chatKey - Origin note path of the chat.
   * @returns Passages in the order they were added.
   */
  list(chatKey: string): PassageReference[] {
    return this.pending.get(chatKey) ?? [];
  }

  /**
   * Attaches a passage to a chat's draft.
   *
   * @param chatKey - Origin note path of the chat.
   * @param reference - The passage.
   * @returns Whether it was added, already attached, or the limit is reached.
   */
  add(chatKey: string, reference: PassageReference): AddReferenceResult {
    const list = this.list(chatKey);
    if (list.some((existing) => sameReference(existing, reference))) {
      return 'duplicate';
    }
    if (list.length >= MAX_REFERENCES) {
      return 'full';
    }
    this.pending.set(chatKey, [...list, reference]);
    this.changed([reference.path]);
    return 'added';
  }

  /**
   * Removes one passage from a chat's draft.
   *
   * @param chatKey - Origin note path of the chat.
   * @param id - Passage id.
   */
  remove(chatKey: string, id: string): void {
    const list = this.list(chatKey);
    const removed = list.find((reference) => reference.id === id);
    if (!removed) {
      return;
    }
    this.pending.set(
      chatKey,
      list.filter((reference) => reference.id !== id),
    );
    this.changed([removed.path]);
  }

  /**
   * Removes and returns all passages of a chat's draft, e.g. when the message is sent.
   *
   * @param chatKey - Origin note path of the chat.
   * @returns The passages that were attached.
   */
  take(chatKey: string): PassageReference[] {
    const list = this.list(chatKey);
    this.pending.delete(chatKey);
    if (list.length > 0) {
      this.changed(list.map((reference) => reference.path));
    }
    return list;
  }

  /**
   * Puts passages back, e.g. when sending was cancelled.
   *
   * @param chatKey - Origin note path of the chat.
   * @param references - Passages returned by {@link take}.
   */
  restore(chatKey: string, references: PassageReference[]): void {
    for (const reference of references) {
      this.add(chatKey, reference);
    }
  }

  /**
   * Lists every pending passage located in a note, across all chats.
   *
   * @param path - Vault path of the note.
   * @returns Passages to highlight in that note.
   */
  forNote(path: string): PassageReference[] {
    const result: PassageReference[] = [];
    for (const list of this.pending.values()) {
      result.push(...list.filter((reference) => reference.path === path));
    }
    return result;
  }

  /**
   * Follows a note rename.
   *
   * @param oldPath - Previous vault path.
   * @param newPath - New vault path.
   */
  rename(oldPath: string, newPath: string): void {
    for (const [key, list] of [...this.pending]) {
      const updated = list.map((reference) => (reference.path === oldPath ? { ...reference, path: newPath } : reference));
      this.pending.delete(key);
      this.pending.set(key === oldPath ? newPath : key, updated);
    }
    this.changed([newPath]);
  }

  private changed(paths: string[]): void {
    this.trigger('changed', [...new Set(paths)]);
  }
}
