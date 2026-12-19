/**
 * Heading outline of a Markdown note and bookkeeping of which parts the agent
 * has read. Lets the agent read long notes section by section instead of all
 * at once. No Obsidian dependency, so it can be unit tested.
 */
import { contentHash, escapeBlockEnds } from './text';

/** One heading and the text that belongs to it. */
export interface OutlineSection {
  /** 1-based position in document order; the number the agent uses to address the section. */
  index: number;
  /** Heading level, 1 to 6. */
  level: number;
  /** Heading text without the leading `#` characters. */
  title: string;
  /** Titles from the top-level ancestor down to this heading. */
  path: string[];
  /** Stable identity while the heading path stays the same, e.g. `Method > Results` (`#2` appended for repeats). */
  key: string;
  /** Offset of the heading line. */
  start: number;
  /** End of the section's own text: the next heading of any level, or the end of the note. */
  ownEnd: number;
  /** End including all sub-sections: the next heading of the same or a higher level, or the end of the note. */
  end: number;
}

/** Headings of a note with their character ranges. */
export interface NoteOutline {
  /** Length of the note in characters. */
  length: number;
  /** End of the text before the first heading (frontmatter included); 0 when the note starts with a heading. */
  preambleEnd: number;
  /** Headings in document order. */
  sections: OutlineSection[];
}

/** A run of text that belongs to exactly one heading (or to the preamble). Blocks tile the whole note. */
export interface OutlineBlock {
  /** {@link PREAMBLE_KEY} or the section's key. */
  key: string;
  /** Start offset. */
  start: number;
  /** End offset (exclusive). */
  end: number;
  /** The heading the block belongs to, `null` for the preamble. */
  section: OutlineSection | null;
}

/** Block key of the text before the first heading. */
export const PREAMBLE_KEY = '(before the first heading)';

const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/;

/**
 * Finds the ATX headings (`# Title`) of a note. Headings inside fenced code
 * blocks and in the YAML frontmatter are ignored, and so are tags like
 * `#todo`, which have no space after the hash.
 *
 * @param content - Note text.
 * @returns The outline.
 */
export function parseOutline(content: string): NoteOutline {
  const headings: Array<{ level: number; title: string; start: number }> = [];
  const lines = content.split('\n');
  let offset = 0;
  let fence: { char: string; length: number } | null = null;
  let inFrontmatter = false;

  lines.forEach((rawLine, lineNo) => {
    const line = rawLine.replace(/\r$/, '');
    const start = offset;
    offset += rawLine.length + 1;
    if (lineNo === 0 && line === '---') {
      inFrontmatter = true;
      return;
    }
    if (inFrontmatter) {
      if (line === '---' || line === '...') {
        inFrontmatter = false;
      }
      return;
    }
    const fenceMatch = FENCE_OPEN.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.length && line.trim() === fenceMatch[1]) {
        fence = null;
      }
      return;
    }
    if (fenceMatch) {
      fence = { char: fenceMatch[1][0], length: fenceMatch[1].length };
      return;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const title = (heading[2] ?? '').replace(/(?:^|[ \t]+)#+[ \t]*$/, '').trim();
      headings.push({ level: heading[1].length, title, start });
    }
  });

  const sections: OutlineSection[] = [];
  const ancestors: OutlineSection[] = [];
  const keyCounts = new Map<string, number>();
  headings.forEach((heading, i) => {
    while (ancestors.length > 0 && ancestors[ancestors.length - 1].level >= heading.level) {
      ancestors.pop();
    }
    const path = [...ancestors.map((a) => a.title), heading.title];
    const baseKey = path.join(' > ');
    const count = (keyCounts.get(baseKey) ?? 0) + 1;
    keyCounts.set(baseKey, count);
    let end = content.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j].level <= heading.level) {
        end = headings[j].start;
        break;
      }
    }
    const section: OutlineSection = {
      index: i + 1,
      level: heading.level,
      title: heading.title,
      path,
      key: count > 1 ? `${baseKey} #${count}` : baseKey,
      start: heading.start,
      ownEnd: i + 1 < headings.length ? headings[i + 1].start : content.length,
      end,
    };
    sections.push(section);
    ancestors.push(section);
  });

  return { length: content.length, preambleEnd: headings.length > 0 ? headings[0].start : content.length, sections };
}

