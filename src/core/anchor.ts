import DiffMatchPatch from 'diff-match-patch';
import { ANCHOR_CONTEXT, type TextAnchor } from '../types';

/** A located range inside a document. */
export interface ResolvedRange {
  /** Start offset (inclusive). */
  from: number;
  /** End offset (exclusive). */
  to: number;
  /** Confidence between 0 and 1. */
  score: number;
}

// Bitap in diff-match-patch only supports patterns up to this length.
const MAX_BITS = 32;
const MAX_EXACT_CANDIDATES = 2000;
const MIN_FUZZY_SIMILARITY = 0.6;
const MIN_CONTEXT_SIMILARITY = 0.3;

let sharedDmp: DiffMatchPatch | null = null;

function dmp(): DiffMatchPatch {
  if (!sharedDmp) {
    sharedDmp = new DiffMatchPatch();
    sharedDmp.Diff_Timeout = 0.2;
    sharedDmp.Match_Threshold = 0.4;
  }
  return sharedDmp;
}

/**
 * Creates an anchor for the range `[from, to)` of `doc`, capturing the quoted
 * text and its surrounding context so it can be found again later.
 *
 * @param doc - Full document text.
 * @param from - Start offset, clamped into the document.
 * @param to - End offset, clamped into the document and to be at least `from`.
 * @returns A self-contained anchor.
 */
export function createAnchor(doc: string, from: number, to: number): TextAnchor {
  const start = clamp(from, 0, doc.length);
  const end = clamp(Math.max(to, start), 0, doc.length);
  return {
    exact: doc.slice(start, end),
    prefix: doc.slice(Math.max(0, start - ANCHOR_CONTEXT), start),
    suffix: doc.slice(end, end + ANCHOR_CONTEXT),
    start,
    end,
  };
}

/**
 * Finds an anchored passage in a (possibly changed) document.
 *
 * Strategy, from most to least reliable:
 * 1. every exact occurrence of the quote, ranked by matching context and distance to the old position;
 * 2. fuzzy search for the quote's head and tail (Bitap), accepted only if the found span is similar enough;
 * 3. the surrounding context, if the passage itself was rewritten but its neighbours still exist.
 *
 * @param doc - Current document text.
 * @param anchor - The stored anchor.
 * @returns The best matching range, or `null` if the passage cannot be located with confidence.
 */
export function resolveAnchor(doc: string, anchor: TextAnchor): ResolvedRange | null {
  if (anchor.exact.length === 0) {
    return resolvePoint(doc, anchor);
  }
  const exact = resolveExact(doc, anchor);
  if (exact) {
    return exact;
  }
  const fuzzy = resolveFuzzy(doc, anchor);
  if (fuzzy) {
    return fuzzy;
  }
  return resolveByContext(doc, anchor);
}

/** Context characters that must match on each side at the last known position. */
const STRICT_CONTEXT_AT_POSITION = 8;
/** Context characters that must match on each side anywhere else. */
const STRICT_CONTEXT_ELSEWHERE = 16;

/**
 * Finds the place for a write (accepting a suggestion, reverting a change)
 * without guessing. Unlike {@link resolveAnchor}, which may place a highlight
 * approximately, this only returns a range that contains exactly `expected`
 * and is confirmed by its surroundings:
 * 1. the last known position, if `expected` is there and the neighbouring
 *    text matches the stored context on both sides (at least 8 characters);
 * 2. otherwise the only occurrence of `expected` whose neighbouring text
 *    matches the stored context on both sides (at least 16 characters).
 * A side without stored context (the passage was at the start or end of the
 * note) must still be at the start or end. Anything else returns `null`, so
 * the caller marks the annotation as outdated instead of changing text
 * somewhere else.
 *
 * @param doc - Current document text.
 * @param anchor - The stored anchor (its context and last known position are used).
 * @param expected - Text that must be at the returned range.
 * @returns The range, or `null` if it cannot be confirmed.
 */
