import { Events, type EventRef } from 'obsidian';
import { folderDeleted, folderRenamed, isInFolder, normalizeFolder, reconcileFolder } from '../core/folders';
import { createSession, migrateSession, newId, reconcileAlwaysShared, redactPath, renamePath } from '../core/session';
import { locale, t } from '../i18n';
import type { SessionStore } from '../store/SessionStore';
import type { Session, SessionMode } from '../types';

/**
 * Keeps all sessions in memory, persists changes and notifies the UI.
 *
 * Events:
 * - `session-changed` (session): content of a session changed.
 * - `sessions-changed` (): sessions were created, deleted or renamed.
 */
export class SessionManager extends Events {
  private readonly sessions = new Map<string, Session>();
  private alwaysShared: (() => AlwaysShared) | null = null;

  /**
   * @param store - Persistence backend.
   */
  constructor(private readonly store: SessionStore) {
    super();
  }

  /**
   * Subscribes to content changes of any session.
   *
   * @param callback - Receives the changed session.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onSessionChanged(callback: (session: Session) => void): EventRef {
    return this.on('session-changed', (...data: unknown[]) => callback(data[0] as Session));
  }

  /**
   * Subscribes to sessions being created, deleted or renamed.
   *
   * @param callback - Called without arguments.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onSessionsChanged(callback: () => void): EventRef {
    return this.on('sessions-changed', () => callback());
  }

  /** Loads all sessions from disk and cancels consent cards left open by a previous run. */
  async load(): Promise<void> {
    const loaded = await this.store.loadAll();
    for (const session of loaded.map(migrateSession)) {
      for (const message of session.messages) {
        if (message.role === 'consent' && message.status === 'pending') {
          message.status = 'cancelled';
        }
      }
      this.sessions.set(session.id, session);
    }
  }

  /**
   * Returns all sessions.
   *
   * @returns Sessions in no particular order.
   */
  all(): Session[] {
    return [...this.sessions.values()];
  }

