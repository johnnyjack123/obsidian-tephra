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
  /**
   * Where a cursor makes Obsidian show the text instead: the whole block, or
   * the formulas and embeds in the passage inside a line.
   */
  reveal: ReadonlyArray<{ from: number; to: number }>;
}

/**
 * Embeds and images, which Obsidian draws in a line, and code spans, which
 * keep them as text. The lengths are bounded: on a long line of unclosed
 * brackets an unbounded search would take time growing with its square.
 */
const EMBED = /(`+)[^`\n]{0,1000}?\1|!\[\[[^\]\n]{1,1000}\]\]|!\[[^\]\n]{0,1000}\]\([^)\n]{1,1000}\)/g;

/** A line holding nothing but one embed, from its very start: the target as a wiki link or as a Markdown link. */
const LONE_EMBED = /^(?:!\[\[([^\]\n]{1,1000})\]\]|!\[[^\]\n]{0,1000}\]\(([^)\n]{1,1000})\))\s*$/;

/** Images, which Obsidian draws inside the line even when they stand alone on it. */
const IMAGE = /\.(?:avif|bmp|gif|jpe?g|png|svg|webp)$/i;

/**
 * Tells whether Obsidian draws a line as an embed block of its own: one
 * embed of a note or other file, not an image, from the start of the line.
 * An indented embed, an image or a web address it draws inside the line.
 */