export function locateStrict(doc: string, anchor: TextAnchor, expected: string): { from: number; to: number } | null {
  const len = expected.length;
  const fits = (from: number, required: number): boolean => {
    const to = from + len;
    if (from < 0 || to > doc.length || doc.slice(from, to) !== expected) {
      return false;
    }
    const before = commonSuffixLength(doc.slice(Math.max(0, from - anchor.prefix.length), from), anchor.prefix);
    const after = commonPrefixLength(doc.slice(to, to + anchor.suffix.length), anchor.suffix);
    const beforeOk = anchor.prefix.length === 0 ? from === 0 : before >= Math.min(required, anchor.prefix.length);
    const afterOk = anchor.suffix.length === 0 ? to === doc.length : after >= Math.min(required, anchor.suffix.length);
    return beforeOk && afterOk;
  };
  if (fits(anchor.start, STRICT_CONTEXT_AT_POSITION)) {
    return { from: anchor.start, to: anchor.start + len };
  }
  // Widened on purpose: `consider` assigns it from a closure, which TypeScript's narrowing does not see.
  let found = null as number | null;
  const consider = (from: number): boolean => {
    if (!fits(from, STRICT_CONTEXT_ELSEWHERE)) {
      return true;
    }
    if (found !== null) {
      found = -1;
      return false;
    }
    found = from;
    return true;
  };
  if (len > 0) {
    let index = doc.indexOf(expected);
    let count = 0;
    while (index !== -1 && count < MAX_EXACT_CANDIDATES && consider(index)) {
      count++;
      index = doc.indexOf(expected, index + 1);
    }
  } else {
    // An insertion point: look where the stored context meets.
    const probe = anchor.prefix.slice(-STRICT_CONTEXT_ELSEWHERE);
    let index = probe.length > 0 ? doc.indexOf(probe) : 0;
    let count = 0;
    while (index !== -1 && count < MAX_EXACT_CANDIDATES && consider(index + probe.length)) {
      count++;
      index = probe.length > 0 ? doc.indexOf(probe, index + 1) : -1;
    }
  }
  return found === null || found === -1 ? null : { from: found, to: found + len };
}

/**
 * Follows a range through a write: shifts it when the replacements lie before
 * it, keeps it when they lie after it.
 *
 * @param from - Start of the range in the text before the write.
 * @param to - End of the range in the text before the write.
 * @param hunks - The write's replacements, with offsets into the text before it.
 * @returns The range in the text after the write, or `null` if a replacement overlaps it.
 */
export function mapRangeThroughHunks(from: number, to: number, hunks: ReadonlyArray<{ from: number; to: number; newText: string }>): { from: number; to: number } | null {
  let shift = 0;
  for (const hunk of hunks) {
    if (hunk.to <= from) {
      // Before the range or ending where it starts (an insertion at its start goes before it).
      shift += hunk.newText.length - (hunk.to - hunk.from);
    } else if (hunk.from < to) {
      return null;
    }
  }
  return { from: from + shift, to: to + shift };
}

function resolveExact(doc: string, anchor: TextAnchor): ResolvedRange | null {
  const len = anchor.exact.length;
  let best: ResolvedRange | null = null;
  let index = doc.indexOf(anchor.exact);
  let count = 0;
  while (index !== -1 && count < MAX_EXACT_CANDIDATES) {
    const context = contextScore(doc, index, index + len, anchor);
    const proximity = 1 - Math.min(1, Math.abs(index - anchor.start) / Math.max(1, doc.length));
    const score = 0.7 * context + 0.3 * proximity;
    if (!best || score > best.score) {
      best = { from: index, to: index + len, score };
    }
    count++;
    index = doc.indexOf(anchor.exact, index + 1);
  }
  if (!best) {
    return null;
  }
  // A very short quote that occurs many times is only trusted if its context matches.
  if (count > 1 && len < 4 && contextScore(doc, best.from, best.to, anchor) < 0.3) {
    return null;
  }
  return best;
}

function resolveFuzzy(doc: string, anchor: TextAnchor): ResolvedRange | null {
  const exact = anchor.exact;
  const engine = dmp();
  engine.Match_Distance = Math.max(1000, doc.length);
  const head = exact.slice(0, MAX_BITS);
  const tail = exact.slice(-MAX_BITS);

  const candidates: Array<{ from: number; to: number }> = [];
  const headAt = safeMatch(doc, head, anchor.start);
  if (headAt !== -1) {
    if (exact.length <= MAX_BITS) {
      candidates.push({ from: headAt, to: Math.min(doc.length, headAt + exact.length) });
    } else {
      const tailAt = safeMatch(doc, tail, headAt + exact.length - tail.length);
      if (tailAt !== -1 && tailAt + tail.length > headAt) {
        candidates.push({ from: headAt, to: tailAt + tail.length });
      }
      candidates.push({ from: headAt, to: Math.min(doc.length, headAt + exact.length) });
    }
  }
  if (exact.length > MAX_BITS) {
    const tailAt = safeMatch(doc, tail, anchor.end - tail.length);
    if (tailAt !== -1) {
      const to = tailAt + tail.length;
      candidates.push({ from: Math.max(0, to - exact.length), to });
    }
  }

  let best: ResolvedRange | null = null;
  for (const candidate of candidates) {
    const span = candidate.to - candidate.from;
    if (span <= 0 || span > exact.length * 1.6 + 16 || span < exact.length * 0.5) {
      continue;
    }
    const similarityScore = similarity(doc.slice(candidate.from, candidate.to), exact);
    if (similarityScore < MIN_FUZZY_SIMILARITY) {
      continue;
    }
    const score = 0.6 * similarityScore + 0.4 * contextScore(doc, candidate.from, candidate.to, anchor);
    if (!best || score > best.score) {
      best = { ...candidate, score: score * 0.9 };
    }
  }
  return best;
}

