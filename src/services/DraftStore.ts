import type { App } from 'obsidian';

/** Upper bound of remembered drafts; the ones changed longest ago are forgotten first. */
const MAX_DRAFTS = 200;
/** Longest draft kept across restarts; a longer one is only kept in memory, until Obsidian closes or the plugin reloads. */
const MAX_STORED_DRAFT_CHARS = 100_000;
/** Upper bound of all stored drafts together: local storage is small and shared with Obsidian and other plugins. */
const MAX_STORED_TOTAL_CHARS = 500_000;
const SAVE_DELAY_MS = 500;
/** Longest time continuous typing goes without a save. */
const SAVE_MAX_WAIT_MS = 5_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const STORAGE_KEY = 'tephra-drafts';
const CHAT_PREFIX = 'chat:';
const NEW_CHAT_PREFIX = 'note:';

interface StoredDraft {
  text: string;
  /** Time of the last change. */
  at: number;
  /** Drafts of chats: when the chat was last known to exist (at startup, at saves, when Obsidian closes). */
  seen?: number;
}

interface StoredDrafts {
  schema: 1;
  /** Draft key (see {@link chatDraftKey}, {@link newChatDraftKey}) → draft, oldest change first. */
  drafts: Record<string, StoredDraft>;
}

/** Where the drafts are kept: Obsidian's local storage for the vault, on this device. */
export type DraftStorage = Pick<App, 'loadLocalStorage' | 'saveLocalStorage'>;

/** A change of a draft, so that every message box showing it can follow. */
export interface DraftChange {
  /** Key of the changed draft. */
  key: string;
  /** Its text now; empty when it was forgotten. */
  text: string;
  /** Set when a note was renamed, also if it had no draft: a box showing this key shows {@link key} from now on. */
  from?: string;
}

/**
 * Key of the draft of a chat that exists.
 *
 * @param sessionId - Id of the chat's session.
 * @returns The key for {@link DraftStore}.
 */
export function chatDraftKey(sessionId: string): string {
  return `${CHAT_PREFIX}${sessionId}`;
}

/**
 * Key of the draft of a new chat on a note, before its first message
 * creates the chat.
 *
 * @param path - Vault path of the note.
 * @returns The key for {@link DraftStore}.
 */
export function newChatDraftKey(path: string): string {
  return `${NEW_CHAT_PREFIX}${path}`;
}

/**
 * Remembers the unsent text of the message box per chat, across restarts,
 * so that every chat keeps its own draft. Kept in Obsidian's local storage
 * for the vault, on this device: not in a note, not in the session file
 * (rewritten at every pause while the user types), and not in a synced file,
 * where an older copy from another device would bring back sent text or
 * drop newer drafts.
 */
export class DraftStore {
  private drafts = new Map<string, StoredDraft>();
  private readonly listeners = new Set<(change: DraftChange) => void>();
  private timer: number | null = null;
  /** Chats that existed at the last {@link trackChats}; `null` before the first. */
  private knownChats: Set<string> | null = null;
  /** Start of the changes the next save will write. */
  private pendingSince: number | null = null;
  /** Changes not written yet; a failed save keeps it set so that the next flush tries again. */
  private dirty = false;
  /** The drafts as last written, to fall back to when a save fails. */
  private saved: [string, StoredDraft][] = [];
  /** The user was told that drafts cannot be saved. */
  private failureTold = false;

  /**
   * @param storage - Obsidian's local storage for the vault.
   * @param onSaveFailed - Called once when drafts cannot be saved, e.g. because local storage is full.
   */
  constructor(
    private readonly storage: DraftStorage,
    private readonly onSaveFailed: () => void = () => undefined,
  ) {}

  /** Loads the stored drafts; missing or broken data starts empty. */
  load(): void {
    try {
      const parsed = this.storage.loadLocalStorage(STORAGE_KEY) as Partial<StoredDrafts> | null;
      if (!parsed || typeof parsed !== 'object' || parsed.schema !== 1 || typeof parsed.drafts !== 'object' || parsed.drafts === null) {
        return;
      }
      const entries = Object.entries(parsed.drafts).filter(
        (entry): entry is [string, StoredDraft] =>
          (entry[0].startsWith(CHAT_PREFIX) || entry[0].startsWith(NEW_CHAT_PREFIX)) &&
          typeof entry[1] === 'object' &&
          entry[1] !== null &&
          typeof entry[1].text === 'string' &&
          entry[1].text !== '' &&
          Number.isFinite(entry[1].at),
      );
      entries.sort((a, b) => a[1].at - b[1].at);
      // A broken sighting time is dropped, not the draft.
      this.drafts = new Map(storable(entries.map(([key, draft]) => [key, { text: draft.text, at: draft.at, seen: Number.isFinite(draft.seen) ? draft.seen : undefined }])));
      this.saved = copyOf([...this.drafts]);
    } catch (error) {
      console.warn('[tephra] Could not read the drafts of the message box', error);
    }
  }

