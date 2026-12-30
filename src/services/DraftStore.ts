import type { PluginFolder } from '../security/FileGuard';

/** Upper bound of remembered drafts; the ones changed longest ago are forgotten first. */
const MAX_DRAFTS = 200;
const SAVE_DELAY_MS = 500;
const CHAT_PREFIX = 'chat:';
const NEW_CHAT_PREFIX = 'note:';

interface StoredDraft {
  text: string;
  /** Time of the last change. */
  at: number;
}

interface StoredDrafts {
  schema: 1;
  /** Draft key (see {@link chatDraftKey}, {@link newChatDraftKey}) → draft, oldest change first. */
  drafts: Record<string, StoredDraft>;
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
 * so that every chat keeps its own draft. Stored in the plugin folder, not
 * in a note or in the session file, which would be rewritten at every pause
 * while the user types.
 */
export class DraftStore {
  private readonly file = 'drafts.json';
  private drafts = new Map<string, StoredDraft>();
  private timer: number | null = null;

  /**
   * @param folder - The plugin's own folder, as the guard confines it.
   */
  constructor(private readonly folder: PluginFolder) {}

  /** Loads the stored drafts; a missing or broken file starts empty. */
  async load(): Promise<void> {
    try {
      if (!(await this.folder.exists(this.file))) {
        return;
      }
      const parsed = JSON.parse(await this.folder.read(this.file)) as Partial<StoredDrafts> | null;
      if (!parsed || parsed.schema !== 1 || typeof parsed.drafts !== 'object' || parsed.drafts === null) {
        return;
      }
      const entries = Object.entries(parsed.drafts).filter(
        (entry): entry is [string, StoredDraft] =>
          (entry[0].startsWith(CHAT_PREFIX) || entry[0].startsWith(NEW_CHAT_PREFIX)) &&
          typeof entry[1] === 'object' &&
          entry[1] !== null &&
          typeof entry[1].text === 'string' &&
          entry[1].text !== '' &&
          typeof entry[1].at === 'number',
      );
      entries.sort((a, b) => a[1].at - b[1].at);
      this.drafts = new Map(entries.map(([key, draft]) => [key, { text: draft.text, at: draft.at }]));
    } catch (error) {
      console.warn('[tephra] Could not read the drafts of the message box', error);
    }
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
   */
  set(key: string, text: string): void {
    if (this.get(key) === text) {
      return;
    }
    // Deleted first so that the map stays ordered by the time of the last change.
    this.drafts.delete(key);
    if (text !== '') {
      this.drafts.set(key, { text, at: Date.now() });
      while (this.drafts.size > MAX_DRAFTS) {
        const oldest = this.drafts.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        this.drafts.delete(oldest);
      }
    }
    this.scheduleSave();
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
    this.drafts.delete(from);
    const existing = this.get(to);
    this.set(to, existing === '' ? text : `${existing}\n${text}`);
  }

  /**
   * Follows a renamed note with the draft of its new chat.
   *
   * @param oldPath - Path before the rename.
   * @param newPath - Path after it.
   */
  rename(oldPath: string, newPath: string): void {
    this.move(newChatDraftKey(oldPath), newChatDraftKey(newPath));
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
   * Forgets the drafts of chats that no longer exist.
   *
   * @param exists - Tells whether a session id still names a chat.
   */
  retainChats(exists: (sessionId: string) => boolean): void {
    let changed = false;
    for (const key of [...this.drafts.keys()]) {
      if (key.startsWith(CHAT_PREFIX) && !exists(key.slice(CHAT_PREFIX.length))) {
        this.drafts.delete(key);
        changed = true;
      }
    }
    if (changed) {
      this.scheduleSave();
    }
  }

  /** Writes pending changes now, e.g. when the message box loses the focus or the plugin unloads. */
  async flush(): Promise<void> {
    if (this.timer === null) {
      return;
    }
    window.clearTimeout(this.timer);
    this.timer = null;
    await this.save();
  }

  private scheduleSave(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
    }
    this.timer = window.setTimeout(() => {
      this.timer = null;
      void this.save();
    }, SAVE_DELAY_MS);
  }

  private async save(): Promise<void> {
    const data: StoredDrafts = { schema: 1, drafts: Object.fromEntries(this.drafts) };
    try {
      await this.folder.write(this.file, JSON.stringify(data));
    } catch (error) {
      console.error('[tephra] Could not save the drafts of the message box', error);
    }
  }
}
