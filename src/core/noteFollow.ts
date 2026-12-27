/** What the chat knows about the note in the editor beside it. */
export interface EditorNoteState {
  /** Note the editor showed when the chat last looked, or `null` without one. */
  shown: string | null;
  /** Note opened from the chat itself: the chat stays on its own note while this one is shown. */
  held: string | null;
}

/** Outcome of {@link noteShown}. */
export interface EditorNoteChange {
  /** The state to keep. */
  state: EditorNoteState;
  /** Note whose chat to show now, or `null` to stay. */
  follow: string | null;
}

/**
 * Decides whether the chat moves to the note now shown in the editor.
 * The chat follows every change of that note, also one Obsidian does not
 * announce (a note opened in a tab that is not the active one), so it never
 * stays on a note the user no longer sees without saying so. A note opened
 * from the chat (a link, a passage, a shared note) keeps the chat on its own
 * note until the editor moves on; a pinned chat never follows.
 *
 * @param state - What the chat knew so far.
 * @param shown - Note the editor shows now, or `null` without one.
 * @param pinned - Whether the chat is pinned to its note.
 * @returns The new state and the note to follow, if any.
 */
export function noteShown(state: EditorNoteState, shown: string | null, pinned: boolean): EditorNoteChange {
  if (shown === state.shown) {
    return { state, follow: null };
  }
  if (shown !== null && shown === state.held) {
    return { state: { shown, held: state.held }, follow: null };
  }
  return { state: { shown, held: null }, follow: shown !== null && !pinned ? shown : null };
}
