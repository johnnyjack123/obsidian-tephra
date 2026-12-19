/**
 * The notes that are connected to the agent: notes with a chat of their own
 * and notes the user (or the agent, with consent) shared in a chat.
 */
import type { Session } from '../types';

/** One note connected to the agent, as listed in the settings. */
export interface ConnectedNote {
  /** Vault path of the note. */
  path: string;
  /** Number of chats started from this note. */
  chats: number;
  /** Number of chats of other notes the note is shared with. */
  sharedIn: number;
  /** Last activity of any of these chats, in epoch milliseconds. */
  lastUsed: number;
}

/**
 * Collects every note that has a chat or is shared in one.
 *
 * @param sessions - All chats.
 * @returns One entry per note, most recently used first; ties by path.
 */
export function connectedNotes(sessions: readonly Session[]): ConnectedNote[] {
  const notes = new Map<string, ConnectedNote>();
  const entry = (path: string): ConnectedNote => {
    let note = notes.get(path);
    if (!note) {
      note = { path, chats: 0, sharedIn: 0, lastUsed: 0 };
      notes.set(path, note);
    }
    return note;
  };
  for (const session of sessions) {
    const origin = entry(session.originPath);
    origin.chats += 1;
    origin.lastUsed = Math.max(origin.lastUsed, session.updatedAt);
    // A note listed twice in one chat (e.g. on its own and through a folder) counts once.
    const shared = new Set(session.scope.map((scopeEntry) => scopeEntry.path).filter((path) => path !== session.originPath));
    for (const path of shared) {
      const note = entry(path);
      note.sharedIn += 1;
      note.lastUsed = Math.max(note.lastUsed, session.updatedAt);
    }
  }
  return [...notes.values()].sort((a, b) => b.lastUsed - a.lastUsed || a.path.localeCompare(b.path));
}

/**
 * Filters connected notes by a search text, ignoring case.
 *
 * @param notes - The connected notes.
 * @param query - Text the path must contain; blank keeps all notes.
 * @returns The matching notes in their original order.
 */
export function filterConnectedNotes(notes: readonly ConnectedNote[], query: string): ConnectedNote[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) {
    return [...notes];
  }
  return notes.filter((note) => note.path.toLocaleLowerCase().includes(needle));
}
