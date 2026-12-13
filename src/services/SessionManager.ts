import { Events, type EventRef } from 'obsidian';
import { createSession, migrateSession, redactPath, renamePath } from '../core/session';
import { locale } from '../i18n';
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
   * note was shared by the user or on the agent's request.
   *
   * @param path - Vault path of the note.
   * @returns Sessions whose origin is a different note, newest first.
   */
  foreignAccess(path: string): Session[] {
    return this.all()
      .filter((session) => session.originPath !== path && session.scope.some((entry) => entry.path === path))
      .sort((a, b) => b.updatedAt - a.updatedAt);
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

  /** Writes all pending changes to disk. */
  async flush(): Promise<void> {
    await this.store.flush();
  }
}