/**
 * Splits a note into blocks: the preamble and the own text of every section.
 *
 * @param outline - Outline of the note.
 * @returns Blocks in document order, covering every character exactly once.
 */
export function outlineBlocks(outline: NoteOutline): OutlineBlock[] {
  const blocks: OutlineBlock[] = [];
  if (outline.preambleEnd > 0) {
    blocks.push({ key: PREAMBLE_KEY, start: 0, end: outline.preambleEnd, section: null });
  }
  for (const section of outline.sections) {
    blocks.push({ key: section.key, start: section.start, end: section.ownEnd, section });
  }
  return blocks;
}

/**
 * Tells whether a note is long enough to be read section by section.
 *
 * @param outline - Outline of the note.
 * @param threshold - Length in characters above which notes are read by section; 0 turns it off.
 * @returns `true` when the note is longer than the threshold and has at least two headings.
 */
export function readsBySection(outline: NoteOutline, threshold: number): boolean {
  return threshold > 0 && outline.length > threshold && outline.sections.length >= 2;
}

/**
 * Finds the section whose own text contains an offset, i.e. the closest heading before it.
 *
 * @param outline - Outline of the note.
 * @param offset - Character offset in the note.
 * @returns The section, or `null` for text before the first heading.
 */
export function sectionAt(outline: NoteOutline, offset: number): OutlineSection | null {
  let found: OutlineSection | null = null;
  for (const section of outline.sections) {
    if (section.start > offset) {
      break;
    }
    found = section;
  }
  return found;
}

/** Result of {@link findSection}. */
export type SectionMatch = { ok: true; section: OutlineSection } | { ok: false; candidates: OutlineSection[] };

/**
 * Resolves what the agent wrote to address a section: its number from the
 * outline ("3", "#3"), its heading text ("Method", "## Method") or a heading
 * path ("Results > Method") for repeated titles. Exact titles win over
 * partial ones.
 *
 * @param outline - Outline of the note.
 * @param query - Section number or heading text.
 * @returns The section, or the candidates when the query is ambiguous (empty when nothing matched).
 */
