import { Events, type EventRef } from 'obsidian';
import { createAnchor } from '../core/anchor';
import type { TextAnchor } from '../types';

/** What the agent is doing at its cursor position. */
export type CursorActivity = 'reading' | 'pointing' | 'commenting' | 'editing';

/** The agent's cursor in one note. */
export interface CursorState {
  /** Vault path of the note. */
  path: string;
  /** Position (and highlighted range) of the cursor. */
  anchor: TextAnchor;
  /** Label next to the cursor, e.g. "liest …". */
  label: string;
  /** Current activity. */
  activity: CursorActivity;
  /** Changes on every move. */
  revision: number;
  /** After this time the cursor is drawn dimmed. */
  idleAt: number;
  /** After this time the cursor is hidden. */
  hideAt: number;
}

const IDLE_AFTER_MS = 4000;
const HIDE_AFTER_MS = 45000;

/**
 * Tracks where the agent's cursor is in each note. The cursor is purely
 * visual: it never touches the user's own cursor or selection.
 *
 * Events: `changed` (path).
 */
export class CursorService extends Events {
  private readonly cursors = new Map<string, CursorState>();
  private readonly active = new Set<string>();

  /**
   * Subscribes to cursor changes.
   *
   * @param callback - Receives the note path.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onChanged(callback: (path: string) => void): EventRef {
    return this.on('changed', (...data: unknown[]) => callback(data[0] as string));
  }

  /**
   * Moves the agent's cursor to a range of a note.
   *
   * @param path - Vault path.
   * @param doc - Current note text (to build a robust anchor).
   * @param from - Start of the highlighted range.
   * @param to - End of the highlighted range (equal to `from` for a plain caret).
   * @param label - Short label shown at the cursor.
   * @param activity - What the agent is doing there.
   */
  moveTo(path: string, doc: string, from: number, to: number, label: string, activity: CursorActivity): void {
    const now = Date.now();
    const keepAlive = this.active.has(path);
    this.cursors.set(path, {
      path,
      anchor: createAnchor(doc, from, to),
      label,
      activity,
      revision: now,
      idleAt: keepAlive ? Number.POSITIVE_INFINITY : now + IDLE_AFTER_MS,
      hideAt: keepAlive ? Number.POSITIVE_INFINITY : now + HIDE_AFTER_MS,
    });
    this.trigger('changed', path);
  }

  /**
   * Returns the visible cursor of a note.
   *
   * @param path - Vault path.
   * @param now - Current time.
   * @returns The cursor, or `undefined` if there is none or it timed out.
   */
  get(path: string, now = Date.now()): CursorState | undefined {
    const cursor = this.cursors.get(path);
    if (!cursor || now >= cursor.hideAt) {
      return undefined;
    }
    return cursor;
  }

  /**
   * Keeps the cursors of the given notes fully visible while the agent works,
   * or lets them fade out once it is done.
   *
   * @param paths - Notes the running session can access.
   * @param running - Whether the agent is currently working.
   */
  setRunning(paths: string[], running: boolean): void {
    const now = Date.now();
    for (const path of paths) {
      if (running) {
        this.active.add(path);
      } else {
        this.active.delete(path);
      }
      const cursor = this.cursors.get(path);
      if (cursor) {
        cursor.idleAt = running ? Number.POSITIVE_INFINITY : now + IDLE_AFTER_MS;
        cursor.hideAt = running ? Number.POSITIVE_INFINITY : now + HIDE_AFTER_MS;
        this.trigger('changed', path);
      }
    }
  }

  /**
   * Updates the stored anchor after the editor mapped the cursor through edits.
   *
   * @param path - Vault path.
   * @param doc - Current text.
   * @param from - Mapped start.
   * @param to - Mapped end.
   * @param revision - Revision the mapped position belongs to.
   */
  updatePosition(path: string, doc: string, from: number, to: number, revision: number): void {
    const cursor = this.cursors.get(path);
    if (cursor && cursor.revision === revision) {
      cursor.anchor = createAnchor(doc, from, to);
    }
  }

  /**
   * Moves a cursor to a new path after a rename.
   *
   * @param oldPath - Previous path.
   * @param newPath - New path.
   */
  rename(oldPath: string, newPath: string): void {
    const cursor = this.cursors.get(oldPath);
    if (cursor) {
      this.cursors.delete(oldPath);
      cursor.path = newPath;
      this.cursors.set(newPath, cursor);
    }
  }

  /**
   * Lists notes that currently have a cursor (visible or not).
   *
   * @returns Vault paths.
   */
  paths(): string[] {
    return [...this.cursors.keys()];
  }
}