function isLoneEmbed(text: string): boolean {
  const match = LONE_EMBED.exec(text);
  if (!match) {
    return false;
  }
  if (match[1] !== undefined) {
    return !IMAGE.test(match[1].split(/[|#^]/)[0].trim());
  }
  const link = (match[2] ?? '').trim();
  // Obsidian 1.16 draws a target in angle brackets as a block, whatever it names.
  if (link.startsWith('<')) {
    return true;
  }
  // A web address names an image or other media from outside the vault, which it draws inside the line.
  return !/^[a-z][a-z0-9+.-]*:/i.test(link) && !IMAGE.test(link.split(/\s/)[0]);
}

/** The line below a table's header: cells of dashes, with colons for the alignment. The first class has no dash, so a long line is read once. */
const TABLE_DELIMITER = /^\|[\s|:]*-[\s|:-]*$/;

/** A heading line, which ends a paragraph, so a table may follow it directly. */
const HEADING = /^#{1,6}(?:\s|$)/;

/**
 * Lines that end a callout where the next line does not start with `>`:
 * a blank line, a heading, a list item, a code fence or HTML. Other lines,
 * tables and formulas among them, are drawn as part of the callout.
 */
function endsCallout(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length === 0 || HEADING.test(trimmed) || /^(?:[-*+]|\d+[.)])(?:\s|$)/.test(trimmed) || /^(?:`{3,}|~{3,}|<)/.test(trimmed);
}

/** Tells whether the character at an offset is escaped by an odd number of backslashes before it. */
function escapedAt(text: string, at: number): boolean {
  let count = 0;
  for (let i = at - 1; i >= 0 && text[i] === '\\'; i--) {
    count++;
  }
  return count % 2 === 1;
}

/** An HTML comment, or an HTML element opened and closed in one line; the lengths are bounded as in {@link EMBED}. */
const INLINE_HTML = /<!--.{0,1000}?-->|<([a-z][a-z0-9-]{0,30})\b[^>\n]{0,500}>.{0,1000}?<\/\1\s*>/gi;

/** The formulas and embeds in a line that Obsidian draws in place of their text. */
function drawnSpansIn(line: Line): Array<{ from: number; to: number }> {
  const spans: Array<{ from: number; to: number }> = [];
  const segments = splitMath(line.text);
  // A formula inside an HTML comment or element Obsidian shows as text. A `<` inside a formula opens no tag.
  const masked = line.text.includes('<') ? segments.map((segment) => (segment.tex === undefined ? segment.raw : ' '.repeat(segment.raw.length))).join('') : '';
  const html = [...masked.matchAll(INLINE_HTML)].map((match) => ({ from: match.index ?? 0, to: (match.index ?? 0) + match[0].length }));
  let pos = line.from;
  for (const segment of segments) {
    const at = pos - line.from;
    if (segment.tex !== undefined && !html.some((range) => range.from < at + segment.raw.length && range.to > at)) {
      spans.push({ from: pos, to: pos + segment.raw.length });
    } else if (segment.raw.includes('![')) {
      for (const match of segment.raw.matchAll(EMBED)) {
        const at = match.index ?? 0;
        // An escaped `!` keeps the embed as text; an escaped backslash before it does not.
        if (!match[0].startsWith('`') && !escapedAt(segment.raw, at)) {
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
  /** The fenced code and math blocks read so far, by every line in them, fences included. */
  private readonly fences = new Map<number, LineSpan>();
  /** Where reading the fenced blocks stands: the next line to read, and the blocks open there. */
  private readonly scan: { next: number; code: { line: number; fence: string } | null; math: number | null; reopened: number | null } = {
    next: 0,
    code: null,
    math: null,
    // The last line that closed one formula and opened the next, while that next one is open.
    reopened: null,
  };
  /** First line of a code fence that is never closed: Obsidian shows the rest of the note as code. */
  private unclosedFrom: number | null = null;
  /** Tables and quotes found so far, by every line in them. */
  private readonly runs = new Map<number, LineSpan>();
  /** Lines looked at so far: the block Obsidian draws in their place, or `null`. */
  private readonly drawn = new Map<number, LineSpan | null>();
  /** Lines looked at so far: the formulas and embeds Obsidian draws in them. */
  private readonly spans = new Map<number, Array<{ from: number; to: number }>>();
  private frontmatter: number | null = null;
  /** Lines looked at so far: the callout Obsidian draws them as part of, or `null`. */
  private readonly callouts = new Map<number, LineSpan | null>();
  /** Indented lines looked at so far: whether they are indented code. */
  private readonly indentedCode = new Map<number, boolean>();
  /** Whether the note holds a fence or a callout at all, read once. */
  private marks: { fences: boolean; callouts: boolean } | null = null;
  /** The fenced blocks that hold code, as opposed to a formula. */
  private readonly codeFences = new Set<LineSpan>();
  /** The table Obsidian draws for each run of lines starting with `|`, by the run's first line. */
  private readonly tables = new Map<number, LineSpan | null>();
  /** Formulas across lines inside each plain quote, by the quote's first line. */
  private readonly quoteFormulaSpans = new Map<number, Map<number, LineSpan>>();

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
    const n = this.doc.lineAt(pos).number;
    this.scanFences(n);
    return this.unclosedFrom !== null && n >= this.unclosedFrom;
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
    if (this.blockOf(line.number) && !this.fenceAt(line.number) && first.trim().length > 0) {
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
   * @param live - Whether the editor is in live preview, where Obsidian draws formulas and embeds over their text.
   * @returns The regions to replace, in order; at least one.
   */
  previewRegions(from: number, to: number, proposed: string, live = true): PreviewRegion[] {
    const first = this.doc.lineAt(from);
    const last = this.doc.lineAt(to);
    const sameLine = first.number === last.number && !proposed.includes('\n');
    const wholeLines = to > from && from === first.from && to === last.to;
    const span = this.widen({ start: first.number, end: last.number });
    // Inside a formula or embed Obsidian draws, text replaced in place would be hidden behind its drawing.
    if (sameLine && !wholeLines && !this.blockOf(first.number) && !INLINE_MARKUP.test(proposed) && !(live && this.drawnPassage(from, to))) {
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
    const continues = previous !== null && previousBlock !== null && !this.fenceAt(previous.number) && lines[0].trim().length > 0;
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
   *   embeds it touches; `null` where it shows as text, or where the lines
   *   would reach into the frontmatter.
   */
  drawnPassage(from: number, to: number): DrawnPassage | null {
    const { first, last } = this.touchedLines(from, to);
    for (let n = first; n <= last; n++) {
      if (this.drawnBlockOf(n)) {
        return this.linesPassage(first, last);
      }
    }
    let start = from;
    let end = to;
    const reveal: Array<{ from: number; to: number }> = [];
    for (let n = first; n <= last; n++) {
      for (const span of this.drawnSpans(n)) {
        // Text added right before or after a formula shows next to it; only text added inside it is hidden.
        if (from === to ? span.from < from && from < span.to : span.from < to && span.to > from) {
          reveal.push(span);
          start = Math.min(start, span.from);
          end = Math.max(end, span.to);
        }
      }
    }
    if (reveal.length === 0) {
      return null;
    }
    if (first !== last) {
      // Across lines a passage drawn in a line would join them: the lines are drawn as a block.
      return this.linesPassage(first, last);
    }
    // A line break at either end stays out of it, or the passage would join its line with the next.
    const line = this.doc.line(first);
    return { from: Math.max(start, line.from), to: Math.min(end, line.to), block: false, reveal };
  }

  /**
   * Finds what Obsidian draws between two positions, each on its own: every
   * table, callout or display formula the text touches, whole, and every
   * formula or embed in its other lines. Text around them shows as text.
   *
   * @param from - Start of the text.
   * @param to - End of the text; equal to `from` for text removed there.
   * @returns The passages, in order; none where all of it shows as text.
   */
  drawnPieces(from: number, to: number): DrawnPassage[] {
    if (to <= from) {
      const place = this.drawnPassage(from, to);
      return place ? [place] : [];
    }
    const { first, last } = this.touchedLines(from, to);
    const pieces: DrawnPassage[] = [];
    let n = first;
    while (n <= last) {
      if (this.drawnBlockOf(n)) {
        const place = this.linesPassage(n, n);
        if (place) {
          pieces.push(place);
          n = this.doc.lineAt(place.to).number + 1;
          continue;
        }
      }
      for (const span of this.drawnSpans(n)) {
        if (span.from < to && span.to > from) {
          pieces.push({ from: span.from, to: span.to, block: false, reveal: [span] });
        }
      }
      n++;
    }
    return pieces;
  }

  /**
   * The whole lines between two positions as one drawn block, widened to the
   * blocks they cut through.
   *
   * @param from - A position in the first line.
   * @param to - A position in the last line.
   * @returns The block, or `null` where it would reach into the frontmatter.
   */
  drawnLines(from: number, to: number): DrawnPassage | null {
    return this.linesPassage(this.doc.lineAt(from).number, this.doc.lineAt(to).number);
  }

  /**
   * The lines a part made only of line breaks joins or splits, with the
   * line before it where it starts at a line start and the line after it
   * where it ends at a line end: removing or adding a blank line there can
   * turn a table into text or end a callout. Drawn only where one of those
   * lines lies in a block Obsidian draws.
   *
   * @param from - Start of the part.
   * @param to - End of the part.
   * @returns The lines, widened to the blocks they cut through, or `null`.
   */
  drawnAround(from: number, to: number): DrawnPassage | null {
    const start = this.doc.lineAt(from);
    const end = this.doc.lineAt(to);
    const first = from === start.from && start.number > 1 ? start.number - 1 : start.number;
    const last = to === end.to && end.number < this.doc.lines ? end.number + 1 : end.number;
    for (let n = first; n <= last; n++) {
      if (this.drawnBlockOf(n)) {
        return this.linesPassage(first, last);
      }
    }
    return null;
  }

  /**
   * The lines text between two positions is on. A line break at either end
   * belongs to the line it ends or starts, which the text does not reach.
   */
  private touchedLines(from: number, to: number): { first: number; last: number } {
    let first = this.doc.lineAt(from);
    let last = this.doc.lineAt(to);
    if (to > from && from === first.to && first.number < last.number) {
      first = this.doc.line(first.number + 1);
    }
    if (to > from && to === last.from && last.number > first.number) {
      last = this.doc.line(last.number - 1);
    }
    return { first: first.number, last: last.number };
  }

  /** Lines drawn as one block, widened to the blocks they cut through; `null` where that reaches into the frontmatter. */
  private linesPassage(first: number, last: number): DrawnPassage | null {
    const wide = this.widenDrawn({ start: first, end: last });
    // Obsidian draws the frontmatter as its properties: a block reaching into it would cover half of them.
    if (wide.start <= this.frontmatterEnd()) {
      return null;
    }
    const from = this.doc.line(wide.start).from;
    const to = this.doc.line(wide.end).to;
    return { from, to, block: true, reveal: [{ from, to }] };
  }

  /**
   * Widens a span of lines so that it cuts neither through a block Obsidian
   * draws, which would be drawn again below it, nor through a table, quote
   * or fenced block.
   */
  private widenDrawn(span: LineSpan): LineSpan {
    let { start, end } = span;
    for (;;) {
      const wideStart = Math.min(start, this.blockOf(start)?.start ?? start, this.drawnBlockOf(start)?.start ?? start);
      const wideEnd = Math.max(end, this.blockOf(end)?.end ?? end, this.drawnBlockOf(end)?.end ?? end);
      if (wideStart === start && wideEnd === end) {
        return span.start === start && span.end === end ? span : { start, end };
      }
      start = wideStart;
      end = wideEnd;
    }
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
    if (n <= this.frontmatterEnd() || this.inUnclosedCode(this.doc.line(n).from)) {
      return null;
    }
    const callout = this.calloutAt(n);
    if (callout) {
      return callout;
    }
    const fenced = this.fenceAt(n);
    if (fenced) {
      return this.codeFences.has(fenced) ? null : fenced;
    }
    const run = this.blockOf(n);
    if (run) {
      const head = this.doc.line(run.start).text;
      if (head.startsWith('|')) {
        return this.tableAt(run, n);
      }
      // A formula across the lines of a plain quote is drawn in it; the quote's other lines show as text.
      return head.trimStart().startsWith('>') ? (this.quoteFormulas(run).get(n) ?? null) : null;
    }
    const raw = this.doc.line(n).text;
    if (isLoneEmbed(raw)) {
      return { start: n, end: n };
    }
    const text = raw.trim();
    if (!text.startsWith('$$')) {
      return null;
    }
    const segments = splitMath(text);
    return segments.length === 1 && segments[0].display === true ? { start: n, end: n } : null;
  }

  /**
   * The table Obsidian draws for a run of lines starting with `|`: a header
   * at the very start of its line, a delimiter line below it, and the rows
   * after it up to the first indented one. It does not draw one right after
   * a paragraph, a list, a quote, a rule or a fenced block, where Obsidian
   * 1.16 shows the lines as text.
   */
  private tableAt(run: LineSpan, n: number): LineSpan | null {
    let table = this.tables.get(run.start);
    if (table === undefined) {
      table = this.findTable(run);
      this.tables.set(run.start, table);
    }
    return table && n <= table.end ? table : null;
  }

  private findTable(run: LineSpan): LineSpan | null {
    const head = run.start;
    if (run.end === head || !TABLE_DELIMITER.test(this.doc.line(head + 1).text) || !this.startsBlock(head)) {
      return null;
    }
    let end = head + 1;
    while (end < run.end && this.doc.line(end + 1).text.startsWith('|')) {
      end++;
    }
    return { start: head, end };
  }

  /** Tells whether a table can start at a line: it follows a blank line or a heading, or nothing. */
  private startsBlock(n: number): boolean {
    if (n === 1 || n === this.frontmatterEnd() + 1) {
      return true;
    }
    const previous = this.doc.line(n - 1).text.trim();
    return previous.length === 0 || HEADING.test(previous);
  }

  /**
   * The callout Obsidian draws a line as part of: a quote whose first line
   * starts with `[!type]`, the lines after it that start with `>`, and the
   * lines that continue it without (see {@link endsCallout}). Found from the
   * line up and down to the lines that end it, not by reading the whole
   * note, and kept for every line looked at on the way.
   */
  private calloutAt(n: number): LineSpan | null {
    const known = this.callouts.get(n);
    if (known !== undefined) {
      return known;
    }
    if (!this.markers().callouts) {
      return null;
    }
    const frontmatter = this.frontmatterEnd();
    const isQuote = (k: number): boolean => this.doc.line(k).text.trimStart().startsWith('>');
    // A line in the frontmatter or in code, or one that ends a callout and does not start with `>`, is in none.
    const breaks = (k: number): boolean => {
      if (k <= frontmatter || this.isCode(k)) {
        return true;
      }
      const text = this.doc.line(k).text;
      return !text.trimStart().startsWith('>') && endsCallout(text);
    };
    if (breaks(n)) {
      this.callouts.set(n, null);
      return null;
    }
    let top = n;
    while (top > 1 && !breaks(top - 1)) {
      top--;
    }
    // From there, the first line starting with `>` starts a quote, which goes on to the next line that breaks it.
    // Inside a formula opened above it, such a line is part of the formula, as Obsidian 1.16 draws it.
    const startsQuote = (k: number): boolean => isQuote(k) && !((this.fenceAt(k)?.start ?? k) < k);
    let start = top;
    while (start <= n && !startsQuote(start)) {
      start++;
    }
    if (start > n) {
      let after = n;
      while (after < this.doc.lines && !breaks(after + 1) && !startsQuote(after + 1)) {
        after++;
      }
      for (let k = top; k <= after; k++) {
        this.callouts.set(k, null);
      }
      return null;
    }
    let end = n;
    while (end < this.doc.lines && !breaks(end + 1)) {
      end++;
    }
    const span = /^>\s*\[!/.test(this.doc.line(start).text.trimStart()) ? { start, end } : null;
    for (let k = top; k < start; k++) {
      this.callouts.set(k, null);
    }
    for (let k = start; k <= end; k++) {
      this.callouts.set(k, span);
    }
    return span;
  }

  /**
   * Whether the note holds a fence or a callout at all, read once in one
   * pass: most notes have neither, and then no line is looked at for them.
   */
  private markers(): { fences: boolean; callouts: boolean } {
    if (!this.marks) {
      let fences = false;
      let callouts = false;
      for (const text of this.doc.iterLines()) {
        fences ||= text.includes('```') || text.includes('~~~') || text.includes('$$');
        callouts ||= text.includes('[!');
        if (fences && callouts) {
          break;
        }
      }
      this.marks = { fences, callouts };
    }
    return this.marks;
  }

  /**
   * Tells whether a line is indented code, which Obsidian shows as text
   * without formulas: indented by four spaces or a tab after a blank line
   * or a heading, and not inside a list.
   */
  private inIndentedCode(n: number): boolean {
    const indented = (k: number): boolean => /^(?: {4}| {0,3}\t)/.test(this.doc.line(k).text);
    // A line of only spaces holds no formula; it is not looked at, or each such line would read its whole block again.
    if (!indented(n) || this.doc.line(n).text.trim().length === 0) {
      return false;
    }
    const known = this.indentedCode.get(n);
    if (known !== undefined) {
      return known;
    }
    const frontmatter = this.frontmatterEnd();
    const blank = (k: number): boolean => this.doc.line(k).text.trim().length === 0;
    let anchor = n - 1;
    while (anchor > frontmatter && (blank(anchor) || indented(anchor))) {
      anchor--;
    }
    const head = anchor > frontmatter ? this.doc.line(anchor).text : null;
    // Indented lines after a list item, or after lines indented less, go on with the list.
    const list = head !== null && (/^\s/.test(head) || /^(?:[-*+]|\d+[.)])(?:\s|$)/.test(head));
    // Right after a paragraph they go on with it, as text; after a blank line or a heading they are code.
    let code = !list && (head === null || HEADING.test(head));
    for (let k = anchor + 1; k <= this.doc.lines && (blank(k) || indented(k)); k++) {
      if (blank(k)) {
        code ||= !list;
      } else {
        this.indentedCode.set(k, code);
      }
    }
    return this.indentedCode.get(n) ?? false;
  }

  /** The formulas across lines inside a plain quote, by every line in them, with the `>` of each line left out. */
  private quoteFormulas(run: LineSpan): Map<number, LineSpan> {
    let spans = this.quoteFormulaSpans.get(run.start);
    if (spans) {
      return spans;
    }
    spans = new Map<number, LineSpan>();
    this.quoteFormulaSpans.set(run.start, spans);
    let open: number | null = null;
    for (let k = run.start; k <= run.end; k++) {
      const inner = this.doc.line(k).text.replace(/^\s*(?:>\s?)+/, '');
      if (!inner.includes('$$')) {
        continue;
      }
      const openAfter = displayMathOpenAfter(inner, open !== null);
      if (open === null && openAfter) {
        open = k;
      } else if (open !== null && !openAfter) {
        const span = { start: open, end: k };
        for (let j = open; j <= k; j++) {
          spans.set(j, span);
        }
        open = null;
      }
    }
    return spans;
  }

  /** The formulas and embeds Obsidian draws in a line that is not inside a block; none in frontmatter, fenced or indented code. */
  private drawnSpans(n: number): Array<{ from: number; to: number }> {
    let spans = this.spans.get(n);
    if (!spans) {
      const line = this.doc.line(n);
      spans = n <= this.frontmatterEnd() || this.fenceAt(n) || this.inUnclosedCode(line.from) || this.inIndentedCode(n) ? [] : drawnSpansIn(line);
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
    return !this.fenceAt(line.number) && line.text.trimStart().startsWith('|');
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
    // A table inside a callout belongs to the callout's block: its rows are not counted from there.
    if (!table || !this.doc.line(table.start).text.trimStart().startsWith('|')) {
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
   * block. Only the blocks at the span's two ends can reach past it; as a
   * formula opened in a callout's lines can go on past the blank line that
   * ends the callout, the ends are looked at again until nothing changes.
   */
  private widen(span: LineSpan): LineSpan {
    let { start, end } = span;
    for (;;) {
      const wideStart = Math.min(start, this.blockOf(start)?.start ?? start, this.blockOf(end)?.start ?? start);
      const wideEnd = Math.max(end, this.blockOf(end)?.end ?? end, this.blockOf(start)?.end ?? end);
      if (wideStart === start && wideEnd === end) {
        return { start, end };
      }
      start = wideStart;
      end = wideEnd;
    }
  }

  /**
   * The table, quote or fenced block a line belongs to, by line numbers.
   * Each block is found once: rescanning a long table for each of its lines
   * would freeze the editor.
   */
  private blockOf(n: number): LineSpan | null {
    // A callout includes the lines that continue it without `>`, formulas among them, as Obsidian draws them with it.
    const fenced = this.calloutAt(n) ?? this.fenceAt(n) ?? this.runs.get(n);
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
    while (start > 1 && !this.fenceAt(start - 1) && kindOf(start - 1) === kind) {
      start--;
    }
    while (end < this.doc.lines && !this.fenceAt(end + 1) && kindOf(end + 1) === kind) {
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

  /** The fenced code or math block a line lies in, fences included. */
  private fenceAt(n: number): LineSpan | undefined {
    this.scanFences(n);
    return this.fences.get(n);
  }

  /** Tells whether a line lies in fenced code, closed or never closed. */
  private isCode(n: number): boolean {
    const fenced = this.fenceAt(n);
    return (fenced !== undefined && this.codeFences.has(fenced)) || (this.unclosedFrom !== null && n >= this.unclosedFrom);
  }

  /**
   * Reads the fenced code and math blocks from the top of the note as far
   * as needed to know every block a line lies in: up to that line, and on
   * to the end of a block still open there. Typing near the top of a long
   * note then does not read all of it.
   */
  private scanFences(target: number): void {
    if (!this.markers().fences) {
      return;
    }
    const scan = this.scan;
    const last = this.doc.lines;
    if (scan.next === 0) {
      scan.next = this.frontmatterEnd() + 1;
    }
    const enclose = (start: number, end: number, isCode = false): void => {
      const span = { start, end };
      for (let k = start; k <= end; k++) {
        this.fences.set(k, span);
      }
      if (isCode) {
        this.codeFences.add(span);
      }
    };
    while (scan.next <= last && (scan.next <= target || (scan.code !== null && scan.code.line <= target) || (scan.math !== null && scan.math <= target))) {
      const n = scan.next;
      const raw = this.doc.line(n).text;
      const line = raw.trim();
      if (scan.code) {
        if (line.startsWith(scan.code.fence) && /^[`~]+$/.test(line)) {
          enclose(scan.code.line, n, true);
          scan.code = null;
        }
      } else {
        const fence = scan.math === null ? /^(`{3,}|~{3,})/.exec(line) : null;
        if (fence) {
          scan.code = { line: n, fence: fence[1] };
        } else if (scan.math !== null || !(line.startsWith('|') || line.startsWith('>'))) {
          // A formula inside a table or quote is drawn with it, as part of that block, so only other lines count.
          // `$$x$$` on one line is a complete formula; `$$\begin{align*}` opens one that `\end{align*}$$` closes.
          const open = scan.math !== null;
          const openAfter = raw.includes('$$') ? displayMathOpenAfter(raw, open) : open;
          if (!open && openAfter) {
            scan.math = n;
          } else if (scan.math !== null && !openAfter) {
            enclose(scan.math, n);
            scan.math = null;
            scan.reopened = null;
          } else if (open && raw.includes('$$')) {
            // The first `$$` closed the open formula, so a later one on this line opened the next.
            scan.reopened = n;
          }
        }
      }
      scan.next++;
      if (scan.next > last && scan.math !== null) {
        // Obsidian shows a `$$` that nothing closes as text: what follows it is read again without it.
        // Opened on a line that closed the formula before it, it leaves that formula standing.
        if (scan.reopened !== null) {
          enclose(scan.math, scan.reopened);
          scan.next = scan.reopened + 1;
        } else {
          scan.next = scan.math + 1;
        }
        scan.math = null;
        scan.reopened = null;
      }
    }
    if (scan.next > last && scan.code) {
      this.unclosedFrom = scan.code.line;
    }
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