  /**
   * Subscribes to changes of drafts.
   *
   * @param listener - Called after every change.
   * @returns A function that ends the subscription.
   */
  onChange(listener: (change: DraftChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Returns a draft.
   *
   * @param key - Key from {@link chatDraftKey} or {@link newChatDraftKey}.
   * @returns The unsent text, empty if there is none.
   */
  get(key: string): string {
    return this.drafts.get(key)?.text ?? '';
  }

  /**
   * Replaces a draft; empty text forgets it.
   *
   * @param key - Key from {@link chatDraftKey} or {@link newChatDraftKey}.
   * @param text - The text in the message box, unchanged.
   * @returns `false` if the draft is too long to be kept across a restart; it is then only kept in memory.
   */
  set(key: string, text: string): boolean {
    const kept = text.length <= MAX_STORED_DRAFT_CHARS;
    if (this.get(key) === text) {
      return kept;
    }
    // Deleted first so that the map stays ordered by the time of the last change.
    this.drafts.delete(key);
    if (text !== '') {
      this.drafts.set(key, { text, at: Date.now() });
      // Not announced: a box still showing such an old draft keeps it until the user switches away.
      while (this.drafts.size > MAX_DRAFTS) {
        const oldest = this.drafts.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.drafts.delete(oldest);
      }
    }
    this.scheduleSave();
    this.emit({ key, text });
    return kept;
  }

  /**
   * Hands a draft over to another key, e.g. from a new chat to the chat its
   * first action created. A draft already under the new key is kept in front.
   *
   * @param from - Key the draft was written under.
   * @param to - Key it belongs to now.
   */
  move(from: string, to: string): void {
    const text = this.get(from);
    if (text === '' || from === to) {
      return;
    }
    const existing = this.get(to);
    this.set(from, '');
    this.set(to, existing === '' ? text : `${existing}\n${text}`);
  }

  /**
   * Follows a renamed note with the draft of its new chat. Announced also
   * when the note had no draft, so that a box on its new chat follows it.
   *
   * @param oldPath - Path before the rename.
   * @param newPath - Path after it.
   */
  rename(oldPath: string, newPath: string): void {
    const from = newChatDraftKey(oldPath);
    const to = newChatDraftKey(newPath);
    if (from === to) {
      return;
    }
    const draft = this.drafts.get(from);
    if (draft || this.drafts.has(to)) {
      // A draft still stored under the new path belonged to a note that is gone.
      this.drafts.delete(to);
      this.drafts.delete(from);
      if (draft) {
        this.drafts.set(to, { text: draft.text, at: Date.now() });
      }
      this.scheduleSave();
    }
    // Also without a draft: a box on the note's new chat keeps following the note.
    this.emit({ key: to, text: draft?.text ?? '', from });
  }

  /**
   * Forgets the draft of the new chat of a deleted note.
   *
   * @param path - Path of the deleted note.
   */
  forgetNote(path: string): void {
    this.set(newChatDraftKey(path), '');
  }

  /**
   * Forgets the drafts of new chats on notes that no longer exist, e.g. deleted
   * with their folder or while the plugin was off.
   *
   * @param exists - Tells whether a vault path still names a note.
   */
  retainNotes(exists: (path: string) => boolean): void {
    this.forgetWhere((key) => key.startsWith(NEW_CHAT_PREFIX) && !exists(key.slice(NEW_CHAT_PREFIX.length)));
  }

  /**
   * Forgets the drafts of deleted chats.
   *
   * @param sessionIds - Ids of the chats.
   */
  forgetChats(sessionIds: Iterable<string>): void {
    const keys = new Set([...sessionIds].map(chatDraftKey));
    this.forgetWhere((key) => keys.has(key));
  }

  /**
   * Forgets the drafts of chats that have been missing at startup for long
   * enough. One missing for a shorter time is kept: its file may still be
   * syncing. Called at startup; it notes which chats were found.
   *
   * @param exists - Tells whether a session id still names a chat.
   * @param minMissingMs - How long a chat may be missing before its draft is forgotten.
   */
  retainChats(exists: (sessionId: string) => boolean, minMissingMs: number): void {
    const now = Date.now();
    let found = false;
    for (const [key, draft] of this.drafts) {
      if (key.startsWith(CHAT_PREFIX) && exists(key.slice(CHAT_PREFIX.length))) {
        draft.seen = now;
        found = true;
      }
    }
    if (found) {
      this.scheduleSave();
    }
    const before = now - minMissingMs;
    this.forgetWhere((key, draft) => key.startsWith(CHAT_PREFIX) && (draft.seen ?? draft.at) < before && !exists(key.slice(CHAT_PREFIX.length)));
  }

  /**
   * Forgets the drafts of chats that existed at the previous call and are gone
   * now, i.e. were deleted. The first call only notes which chats exist, so a
   * chat whose file could not be loaded keeps its draft.
   *
   * @param sessionIds - Ids of all chats now.
   */
  trackChats(sessionIds: Iterable<string>): void {
    const now = new Set(sessionIds);
    const known = this.knownChats;
    this.knownChats = now;
    if (known) {
      this.forgetChats([...known].filter((id) => !now.has(id)));
    }
  }

  /** Forgets every draft, e.g. when the user deletes all chats. */
  clear(): void {
    this.forgetWhere(() => true);
  }

  /**
   * Writes pending changes and notes that the chats with drafts still exist
   * (see {@link retainChats}), at most once a day. For quitting, unloading
   * and going into the background.
   */
  close(): void {
    const dayAgo = Date.now() - DAY_MS;
    if ([...this.drafts].some(([key, draft]) => this.isKnownChat(key) && (draft.seen ?? draft.at) < dayAgo)) {
      this.dirty = true;
    }
    this.flush();
  }

  /** Writes pending changes now, e.g. when the message box loses the focus. */
  flush(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.dirty) {
      this.save();
    }
  }

  private forgetWhere(forget: (key: string, draft: StoredDraft) => boolean): void {
    const keys = [...this.drafts].filter(([key, draft]) => forget(key, draft)).map(([key]) => key);
    if (keys.length === 0) {
      return;
    }
    for (const key of keys) {
      this.drafts.delete(key);
    }
    this.scheduleSave();
    for (const key of keys) {
      this.emit({ key, text: '' });
    }
  }

  private emit(change: DraftChange): void {
    for (const listener of [...this.listeners]) {
      listener(change);
    }
  }

  private scheduleSave(): void {
    this.dirty = true;
    const now = Date.now();
    if (this.pendingSince === null) {
      this.pendingSince = now;
    }
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    // Continuous typing is still saved now and then.
    if (now - this.pendingSince >= SAVE_MAX_WAIT_MS) {
      this.save();
      return;
    }
    this.timer = window.setTimeout(() => {
      this.timer = null;
      this.save();
    }, SAVE_DELAY_MS);
  }

  private isKnownChat(key: string): boolean {
    return key.startsWith(CHAT_PREFIX) && this.knownChats !== null && this.knownChats.has(key.slice(CHAT_PREFIX.length));
  }

  private save(): void {
    this.pendingSince = null;
    const now = Date.now();
    // A chat that is there now has been seen now.
    for (const [key, draft] of this.drafts) {
      if (this.isKnownChat(key)) {
        draft.seen = now;
      }
    }
    if (this.write(storable([...this.drafts]))) {
      this.dirty = false;
      return;
    }
    // Local storage refuses only writes that grow. The drafts as last written, without those changed
    // since, take no more room: sent text cannot come back, and the drafts left alone stay.
    const unchanged = this.saved.filter(([key, draft]) => this.drafts.get(key)?.text === draft.text);
    if (!this.write(unchanged)) {
      // Removing needs no room at all.
      this.write(null);
    }
    if (!this.failureTold) {
      this.failureTold = true;
      this.onSaveFailed();
    }
  }

  /** Writes the given drafts, or removes the stored ones for `null`; `false` if local storage refused. */
  private write(entries: [string, StoredDraft][] | null): boolean {
    try {
      this.storage.saveLocalStorage(STORAGE_KEY, entries === null ? null : ({ schema: 1, drafts: Object.fromEntries(entries) } satisfies StoredDrafts));
      this.saved = entries === null ? [] : copyOf(entries);
      return true;
    } catch (error) {
      console.error('[tephra] Could not save the drafts of the message box', error);
      return false;
    }
  }
}

/** Copies of drafts, so that later changes do not reach them. */
function copyOf(entries: [string, StoredDraft][]): [string, StoredDraft][] {
  return entries.map(([key, draft]) => [key, { ...draft }]);
}

/**
 * The drafts that are kept across a restart: the newest ones that fit the
 * limits, oldest change first.
 */
function storable(entries: [string, StoredDraft][]): [string, StoredDraft][] {
  const kept: [string, StoredDraft][] = [];
  let total = 0;
  for (let index = entries.length - 1; index >= 0 && kept.length < MAX_DRAFTS; index--) {
    const entry = entries[index];
    const length = entry[1].text.length;
    if (length > MAX_STORED_DRAFT_CHARS || total + length > MAX_STORED_TOTAL_CHARS) {
      continue;
    }
    total += length;
    kept.push(entry);
  }
  return kept.reverse();
}