export function findSection(outline: NoteOutline, query: string): SectionMatch {
  const raw = query.trim();
  const numeric = /^(?:§|#|s|section\s*)?(\d+)\.?$/i.exec(raw);
  if (numeric) {
    const section = outline.sections[Number(numeric[1]) - 1];
    return section ? { ok: true, section } : { ok: false, candidates: [] };
  }
  const wanted = raw
    .split(/\s+>\s+/)
    .map(normalizeTitle)
    .filter((part) => part.length > 0);
  if (wanted.length === 0) {
    return { ok: false, candidates: [] };
  }
  for (const exact of [true, false]) {
    const found = outline.sections.filter((section) => {
      const path = section.path.map(normalizeTitle);
      if (wanted.length > path.length) {
        return false;
      }
      const tail = path.slice(path.length - wanted.length);
      return tail.every((part, i) => (i < wanted.length - 1 || exact ? part === wanted[i] : part.includes(wanted[i])));
    });
    if (found.length === 1) {
      return { ok: true, section: found[0] };
    }
    if (found.length > 1) {
      return { ok: false, candidates: found };
    }
  }
  return { ok: false, candidates: [] };
}

/**
 * Normalizes a heading for comparison: no leading hashes, no Markdown
 * emphasis, link text instead of link syntax, lower case, single spaces.
 *
 * @param title - Heading text as written in the note or by the agent.
 * @returns Comparable form.
 */
export function normalizeTitle(title: string): string {
  return title
    .replace(/^\s*#+\s*/, '')
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, '$2')
    .replace(/\[\[([^\]]*)\]\]/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~=]/g, '')
    .replace(/[“”„«»]/g, '"')
    .replace(/[‘’‚]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * Formats a character count compactly, e.g. `640` or `12.4k`.
 *
 * @param chars - Number of characters.
 * @returns Short text.
 */
export function formatChars(chars: number): string {
  return chars < 1000 ? String(chars) : `${(chars / 1000).toFixed(chars < 100_000 ? 1 : 0)}k`;
}

/**
 * Renders the outline as numbered lines for the model, one heading per line
 * with the size of the section including its sub-sections. Very long
 * outlines keep the upper levels and say how many deeper headings were left out.
 *
 * @param outline - Outline of the note.
 * @param content - Note text (to tell whether the preamble holds more than whitespace).
 * @param maxEntries - Maximum number of heading lines.
 * @returns Lines without a trailing newline.
 */
export function formatOutline(outline: NoteOutline, content: string, maxEntries = 150): string[] {
  const lines: string[] = [];
  if (outline.preambleEnd > 0 && content.slice(0, outline.preambleEnd).trim()) {
    lines.push(`0. ${PREAMBLE_KEY} (${formatChars(outline.preambleEnd)} chars)`);
  }
  let shown = outline.sections;
  if (shown.length > maxEntries) {
    let level = 6;
    while (level > 1 && outline.sections.filter((s) => s.level <= level).length > maxEntries) {
      level--;
    }
    shown = outline.sections.filter((s) => s.level <= level).slice(0, maxEntries);
  }
  for (const section of shown) {
    lines.push(`${section.index}. ${'#'.repeat(section.level)} ${escapeBlockEnds(section.title) || '(untitled)'} (${formatChars(section.end - section.start)} chars)`);
  }
  const omitted = outline.sections.length - shown.length;
  if (omitted > 0) {
    lines.push(`(${omitted} deeper headings not listed; reading a section shows its sub-headings.)`);
  }
  return lines;
}

/**
 * Hash of the heading structure (levels and titles, not sizes), used to send
 * the outline again only when the structure changed.
 *
 * @param outline - Outline of the note.
 * @returns Short hash.
 */
export function outlineSignature(outline: NoteOutline): string {
  return contentHash(outline.sections.map((s) => `${s.level} ${s.title}`).join('\n'));
}

/**
 * What the agent has seen of one note. Stored per path in the session.
 * `ranges` refer to the version with hash `hash`; `blocks` remember the text
 * hash of every block the agent read completely, so blocks it knows stay
 * known after unrelated parts of the note changed.
 */
export interface CoverageRecord {
  /** Content hash of the version `ranges` refer to. */
  hash: string;
  /** Merged character ranges the agent has seen in that version. */
  ranges: Array<[number, number]>;
  /** Text hash per block key, recorded when the agent had read the whole block. */
  blocks: Record<string, string>;
  /** {@link outlineSignature} of the outline the agent was last shown, if any. */
  outline?: string;
}

/**
 * Merges overlapping or touching ranges.
 *
 * @param ranges - Ranges as `[start, end)` pairs.
 * @returns Sorted, disjoint ranges.
 */
export function mergeRanges(ranges: ReadonlyArray<readonly [number, number]>): Array<[number, number]> {
  const sorted = ranges.filter(([start, end]) => end > start).map(([start, end]): [number, number] => [start, end]);
  sorted.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const range of sorted) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last[1]) {
      last[1] = Math.max(last[1], range[1]);
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function overlap(ranges: ReadonlyArray<readonly [number, number]>, start: number, end: number): number {
  let total = 0;
  for (const [from, to] of ranges) {
    total += Math.max(0, Math.min(to, end) - Math.max(from, start));
  }
  return total;
}

/**
 * Records that the agent saw the characters `[from, to)` of the note.
 *
 * @param record - Previous record, if any (not modified).
 * @param content - Current note text.
 * @param outline - Outline of `content`.
 * @param from - Start of the part shown to the agent.
 * @param to - End of that part (exclusive).
 * @returns The updated record.
 */
export function recordRead(record: CoverageRecord | undefined, content: string, outline: NoteOutline, from: number, to: number): CoverageRecord {
  const hash = contentHash(content);
  const previous = record && record.hash === hash ? record.ranges : [];
  const ranges = mergeRanges([...previous, [Math.max(0, from), Math.min(content.length, to)]]);
  const blocks = { ...(record?.blocks ?? {}) };
  for (const block of outlineBlocks(outline)) {
    if (overlap(ranges, block.start, block.end) === block.end - block.start) {
      blocks[block.key] = contentHash(content.slice(block.start, block.end));
    }
  }
  return { hash, ranges, blocks, outline: record?.outline };
}

/**
 * Keeps blocks known after the agent itself changed the note: every block
 * that was known before the edit and still exists afterwards is known in its
 * new form, since the agent wrote the difference.
 *
 * @param record - Record before the edit.
 * @param before - Note text before the edit.
 * @param after - Note text after the edit.
 * @returns The updated record.
 */
export function carryOverEdit(record: CoverageRecord, before: string, after: string): CoverageRecord {
  const known = new Set<string>();
  for (const block of outlineBlocks(parseOutline(before))) {
    if (record.blocks[block.key] === contentHash(before.slice(block.start, block.end))) {
      known.add(block.key);
    }
  }
  const blocks = { ...record.blocks };
  for (const block of outlineBlocks(parseOutline(after))) {
    if (known.has(block.key)) {
      blocks[block.key] = contentHash(after.slice(block.start, block.end));
    }
  }
  return { hash: contentHash(after), ranges: [], blocks, outline: record.outline };
}

/** How much of the current version of a note the agent knows. */
export interface CoverageSummary {
  /** Length of the note. */
  total: number;
  /** Characters of the current version the agent has seen. */
  readChars: number;
  /** The agent knows the whole current version. */
  complete: boolean;
  /** Sections whose own text the agent knows in its current form. */
  readSections: OutlineSection[];
  /** Titles of sections the agent read before that changed or no longer exist. */
  changed: string[];
  /** Whether the agent has seen anything of this note at all, in any version. */
  seenAny: boolean;
}

/**
 * Compares what the agent has read with the current note.
 *
 * @param record - Coverage record of the note, if any.
 * @param content - Current note text.
 * @param outline - Outline of `content`.
 * @returns Coverage of the current version.
 */
export function summarizeCoverage(record: CoverageRecord | undefined, content: string, outline: NoteOutline): CoverageSummary {
  const ranges = record && record.hash === contentHash(content) ? record.ranges : [];
  const stored = record?.blocks ?? {};
  const blocks = outlineBlocks(outline);
  let readChars = 0;
  let complete = true;
  const readSections: OutlineSection[] = [];
  const changed: string[] = [];
  for (const block of blocks) {
    const text = content.slice(block.start, block.end);
    const known = stored[block.key] === contentHash(text) || !text.trim();
    if (known) {
      readChars += block.end - block.start;
      if (block.section) {
        readSections.push(block.section);
      }
      continue;
    }
    complete = false;
    readChars += overlap(ranges, block.start, block.end);
    if (stored[block.key] !== undefined) {
      changed.push(block.section ? block.section.title || '(untitled)' : PREAMBLE_KEY);
    }
  }
  const current = new Set(blocks.map((block) => block.key));
  for (const key of Object.keys(stored)) {
    if (!current.has(key)) {
      changed.push(key === PREAMBLE_KEY ? key : titleFromKey(key));
    }
  }
  return {
    total: content.length,
    readChars: Math.min(readChars, content.length),
    complete,
    readSections,
    changed,
    seenAny: record !== undefined && (record.ranges.length > 0 || Object.keys(record.blocks).length > 0),
  };
}

function titleFromKey(key: string): string {
  const last = key.split(' > ').pop() ?? key;
  return last.replace(/ #\d+$/, '') || '(untitled)';
}
