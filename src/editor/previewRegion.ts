import type { Line, Text } from '@codemirror/state';
import { displayMathOpenAfter, splitMath } from '../core/markdownSafety';
import { lineChanges } from '../core/wordDiff';

/** A suggestion's replacement, with offsets into the note. */
export interface Replacement {
  /** Start of the replaced text. */
  from: number;
  /** End of the replaced text. */
  to: number;
  /** The proposed text. */
  text: string;
}

/** What the preview of a suggestion replaces and shows. */
export type PreviewRegion =
  /** Inside one line of plain text: the proposed text replaces the old text in place. */
  | { kind: 'inline'; from: number; to: number }
  /**
   * Whole lines (`from` at a line start, `to` at a line end), shown as the
   * rendered Markdown they would become once `replacement` is applied.
   * `from === to` hides no text: the suggestion fills an empty line or only
   * adds lines, and the preview is shown below the line ending there, or
   * above the line starting there when `above` is set.
   */
  | { kind: 'block'; from: number; to: number; replacement: Replacement; above: boolean };

/** A cell of a rendered table. */
export interface TableCell {
  /** Row as drawn: 0 is the header, the delimiter line is skipped. */
  row: number;
  /** Column, 0 for the first cell. */
  column: number;
}

interface LineSpan {
  start: number;
  end: number;
}

/** A passage Obsidian draws in place of its text in live preview, which hides the marks inside it. */
export interface DrawnPassage {
  /** Start in the note. */
  from: number;
  /** End in the note. */
  to: number;
  /** Whole lines drawn as a block (a table, callout or display formula), as opposed to a formula or embed inside a line. */
  block: boolean;
}

/** Embeds and images, which Obsidian draws in a line, and code spans, which keep them as text. */
const EMBED = /(`+)[^`\n]*?\1|!\[\[[^\]\n]+\]\]|!\[[^\]\n]*\]\([^)\n]+\)/g;

/** The formulas and embeds in a line that Obsidian draws in place of their text. */
function drawnSpansIn(line: Line): Array<{ from: number; to: number }> {
  const spans: Array<{ from: number; to: number }> = [];
  let pos = line.from;
  for (const segment of splitMath(line.text)) {
    if (segment.tex !== undefined) {
      spans.push({ from: pos, to: pos + segment.raw.length });
    } else if (segment.raw.includes('![')) {
      for (const match of segment.raw.matchAll(EMBED)) {
        const at = match.index ?? 0;
        // An escaped `!` or `[` keeps the embed as text.
        if (!match[0].startsWith('`') && segment.raw[at - 1] !== '\\') {
          spans.push({ from: pos + at, to: pos + at + match[0].length });
        }
      }
    }
    pos += segment.raw.length;
  }
  return spans;
}

/**
 * Counts the cell separators before an offset in a table row. A leading
 * pipe opens the first cell, and an escaped pipe (`\|`) is cell text.
 */
function cellColumn(text: string, offset: number): number {
  const first = text.length - text.trimStart().length;
  let column = 0;
  for (let i = 0; i < offset; i++) {
    if (text[i] === '\\') {
      i++;
    } else if (text[i] === '|' && i !== first) {
      column++;
    }
  }
  return column;
}

