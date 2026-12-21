import type { CardLayout } from './state';

/** A card or marker to place in the margin. */
export interface StackEntry {
  /** Item id. */
  id: string;
  /** Vertical position of its passage, in pixels from the top of the editor content. */
  anchor: number;
  /** Height of the card or marker, in pixels. */
  height: number;
}

/**
 * Places cards beside their passages without overlapping, like comments in a
 * word processor: each card starts at the height of its passage or right
 * below the card before it. The active card sits exactly at its passage; the
 * cards above it move up to make room.
 *
 * @param entries - Cards in any order.
 * @param gap - Space between two cards, in pixels.
 * @param activeId - Card to align with its passage, if any.
 * @returns Top position of every card, by id.
 */
export function stackEntries(entries: readonly StackEntry[], gap: number, activeId: string | null): Map<string, number> {
  const sorted = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.anchor - b.entry.anchor || a.index - b.index)
    .map(({ entry }) => entry);
  const tops = sorted.map((entry) => entry.anchor);
  const active = activeId === null ? -1 : sorted.findIndex((entry) => entry.id === activeId);

  if (active >= 0) {
    for (let i = active - 1; i >= 0; i--) {
      tops[i] = Math.min(tops[i], tops[i + 1] - gap - sorted[i].height);
    }
    for (let i = 0; i < sorted.length; i++) {
      tops[i] = Math.max(tops[i], 0);
    }
  }
  // Downward pass: no card overlaps the one above it.
  for (let i = 1; i < sorted.length; i++) {
    tops[i] = Math.max(tops[i], tops[i - 1] + sorted[i - 1].height + gap);
  }

  const result = new Map<string, number>();
  sorted.forEach((entry, i) => result.set(entry.id, tops[i]));
  return result;
}

/** What {@link chooseLayout} decides from. */
export interface LayoutInput {
  /** Inner width of the editor's scroll area, padding included, in pixels. */
  width: number;
  /** Left and right padding of the editor without the margin column, in pixels. */
  inset: number;
  /** Width of the margin column, in pixels. */
  marginWidth: number;
  /** Space between the text and the margin column, in pixels. */
  gap: number;
  /** Narrowest text column worth keeping beside the margin, in pixels. */
  minTextWidth: number;
  /** Whether the note has anything to show in the margin. */
  hasCards: boolean;
  /** Phones never get a margin column. */
  phone: boolean;
  /** Embedded editors (canvas cards, hover previews) cannot make room for the column. */
  embedded: boolean;
}

/**
 * Decides whether the cards fit in a column beside the text. Without room
 * the text keeps its full width and the cards open below their line.
 *
 * @param input - Measurements of the editor.
 * @returns The layout to use.
 */
export function chooseLayout(input: LayoutInput): CardLayout {
  if (!input.hasCards || input.phone || input.embedded) {
    return 'inline';
  }
  const text = input.width - 2 * input.inset - input.marginWidth - input.gap;
  return text >= input.minTextWidth ? 'margin' : 'inline';
}