  /**
   * Returns a session by id.
   *
   * @param id - Session id.
   * @returns The session or `undefined`.
   */
  get(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  /**
   * Returns the sessions started from a note, newest first.
   *
   * @param path - Vault path of the note.
   * @returns Matching sessions.
   */
  forNote(path: string): Session[] {
    return this.all()
      .filter((session) => session.originPath === path)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Lists sessions of other notes that can access a note, i.e. where the
   * note was shared by the user or on the agent's request. Shares from the
   * settings, which every chat has, are left out.
   *
   * @param path - Vault path of the note.
   * @returns Sessions whose origin is a different note, newest first.
   */
  foreignAccess(path: string): Session[] {
    return this.all()
      .filter((session) => session.originPath !== path && session.scope.some((entry) => entry.path === path && entry.source !== 'always'))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /**
   * Sets where the notes shared with every chat come from. New chats get
   * them at once; {@link applyAlwaysShared} brings existing chats in line.
   *
   * @param source - Returns the paths from the settings and tells whether a note exists.
   */
  useAlwaysShared(source: () => AlwaysShared): void {
    this.alwaysShared = source;
  }

  /**
   * Shares the notes from the settings with every chat (or one) and unshares
   * notes that were removed from the settings. Chats that already have
   * messages note each change.
   *
   * @param only - Limits the update to this session.
   * @returns Number of notes added or unshared.
   */
  applyAlwaysShared(only?: Session): number {
    const source = this.alwaysShared?.();
    if (!source) {
      return 0;
    }
    let changes = 0;
    for (const session of only ? [only] : [...this.sessions.values()]) {
      const { added, revoked } = reconcileAlwaysShared(session, source.paths, source.exists);
      if (added.length + revoked.length === 0) {
        continue;
      }
      if (session.messages.length > 0) {
        for (const entry of added) {
          this.noteEvent(session, t('event.alwaysAdded', { title: titleOf(entry.path) }));
        }
        for (const path of revoked) {
          this.noteEvent(session, t('event.alwaysRemoved', { title: titleOf(path) }));
        }
      }
      changes += added.length + revoked.length;
      this.touch(session);
    }
    return changes;
  }

  /**
   * Tells whether a note belongs to a chat: it has a session of its own or
   * is shared with one.
   *
   * @param path - Vault path of the note.
   * @returns `true` if any session is linked to the note.
   */
  isLinked(path: string): boolean {
    return this.all().some((session) => session.originPath === path || session.scope.some((entry) => entry.path === path));
  }

  /**
   * Creates and stores a new session for a note.
   *
   * @param path - Vault path of the note.
   * @param mode - Initial edit mode.
   * @param profileId - Provider profile or `null` for the default.
   * @param web - Whether web research starts enabled.
   * @returns The new session.
   */
  create(path: string, mode: SessionMode, profileId: string | null, web = false): Session {
    const name = path.split('/').pop()?.replace(/\.md$/, '') ?? path;
    const date = new Date().toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' });
    const session = createSession(path, mode, `${name} · ${date}`);
    session.profileId = profileId;
    session.web = web;
    const always = this.alwaysShared?.();
    if (always) {
      reconcileAlwaysShared(session, always.paths, always.exists);
    }
    this.sessions.set(session.id, session);
    this.store.scheduleSave(session);
    this.trigger('sessions-changed');
    return session;
  }

  /**
   * Marks a session as changed: updates its timestamp, saves it and notifies listeners.
   *
   * @param session - The changed session.
   */
  touch(session: Session): void {
    session.updatedAt = Date.now();
    this.store.scheduleSave(session);
    this.trigger('session-changed', session);
  }

  /**
   * Saves a session without changing its timestamp or notifying the UI
   * (used for anchor updates while the user types).
   *
   * @param session - The session.
   */
  persistQuietly(session: Session): void {
    this.store.scheduleSave(session);
  }

  /**
   * Deletes a session and its file.
   *
   * @param id - Session id.
   */
  async delete(id: string): Promise<void> {
    this.sessions.delete(id);
    await this.store.delete(id);
    this.trigger('sessions-changed');
  }

  /**
   * Updates paths in all sessions after a rename.
   *
   * @param oldPath - Previous path.
   * @param newPath - New path.
   */
  handleRename(oldPath: string, newPath: string): void {
    let any = false;
    for (const session of this.sessions.values()) {
      if (renamePath(session, oldPath, newPath)) {
        any = true;
        this.touch(session);
      }
    }
    if (any) {
      this.trigger('sessions-changed');
    }
  }

  /**
   * Removes a deleted note from every scope and redacts its content.
   * Sessions started from the note are kept so their history is not lost.
   *
   * @param path - Path of the deleted note.
   */
  handleDelete(path: string): void {
    for (const session of this.sessions.values()) {
      const before = session.scope.length;
      session.scope = session.scope.filter((entry) => entry.path !== path);
      if (session.scope.length !== before) {
        redactPath(session.messages, path, session.handles[path] ?? '?');
        session.historyEpoch++;
        this.touch(session);
      }
    }
  }

  /**
   * Updates shared folders after a folder was renamed or moved, and the
   * paths of their notes (Obsidian also reports each note; renaming twice is harmless).
   *
   * @param oldFolder - Previous folder path.
   * @param newFolder - New folder path.
   */
  handleFolderRename(oldFolder: string, newFolder: string): void {
    const from = normalizeFolder(oldFolder);
    const to = normalizeFolder(newFolder);
    for (const session of this.sessions.values()) {
      let touched = folderRenamed(session, from, to);
      for (const path of Object.keys(session.handles)) {
        if (isInFolder(path, from)) {
          touched = renamePath(session, path, `${to}/${path.slice(from.length + 1)}`) || touched;
        }
      }
      if (touched) {
        this.touch(session);
      }
    }
  }

  /**
   * Removes the grants of a deleted folder and its notes from every scope
   * (in case Obsidian does not report each note on its own).
   *
   * @param folder - Path of the deleted folder.
   */
  handleFolderDelete(folder: string): void {
    const path = normalizeFolder(folder);
    const notes = new Set<string>();
    for (const session of this.sessions.values()) {
      session.scope.filter((entry) => isInFolder(entry.path, path)).forEach((entry) => notes.add(entry.path));
      if (folderDeleted(session, path)) {
        this.touch(session);
      }
    }
    notes.forEach((note) => this.handleDelete(note));
  }

  /**
   * Brings every shared folder in line with the vault: shares notes that were
   * added to it and revokes notes that left it. Each change is noted in the chat.
   *
   * @param listNotes - Lists the vault paths of all Markdown notes in a folder and its subfolders.
   * @returns Number of notes added or revoked.
   */
  reconcileFolders(listNotes: (folder: string) => string[]): number {
    let changes = 0;
    for (const session of this.sessions.values()) {
      let touched = false;
      for (const grant of [...(session.folders ?? [])]) {
        const { added, revoked } = reconcileFolder(session, grant.path, listNotes(grant.path));
        for (const entry of added) {
          this.noteEvent(session, t('event.folderAdded', { title: titleOf(entry.path), folder: grant.path || '/' }));
        }
        for (const path of revoked) {
          this.noteEvent(session, t('event.folderRemoved', { title: titleOf(path), folder: grant.path || '/' }));
        }
        if (added.length + revoked.length > 0) {
          changes += added.length + revoked.length;
          touched = true;
        }
      }
      if (touched) {
        this.touch(session);
      }
    }
    return changes;
  }

  private noteEvent(session: Session, text: string): void {
    session.messages.push({ id: newId('m'), createdAt: Date.now(), role: 'event', text, tone: 'info' });
  }

  /** Writes all pending changes to disk. */
  async flush(): Promise<void> {
    await this.store.flush();
  }
}

function titleOf(path: string): string {
  return path.split('/').pop()?.replace(/\.md$/, '') ?? path;
}

/** The notes the settings share with every chat. */
export interface AlwaysShared {
  /** Their vault paths. */
  paths: readonly string[];
  /** Tells whether a note exists; missing notes are not shared until they are back. */
  exists: (path: string) => boolean;
}
