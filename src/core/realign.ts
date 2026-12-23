/**
 * Follows passages through edits that only reformat text, such as Obsidian
 * padding the columns of a table when the cursor enters it. Such an edit
 * replaces the whole table at once, so ordinary position mapping would
 * shrink every passage inside it to nothing.
 */

/** A delimiter cell: dashes with optional alignment colons. */
const DELIMITER_CELL = /^:?-+:?$/;

/** Splits a row at its pipes; an escaped pipe (`\|`) is cell text. */
function splitAtPipes(row: string): string[] {
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < row.length; i++) {
    if (row[i] === '|' && row[i - 1] !== '\\') {
      parts.push(row.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(row.slice(start));
  return parts;
}

/**
 * Splits a table row into its leading indentation and its cells: the text
 * between unescaped pipes, trimmed. A delimiter row's cells are reduced to
 * their alignment, so `| --- |` and `| ------- |` give the same cells.
 *
 * @returns `null` if the line is no table row.
 */
function rowCells(line: string): { indent: string; cells: string[]; delimiter: boolean } | null {
  const indent = /^[ \t]*/.exec(line)?.[0] ?? '';
  const rest = line.slice(indent.length);
  if (!rest.startsWith('|')) {
    return null;
  }
  // The text before the first pipe is empty; a trailing pipe leaves an empty last cell.
  const cells = splitAtPipes(rest).map((cell) => cell.trim());
  const inner = cells.slice(1);
  const delimiter = inner.some((cell) => cell.length > 0) && inner.every((cell, i) => DELIMITER_CELL.test(cell) || (cell === '' && i === inner.length - 1));
  return { indent, cells: delimiter ? cells.map((cell) => cell.replace(/-+/, '-')) : cells, delimiter };
}

/**
 * Marks which characters carry content. Whitespace never does, and in a run
 * of dashes on a table's delimiter row only the first one does: Obsidian
 * lengthens those dashes (`| --- |` becomes `| ------- |`) when it pads the
 * table.
 */
function significance(text: string): boolean[] {
  const mask: boolean[] = [];
  for (const line of text.split('\n')) {
    const delimiter = rowCells(line)?.delimiter ?? false;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      mask.push(!/\s/.test(char) && !(delimiter && char === '-' && line[i - 1] === '-'));
    }
    // The line break.
    mask.push(false);
  }
  mask.length = text.length;
  return mask;
}

/**
 * Returns the positions of the characters that carry content.
 *
 * @param text - Any text.
 * @returns Offsets of its significant characters, in order.
 */
export function significantOffsets(text: string): number[] {
  const offsets: number[] = [];
  significance(text).forEach((significant, i) => {
    if (significant) {
      offsets.push(i);
    }
  });
  return offsets;
}

/**
 * Tells whether `after` is `before` with only its layout changed: whitespace,
 * and the length of the dash runs on table delimiter rows.
 *
 * @param before - Text that was replaced.
 * @param after - Text that replaced it.
 * @returns `true` if both have the same content.
 */
export function onlyReformats(before: string, after: string): boolean {
  const oldOffsets = significantOffsets(before);
  const newOffsets = significantOffsets(after);
  return oldOffsets.length === newOffsets.length && oldOffsets.every((offset, i) => before[offset] === after[newOffsets[i]]);
}

/**
 * Finds where a passage of `before` ended up in `after`, when `after` is the
 * same text with only whitespace and delimiter dashes changed.
 *
 * @param before - Text that was replaced.
 * @param after - Text that replaced it.
 * @param from - Start of the passage in `before`.
 * @param to - End of the passage in `before` (equal to `from` for an insertion point).
 * @returns The passage's range in `after`, or `null` if the content changed.
 */
export function realignPassage(before: string, after: string, from: number, to: number): { from: number; to: number } | null {
  if (!onlyReformats(before, after)) {
    return null;
  }
  const mask = significance(before);
  const oldOffsets = significantOffsets(before);
  const newOffsets = significantOffsets(after);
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
  const start = mask[from] ? newOffsets[startCount] : startCount > 0 ? newOffsets[startCount - 1] + 1 : 0;
  let end: number;
  if (to > from && mask[to - 1]) {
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
 * padding Obsidian adds to align the columns: the spaces around each cell's
 * text and the length of the delimiter row's dashes. Text inside a cell,
 * indentation and line count must match exactly, so a user's own edit is
 * never mistaken for padding.
 *
 * @param a - First text.
 * @param b - Second text.
 * @returns `true` if both consist of table rows with the same cells.
 */
export function sameTableText(a: string, b: string): boolean {
  const linesA = a.split('\n');
  const linesB = b.split('\n');
  if (a === b || linesA.length !== linesB.length) {
    return false;
  }
  return linesA.every((lineA, i) => {
    const lineB = linesB[i];
    if (i === linesA.length - 1 && lineA === '' && lineB === '') {
      // Both end with a line break.
      return true;
    }
    const rowA = rowCells(lineA);
    const rowB = rowCells(lineB);
    return rowA !== null && rowB !== null && rowA.indent === rowB.indent && rowA.cells.length === rowB.cells.length && rowA.cells.every((cell, j) => cell === rowB.cells[j]);
  });
}