function resolveByContext(doc: string, anchor: TextAnchor): ResolvedRange | null {
  const prefixTail = anchor.prefix.slice(-MAX_BITS);
  const suffixHead = anchor.suffix.slice(0, MAX_BITS);
  if (prefixTail.length < 8 || suffixHead.length < 8) {
    return null;
  }
  const engine = dmp();
  engine.Match_Distance = Math.max(1000, doc.length);
  const prefixAt = safeMatch(doc, prefixTail, anchor.start - prefixTail.length);
  if (prefixAt === -1) {
    return null;
  }
  const from = prefixAt + prefixTail.length;
  const suffixAt = safeMatch(doc, suffixHead, from + anchor.exact.length);
  if (suffixAt === -1 || suffixAt < from) {
    return null;
  }
  const span = suffixAt - from;
  if (span > anchor.exact.length * 3 + 200) {
    return null;
  }
  const similarityScore = similarity(doc.slice(from, suffixAt), anchor.exact);
  if (similarityScore < MIN_CONTEXT_SIMILARITY) {
    return null;
  }
  return { from, to: suffixAt, score: 0.5 * similarityScore };
}

function resolvePoint(doc: string, anchor: TextAnchor): ResolvedRange | null {
  const engine = dmp();
  engine.Match_Distance = Math.max(1000, doc.length);
  const prefixTail = anchor.prefix.slice(-MAX_BITS);
  const suffixHead = anchor.suffix.slice(0, MAX_BITS);
  if (prefixTail.length === 0 && suffixHead.length === 0) {
    const pos = clamp(anchor.start, 0, doc.length);
    return { from: pos, to: pos, score: 0.2 };
  }
  if (prefixTail.length > 0) {
    const at = safeMatch(doc, prefixTail, anchor.start - prefixTail.length);
    if (at !== -1) {
      const pos = at + prefixTail.length;
      return { from: pos, to: pos, score: 0.7 };
    }
  }
  if (suffixHead.length > 0) {
    const at = safeMatch(doc, suffixHead, anchor.start);
    if (at !== -1) {
      return { from: at, to: at, score: 0.6 };
    }
  }
  return null;
}

/**
 * Scores how well the text around `[from, to)` matches the anchor's stored
 * prefix and suffix.
 *
 * @param doc - Current document text.
 * @param from - Candidate start.
 * @param to - Candidate end.
 * @param anchor - The stored anchor.
 * @returns 1 for a perfect context match, 0 for none; 1 if the anchor has no context at all.
 */
export function contextScore(doc: string, from: number, to: number, anchor: TextAnchor): number {
  const total = anchor.prefix.length + anchor.suffix.length;
  if (total === 0) {
    return 1;
  }
  const before = doc.slice(Math.max(0, from - anchor.prefix.length), from);
  const after = doc.slice(to, to + anchor.suffix.length);
  return (commonSuffixLength(before, anchor.prefix) + commonPrefixLength(after, anchor.suffix)) / total;
}

/**
 * Normalized Levenshtein similarity of two strings.
 *
 * @param a - First string.
 * @param b - Second string.
 * @returns 1 for identical strings, 0 for completely different ones.
 */
export function similarity(a: string, b: string): number {
  if (a === b) {
    return 1;
  }
  const longest = Math.max(a.length, b.length);
  if (longest === 0) {
    return 1;
  }
  const engine = dmp();
  const diffs = engine.diff_main(a, b);
  return 1 - engine.diff_levenshtein(diffs) / longest;
}

function safeMatch(doc: string, pattern: string, loc: number): number {
  if (pattern.length === 0 || pattern.length > MAX_BITS || doc.length === 0) {
    return -1;
  }
  try {
    return dmp().match_main(doc, pattern, clamp(loc, 0, doc.length));
  } catch {
    return -1;
  }
}

function commonPrefixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  return i;
}

function commonSuffixLength(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) {
    i++;
  }
  return i;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}
