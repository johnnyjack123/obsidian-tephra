/**
 * Text search inside one note, like Ctrl+F: lets the agent find where a term
 * occurs without reading the whole note. No Obsidian dependency, so it can be
 * unit tested.
 */
import { sectionAt, type NoteOutline, type OutlineSection } from './outline';

/** Most alternatives (separated by `|`) one query may contain. */
export const MAX_SEARCH_TERMS = 8;

/** Most places one search returns; further matches are only counted. */
export const MAX_SEARCH_PLACES = 25;

/** Characters of context shown on each side of a match, within its line. */
const EXCERPT_CONTEXT = 90;

/** How far an excerpt boundary may move to avoid cutting a word in half. */
const WORD_SNAP = 20;

/** Longest term that is searched; longer ones are cut. */
const MAX_TERM_CHARS = 200;

/** One place in the note where the query matched, with the text around it. */
export interface SearchPlace {
  /** Start of the excerpt in the note. */
  from: number;
  /** End of the excerpt (exclusive). */
  to: number;
  /** The excerpt on one line, with `…` where it was shortened. */
  text: string;
  /** Start of the first match in this excerpt. */
  matchStart: number;
  /** End of the first match in this excerpt. */
  matchEnd: number;
  /** Number of matches inside this excerpt. */
  matches: number;
  /** Section the match is in, `null` for text before the first heading. */
  section: OutlineSection | null;
}

/** Result of {@link searchNote}. */
export interface NoteSearch {
  /** Matches in the whole note. */
  total: number;
  /** Places in document order, at most the requested number. */
  places: SearchPlace[];
  /** Matches inside the returned places; less than `total` when places were left out. */
  shown: number;
}

/**
 * Turns what the agent typed into a regular expression: alternatives
 * separated by `|`, each taken literally, case-insensitive, with any run of
 * whitespace matching any other run (so line breaks inside a phrase match).
 *
 * @param query - Search text, e.g. `learning rate|Lernrate`.
 * @returns A global regular expression, or `null` when the query holds no term.
 */
export function searchPattern(query: string): RegExp | null {
  const terms = query
    .split('|')
    .map((term) => term.trim().slice(0, MAX_TERM_CHARS).trim())
    .filter((term) => term.length > 0)
    .slice(0, MAX_SEARCH_TERMS);
  if (terms.length === 0) {
    return null;
  }
  const sources = terms.map((term) => term.split(/\s+/).map(escapeRegExp).join('\\s+'));
  return new RegExp(sources.join('|'), 'giu');
}

/**
 * Finds every occurrence of a query in a note. Matches that are close
 * together on one line share an excerpt, so a term repeated within a
 * paragraph costs one entry.
 *
 * @param content - Note text.
 * @param outline - Outline of `content`, to name the section of each match.
 * @param query - Search text, see {@link searchPattern}.
 * @param maxPlaces - Most places to return.
 * @returns The places and the total number of matches, or `null` when the query holds no term.
 */
export function searchNote(content: string, outline: NoteOutline, query: string, maxPlaces = MAX_SEARCH_PLACES): NoteSearch | null {
  const pattern = searchPattern(query);
  if (!pattern) {
    return null;
  }
  const places: SearchPlace[] = [];
  let total = 0;
  let shown = 0;
  for (const match of content.matchAll(pattern)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (end === start) {
      continue;
    }
    total++;
    const last = places[places.length - 1];
    if (last && end <= last.to) {
      last.matches++;
      shown++;
      continue;
    }
    if (places.length < maxPlaces) {
      places.push(placeAt(content, outline, start, end, last?.to ?? 0));
      shown++;
    }
  }
  return { total, places, shown };
}

/**
 * Builds the excerpt around one match: its line, cut to some context on each
 * side at word boundaries, starting no earlier than `notBefore` so excerpts
 * never overlap.
 */
function placeAt(content: string, outline: NoteOutline, start: number, end: number, notBefore: number): SearchPlace {
  const lineStart = content.lastIndexOf('\n', start - 1) + 1;
  const newline = content.indexOf('\n', end);
  const lineEnd = newline === -1 ? content.length : newline;
  let from = Math.max(lineStart, Math.min(notBefore, start), start - EXCERPT_CONTEXT);
  let to = Math.min(lineEnd, end + EXCERPT_CONTEXT);
  if (from > lineStart) {
    const space = content.indexOf(' ', from);
    if (space !== -1 && space < start && space - from <= WORD_SNAP) {
      from = space + 1;
    }
  }
  if (to < lineEnd) {
    const space = content.lastIndexOf(' ', to);
    if (space >= end && to - space <= WORD_SNAP) {
      to = space;
    }
  }
  const body = content.slice(from, to).replace(/\s+/g, ' ').trim();
  const text = `${from > lineStart ? '…' : ''}${body}${to < lineEnd ? '…' : ''}`;
  return { from, to, text, matchStart: start, matchEnd: end, matches: 1, section: sectionAt(outline, start) };
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