/** Characters that render differently than they read, so a proposal containing them is shown rendered. */
const INLINE_MARKUP = /[*_`$~<]|==|\[\[|\]\(/;

/**
 * The blocks of a note that Obsidian draws itself in live preview: tables,
 * quotes and callouts, fenced code and math blocks. Marks inside them are
 * hidden behind Obsidian's rendering, so previews and cards are placed
 * around the whole block.
 */
export class NoteBlocks {
  private static readonly known = new WeakMap<Text, NoteBlocks>();
  private fences: Map<number, LineSpan> | null = null;
  /** First line of a code fence that is never closed: Obsidian shows the rest of the note as code. */
  private unclosedFrom: number | null = null;
  /** Tables and quotes found so far, by every line in them. */
  private readonly runs = new Map<number, LineSpan>();
  /** Lines looked at so far: the block Obsidian draws in their place, or `null`. */
  private readonly drawn = new Map<number, LineSpan | null>();
  /** Lines looked at so far: the formulas and embeds Obsidian draws in them. */
  private readonly spans = new Map<number, Array<{ from: number; to: number }>>();
  private frontmatter: number | null = null;

  /**
   * @param doc - The note.
   */
  constructor(private readonly doc: Text) {}

  /**
   * The blocks of a note, found once per version of its text: decorations
   * are rebuilt on every cursor move, and finding the fenced blocks reads
   * the whole note.
   *
   * @param doc - The note.
   * @returns Its blocks, shared by everyone asking about the same text.
   */
  static of(doc: Text): NoteBlocks {
    let blocks = NoteBlocks.known.get(doc);
    if (!blocks) {
      blocks = new NoteBlocks(doc);
      NoteBlocks.known.set(doc, blocks);
    }
    return blocks;
  }

  /**
   * Tells whether a position lies in a code block that is never closed,
   * which Obsidian shows as code up to the end of the note.
   *
   * @param pos - A position in the note.
   * @returns `true` from the opening fence of such a block on.
   */
  inUnclosedCode(pos: number): boolean {
    this.fencedLines();
    return this.unclosedFrom !== null && this.doc.lineAt(pos).number >= this.unclosedFrom;
  }

  /**
   * Where lines added at a position can stand on their own below the line
   * they follow without hiding it: added at the end of a line that is not
   * inside a table, quote or fenced block, or that ends one, and not
   * continuing a table or quote (a table row or a line right after a quote
   * line belongs to it).
   *
   * @param pos - Where the lines are added.
   * @param text - The added text, starting with a line break.
   * @returns The end of the line they follow, or `null`.
   */
  standaloneAfter(pos: number, text: string): number | null {
    const line = this.doc.lineAt(pos);
    if (pos !== line.to || !text.startsWith('\n') || this.widen({ start: line.number, end: line.number }).end !== line.number) {
      return null;
    }
    const first = text.split('\n')[1] ?? '';
    if (this.blockOf(line.number) && !this.fencedLines().has(line.number) && first.trim().length > 0) {
      return null;
    }
    return line.to;
  }

  /**
   * Decides how the preview of a suggestion is drawn: in place inside a
   * line of plain text, otherwise as the rendered lines it changes, each run
   * of changed lines on its own, widened to the whole table, quote or
   * fenced block it touches. Lines the suggestion keeps stay as they are,
   * so text typed next to it since is not shown as part of it.
   *
   * @param from - Start of the text the suggestion replaces.
   * @param to - End of that text.
   * @param proposed - The proposed text.
   * @returns The regions to replace, in order; at least one.
   */
  previewRegions(from: number, to: number, proposed: string): PreviewRegion[] {
    const first = this.doc.lineAt(from);
    const last = this.doc.lineAt(to);
    const sameLine = first.number === last.number && !proposed.includes('\n');
    const wholeLines = to > from && from === first.from && to === last.to;
    const span = this.widen({ start: first.number, end: last.number });
    // Inside a formula or embed Obsidian draws, text replaced in place would be hidden behind its drawing.
    if (sameLine && !wholeLines && !this.blockOf(first.number) && !INLINE_MARKUP.test(proposed) && !this.drawnPassage(from, to)) {
      return [{ kind: 'inline', from, to }];
    }
    const after = this.doc.sliceString(first.from, from) + proposed + this.doc.sliceString(to, last.to);
    const newLines = after.split('\n');
    const regions: PreviewRegion[] = [];
    for (const change of lineChanges(this.doc.sliceString(first.from, last.to), after)) {
      const region = this.linesRegion(first.number + change.from, first.number + change.to - 1, newLines.slice(change.newFrom, change.newTo));
      if (region) {
        regions.push(region);
      }
    }
    if (regions.length > 0) {
      return regions;
    }
    // Nothing visible changes: the lines are shown as they would read.
    return [{ kind: 'block', from: this.doc.line(span.start).from, to: this.doc.line(span.end).to, replacement: { from, to, text: proposed }, above: false }];
  }

  /**
   * The region of one run of changed lines. Added lines are drawn between
   * the lines they go between, next to a line of plain text, since a table
   * or callout Obsidian draws would cover them; inside a table, quote or
   * fenced block, or continuing a table or quote, they are shown with it.
   *
   * @param start - First replaced line.
   * @param end - Last replaced line; `start - 1` when lines are only added, before line `start`.
   * @param lines - The lines that replace them.
   * @returns The region, or `null` when the run only adds blank lines where they change nothing.
   */
  private linesRegion(start: number, end: number, lines: readonly string[]): PreviewRegion | null {
    const text = lines.join('\n');
    const shown = (span: LineSpan, replacement: Replacement): PreviewRegion => {
      const wide = this.widen(span);
      return { kind: 'block', from: this.doc.line(wide.start).from, to: this.doc.line(wide.end).to, replacement, above: false };
    };
    if (end >= start) {
      const wide = this.widen({ start, end });
      // Removed lines take the line break before them along, or a blank line would split the table or quote they
      // leave. Not the one after them: lines another suggestion adds right below would then fall inside the removal.
      // At the top of the region the leftover blank line is trimmed from the preview anyway.
      const from = lines.length === 0 && wide.start < start ? this.doc.line(start - 1).to : this.doc.line(start).from;
      return shown({ start, end }, { from, to: this.doc.line(end).to, text });
    }
    const previous = start > 1 ? this.doc.line(start - 1) : null;
    const next = start <= this.doc.lines ? this.doc.line(start) : null;
    const previousBlock = previous ? this.blockOf(previous.number) : null;
    const nextBlock = next ? this.blockOf(next.number) : null;
    const below = (line: Line): Replacement => ({ from: line.to, to: line.to, text: `\n${text}` });
    const above = (line: Line): Replacement => ({ from: line.from, to: line.from, text: `${text}\n` });
    const withLine = (line: Line, replacement: Replacement): PreviewRegion => shown({ start: line.number, end: line.number }, replacement);
    const inside = previousBlock !== null && nextBlock !== null && previousBlock.start === nextBlock.start;
    const continues = previous !== null && previousBlock !== null && !this.fencedLines().has(previous.number) && lines[0].trim().length > 0;
    if (previous && (inside || continues)) {
      return withLine(previous, below(previous));
    }
    if (lines.every((line) => line.trim().length === 0)) {
      // Blank lines only show by splitting the text around them, so the line they split from is shown with them.
      if (previous && previous.text.trim().length > 0) {
        return withLine(previous, below(previous));
      }
      return next && next.text.trim().length > 0 ? withLine(next, above(next)) : null;
    }
    if (next && !nextBlock) {
      return { kind: 'block', from: next.from, to: next.from, replacement: above(next), above: true };
    }
    if (previous && !previousBlock) {
      return { kind: 'block', from: previous.to, to: previous.to, replacement: below(previous), above: false };
    }
    if (previous) {
      return withLine(previous, below(previous));
    }
    return next ? withLine(next, above(next)) : null;
  }

  /**
   * Finds what Obsidian draws in place of the text between two positions in
   * live preview while the cursor is outside it, which hides the marks
   * there: a table, callout or display formula, or a formula or embed inside
   * a line. Code and plain quotes show as text.
   *
   * @param from - Start of the passage.
   * @param to - End of the passage; equal to `from` for text only added there.
   * @returns The whole lines to draw in its place, widened to the blocks they
   *   cut through; inside one line the passage widened to the formulas and
   *   embeds it touches; `null` where it shows as text.
   */
  drawnPassage(from: number, to: number): DrawnPassage | null {
    const first = this.doc.lineAt(from).number;
    const last = this.doc.lineAt(to).number;
    const lines = (): DrawnPassage => {
      const wide = this.widen({ start: first, end: last });
      return { from: this.doc.line(wide.start).from, to: this.doc.line(wide.end).to, block: true };
    };
    for (let n = first; n <= last; n++) {
      if (this.drawnBlockOf(n)) {
        return lines();
      }
    }
    let start = from;
    let end = to;
    let hit = false;
    for (let n = first; n <= last; n++) {
      for (const span of this.drawnSpans(n)) {
        // Text added right before or after a formula shows next to it; only text added inside it is hidden.
        if (from === to ? span.from < from && from < span.to : span.from < to && span.to > from) {
          hit = true;
          start = Math.min(start, span.from);
          end = Math.max(end, span.to);
        }
      }
    }
    if (!hit) {
      return null;
    }
    // Across lines a passage drawn in a line would join them: the lines are drawn as a block.
    return first === last ? { from: start, to: end, block: false } : lines();
  }

  /**
   * The block Obsidian draws in place of a line's text in live preview: a
   * table, a callout (a quote whose first line starts with `[!type]`), or a
   * display formula (a `$$` block, or a line holding only one formula).
   */
  private drawnBlockOf(n: number): LineSpan | null {
    let block = this.drawn.get(n);
    if (block === undefined) {
      block = this.findDrawnBlock(n);
      this.drawn.set(n, block);
    }
    return block;
  }

  private findDrawnBlock(n: number): LineSpan | null {
    if (n <= this.frontmatterEnd()) {
      return null;
    }
    const fenced = this.fencedLines().get(n);
    if (fenced) {
      return /^(`{3,}|~{3,})/.test(this.doc.line(fenced.start).text.trim()) ? null : fenced;
    }
    const run = this.blockOf(n);
    if (run) {
      const head = this.doc.line(run.start).text.trimStart();
      return head.startsWith('|') || /^>\s*\[!/.test(head) ? run : null;
    }
    const text = this.doc.line(n).text.trim();
    if (!text.startsWith('$$')) {
      return null;
    }
    const segments = splitMath(text);
    return segments.length === 1 && segments[0].display === true ? { start: n, end: n } : null;
  }

  /** The formulas and embeds Obsidian draws in a line that is not inside a block; none in frontmatter or code. */
  private drawnSpans(n: number): Array<{ from: number; to: number }> {
    let spans = this.spans.get(n);
    if (!spans) {
      spans = n <= this.frontmatterEnd() || this.fencedLines().has(n) ? [] : drawnSpansIn(this.doc.line(n));
      this.spans.set(n, spans);
    }
    return spans;
  }

  /**
   * Returns the end of the line of a position, or of the whole table, quote
   * or fenced block that line belongs to: where a card below the passage
   * stays visible.
   *
   * @param pos - A position in the note.
   * @returns Offset of the end of that line or block.
   */
  blockEnd(pos: number): number {
    const line = this.doc.lineAt(pos);
    return this.doc.line(this.widen({ start: line.number, end: line.number }).end).to;
  }

  /**
   * Tells whether a position lies in a table, which Obsidian reformats as
   * soon as the cursor enters it.
   *
   * @param pos - A position in the note.
   * @returns `true` inside a table.
   */
  inTable(pos: number): boolean {
    const line = this.doc.lineAt(pos);
    return !this.fencedLines().has(line.number) && line.text.trimStart().startsWith('|');
  }

  /**
   * Finds the table cell a position is in, counted the way the table is
   * drawn: the header row is row 0 and the delimiter line (`| --- |`) has
   * no row of its own.
   *
   * @param pos - A position in the note.
   * @returns Row and column, or `null` outside a table and on the delimiter line.
   */
  tableCell(pos: number): TableCell | null {
    if (!this.inTable(pos)) {
      return null;
    }
    const line = this.doc.lineAt(pos);
    const table = this.blockOf(line.number);
    if (!table) {
      return null;
    }
    const index = line.number - table.start;
    if (index === 1) {
      return null;
    }
    return { row: index === 0 ? 0 : index - 1, column: cellColumn(line.text, pos - line.from) };
  }

  /**
   * Widens a span of lines so that it no longer cuts through a special
   * block. Blocks never overlap and have no gaps, so only the blocks at the
   * span's two ends can reach past it.
   */
  private widen(span: LineSpan): LineSpan {
    return { start: this.blockOf(span.start)?.start ?? span.start, end: this.blockOf(span.end)?.end ?? span.end };
  }

  /**
   * The table, quote or fenced block a line belongs to, by line numbers.
   * Each block is found once: rescanning a long table for each of its lines
   * would freeze the editor.
   */
  private blockOf(n: number): LineSpan | null {
    const fences = this.fencedLines();
    const fenced = fences.get(n) ?? this.runs.get(n);
    if (fenced) {
      return fenced;
    }
    const kindOf = (k: number): 'table' | 'quote' | null => {
      const text = this.doc.line(k).text.trimStart();
      return text.startsWith('|') ? 'table' : text.startsWith('>') ? 'quote' : null;
    };
    const kind = kindOf(n);
    if (!kind) {
      return null;
    }
    let start = n;
    let end = n;
    while (start > 1 && !fences.has(start - 1) && kindOf(start - 1) === kind) {
      start--;
    }
    while (end < this.doc.lines && !fences.has(end + 1) && kindOf(end + 1) === kind) {
      end++;
    }
    const span = { start, end };
    for (let k = start; k <= end; k++) {
      this.runs.set(k, span);
    }
    return span;
  }

  /** The last line of the note's frontmatter, whose `$$` Obsidian does not render, or 0 without one. */
  private frontmatterEnd(): number {
    this.frontmatter ??= this.findFrontmatterEnd();
    return this.frontmatter;
  }

  private findFrontmatterEnd(): number {
    if (this.doc.lines < 2 || this.doc.line(1).text.trimEnd() !== '---') {
      return 0;
    }
    for (let n = 2; n <= this.doc.lines; n++) {
      if (this.doc.line(n).text.trimEnd() === '---') {
        return n;
      }
    }
    return 0;
  }

  /** Lines inside fenced code or math blocks, fences included, by line number. */
  private fencedLines(): Map<number, LineSpan> {
    if (this.fences) {
      return this.fences;
    }
    const result = new Map<number, LineSpan>();
    this.fences = result;
    const text = this.doc.toString();
    if (!text.includes('```') && !text.includes('~~~') && !text.includes('$$')) {
      return result;
    }
    const enclose = (start: number, end: number): void => {
      const span = { start, end };
      for (let k = start; k <= end; k++) {
        result.set(k, span);
      }
    };
    let code: { line: number; fence: string } | null = null;
    let math: number | null = null;
    // The last line that closed one formula and opened the next, while that next one is open.
    let reopened: number | null = null;
    let n = this.frontmatterEnd() + 1;
    while (n <= this.doc.lines) {
      const raw = this.doc.line(n).text;
      const line = raw.trim();
      if (code) {
        if (line.startsWith(code.fence) && /^[`~]+$/.test(line)) {
          enclose(code.line, n);
          code = null;
        }
      } else {
        const fence = math === null ? /^(`{3,}|~{3,})/.exec(line) : null;
        if (fence) {
          code = { line: n, fence: fence[1] };
        } else if (math !== null || !(line.startsWith('|') || line.startsWith('>'))) {
          // A formula inside a table or quote is drawn with it, as part of that block, so only other lines count.
          // `$$x$$` on one line is a complete formula; `$$\begin{align*}` opens one that `\end{align*}$$` closes.
          const open = math !== null;
          const openAfter = raw.includes('$$') ? displayMathOpenAfter(raw, open) : open;
          if (!open && openAfter) {
            math = n;
          } else if (math !== null && !openAfter) {
            enclose(math, n);
            math = null;
            reopened = null;
          } else if (open && raw.includes('$$')) {
            // The first `$$` closed the open formula, so a later one on this line opened the next.
            reopened = n;
          }
        }
      }
      n++;
      if (n > this.doc.lines && math !== null) {
        // Obsidian shows a `$$` that nothing closes as text: what follows it is read again without it.
        // Opened on a line that closed the formula before it, it leaves that formula standing.
        if (reopened !== null) {
          enclose(math, reopened);
          n = reopened + 1;
        } else {
          n = math + 1;
        }
        math = null;
        reopened = null;
      }
    }
    if (code) {
      this.unclosedFrom = code.line;
    }
    return result;
  }
}

