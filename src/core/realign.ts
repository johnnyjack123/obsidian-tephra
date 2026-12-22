/**
 * Follows passages through edits that only reformat text, such as Obsidian
 * padding the columns of a table when the cursor enters it. Such an edit
 * replaces the whole table at once, so ordinary position mapping would
 * shrink every passage inside it to nothing.
 */

/**
 * Tells whether a character carries content. Whitespace never does, and in a
 * run of dashes only the first one does: Obsidian lengthens the dashes of a
 * table's delimiter row (`| --- |` becomes `| ------- |`) when it pads it.
 */
function isSignificant(text: string, index: number): boolean {
  const char = text[index];
  if (char === undefined || /\s/.test(char)) {
    return false;
  }
  return !(char === '-' && text[index - 1] === '-');
}

/**
 * Returns the positions of the characters that carry content.
 *
 * @param text - Any text.
 * @returns Offsets of its significant characters, in order.
 */
export function significantOffsets(text: string): number[] {
  const offsets: number[] = [];
  for (let i = 0; i < text.length; i++) {
    if (isSignificant(text, i)) {
      offsets.push(i);
    }
  }
  return offsets;
}

function significantText(text: string): string {
  return significantOffsets(text)
    .map((offset) => text[offset])
    .join('');
}

/**
 * Finds where a passage of `before` ended up in `after`, when `after` is the
 * same text with only whitespace and dash runs changed.
 *
 * @param before - Text that was replaced.
 * @param after - Text that replaced it.
 * @param from - Start of the passage in `before`.
 * @param to - End of the passage in `before`.
 * @returns The passage's range in `after`, or `null` if the content changed.
 */
export function realignPassage(before: string, after: string, from: number, to: number): { from: number; to: number } | null {
  const oldOffsets = significantOffsets(before);
  const newOffsets = significantOffsets(after);
  if (oldOffsets.length !== newOffsets.length || oldOffsets.some((offset, i) => before[offset] !== after[newOffsets[i]])) {
    return null;
  }
  // Number of significant characters before each end of the passage.
  const countBefore = (pos: number): number => {
    let count = 0;
    while (count < oldOffsets.length && oldOffsets[count] < pos) {
      count++;
    }
    return count;
  };
  const startCount = countBefore(from);
  const endCount = countBefore(to);
  // A passage starting on content starts on the same content; one starting on blanks right after the content before it.
  const start = isSignificant(before, from) ? newOffsets[startCount] : startCount > 0 ? newOffsets[startCount - 1] + 1 : 0;
  let end: number;
  if (to > from && isSignificant(before, to - 1)) {
    end = newOffsets[endCount - 1] + 1;
  } else if (to > from && before[to - 1] === '-') {
    // Ends inside a dash run: keep the whole, possibly longer, run.
    end = newOffsets[endCount - 1] + 1;
    while (after[end] === '-') {
      end++;
    }
  } else {
    end = endCount < newOffsets.length ? newOffsets[endCount] : after.length;
    if (to === from) {
      end = start;
    }
  }
  if (start === undefined || end === undefined || end < start) {
    return null;
  }
  return { from: start, to: end };
}

/**
 * Tells whether two texts are the same table rows, differing only in the
 * padding Obsidian adds to align the columns.
 *
 * @param a - First text.
 * @param b - Second text.
 * @returns `true` if both consist of table rows with the same cells.
 */
export function sameTableText(a: string, b: string): boolean {
  const rows = (text: string): string[] => text.split('\n');
  const isRow = (line: string): boolean => line.trimStart().startsWith('|');
  const linesA = rows(a);
  const linesB = rows(b);
  if (a === b || linesA.length !== linesB.length || !linesA.every(isRow) || !linesB.every(isRow)) {
    return false;
  }
  return significantText(a) === significantText(b);
}