/**
 * Builds the Markdown a block preview shows: the region's lines with every
 * previewed suggestion inside it applied.
 *
 * @param doc - The note.
 * @param from - Start of the region (a line start).
 * @param to - End of the region (a line end).
 * @param replacements - Suggestions inside the region, not overlapping.
 * @returns The Markdown, without blank lines at either end and with the indentation all its lines share removed so nested lines do not render as code.
 */
export function previewMarkdown(doc: Text, from: number, to: number, replacements: readonly Replacement[]): string {
  let text = '';
  let pos = from;
  // Lines added before a line go in front of a replacement of that line.
  for (const replacement of [...replacements].sort((a, b) => a.from - b.from || a.to - b.to)) {
    if (replacement.from < pos) {
      continue;
    }
    text += doc.sliceString(pos, replacement.from) + replacement.text;
    pos = replacement.to;
  }
  text += doc.sliceString(pos, Math.max(pos, to));
  return dedent(trimBlankLines(text));
}

/** Drops the blank lines at both ends, in linear time: a regular expression for this backtracks on long runs of them. */
function trimBlankLines(text: string): string {
  const lines = text.split('\n');
  const blank = (line: string): boolean => /^[ \t]*$/.test(line);
  let first = 0;
  let last = lines.length - 1;
  while (first <= last && blank(lines[first])) {
    first++;
  }
  while (last >= first && blank(lines[last])) {
    last--;
  }
  return lines.slice(first, last + 1).join('\n');
}

function dedent(text: string): string {
  const lines = text.split('\n');
  const indentOf = (line: string): number => /^[ \t]*/.exec(line)?.[0].length ?? 0;
  // A loop, not Math.min(...): spreading very many lines into arguments overflows the stack.
  let shared = Infinity;
  for (const line of lines) {
    if (line.trim().length > 0) {
      shared = Math.min(shared, indentOf(line));
    }
  }
  return shared === 0 || shared === Infinity ? text : lines.map((line) => line.slice(Math.min(shared, indentOf(line)))).join('\n');
}
