import DiffMatchPatch from 'diff-match-patch';

/** One changed passage between an old and a new text. */
export interface WordChange {
  /** Start of the replaced passage in the old text. */
  from: number;
  /** End of the replaced passage in the old text; equal to `from` for an insertion. */
  to: number;
  /** Start of the passage that replaces it in the new text. */
  newFrom: number;
  /** End of that passage; equal to `newFrom` for a removal. */
  newTo: number;
}

/** One run of changed lines between an old and a new text, in line indices (0 for the first line). */
export interface LineChange {
  /** First replaced line of the old text. */
  from: number;
  /** Line after the last replaced one; equal to `from` when lines are only added, before line `from`. */
  to: number;
  /** First line of the new text that replaces them. */
  newFrom: number;
  /** Line after the last new one; equal to `newFrom` when lines are only removed. */
  newTo: number;
}

/**
 * Splits text into the units a change is shown in: words, runs of spaces,
 * single line breaks and single other characters. Formulas, code spans,
 * links and HTML tags stay whole, so a change inside one replaces all of it
 * instead of leaving half a formula unrendered.
 * Each of those has a length limit, so that a long run of `[` or `<` costs
 * a bounded scan per character instead of one to the end of the line;
 * a longer one is split into smaller units, which only shows coarser marks.
 */
const TOKEN = /\$\$[^]{0,2000}?\$\$|\$[^$\n]{1,500}\$|(`{1,16})[^`\n]{0,500}?\1|!?\[\[[^\]\n]{0,500}\]\]|!?\[[^\]\n]{0,500}\]\([^)\n]{0,1000}\)|<[^>\n]{0,500}>|\n|[^\S\n]+|[\p{L}\p{N}_]+|[^]/gu;

/** Above this many characters the passage is shown as one change; the diff would cost too much while typing. */
const MAX_DIFF_CHARS = 20_000;

/** The same limit for comparing lines, which are far fewer units than words. */
const MAX_LINE_DIFF_CHARS = 100_000;

/** Lines compared at most: on many similar lines the diff takes longer than its timeout bounds. */
const MAX_DIFF_LINES = 5_000;

/** Above this many changes the passage is shown as one, which reads better than scattered fragments. */
const MAX_CHANGES = 40;

/** Each distinct token becomes one character for the diff; this stays below the surrogate range. */
const MAX_TOKENS = 0xd7ff;

/**
 * Characters the cache may hold; enough for every suggestion visible at once,
 * since dropping one that is still shown would recompute it on each keystroke.
 */
const CACHE_CHARS = 4_000_000;
/** Most recently used last. */
const cache = new Map<string, WordChange[]>();
let cachedChars = 0;

let diffEngine: DiffMatchPatch | null = null;

function engine(): DiffMatchPatch {
  if (!diffEngine) {
    diffEngine = new DiffMatchPatch();
    // Decorations are rebuilt on every cursor move: a slow diff ends early with a coarser result.
    diffEngine.Diff_Timeout = 0.1;
  }
  return diffEngine;
}

function whole(before: string, after: string): WordChange[] {
  return [{ from: 0, to: before.length, newFrom: 0, newTo: after.length }];
}

const size = (change: WordChange): number => Math.max(change.to - change.from, change.newTo - change.newFrom);

/**
 * Joins changes separated by a little unchanged text on the same line (a
 * space, a comma, one short word), so a rewritten phrase reads as one change
 * instead of fragments. Changes on different lines stay apart.
 */
function joinFragments(changes: WordChange[], before: string): WordChange[] {
  const joined: WordChange[] = [];
  for (const change of changes) {
    const previous = joined[joined.length - 1];
    const gap = previous ? before.slice(previous.to, change.from) : '';
    if (previous && !gap.includes('\n') && (gap.trim() === '' || gap.length <= Math.min(size(previous), size(change)))) {
      joined[joined.length - 1] = { from: previous.from, to: change.to, newFrom: previous.newFrom, newTo: change.newTo };
    } else {
      joined.push(change);
    }
  }
  return joined;
}

/**
 * Moves inserted lines in front of the line break above them ("\nnew" at the
 * end of the line before instead of "new\n- " in the middle of the next), so
 * the new text follows the old line instead of standing before a list
 * marker or heading sign. Text that is the same before and after the
 * insertion can be counted on either side, so the result is the same.
 */
function slideInsertedLines(changes: WordChange[], before: string, after: string): WordChange[] {
  return changes.map((change, index) => {
    if (change.from !== change.to) {
      return change;
    }
    // The unchanged text between the previous change and this one is the same in both texts.
    const limit = Math.min(change.newTo - change.newFrom, change.from - (index > 0 ? changes[index - 1].to : 0));
    for (let shift = 1; shift <= limit; shift++) {
      // Shifting by one more character works while the inserted text ends with the text it moves across.
      if (after[change.newTo - shift] !== before[change.from - shift]) {
        break;
      }
      if (before[change.from - shift] === '\n') {
        return { from: change.from - shift, to: change.to - shift, newFrom: change.newFrom - shift, newTo: change.newTo - shift };
      }
    }
    return change;
  });
}

/**
 * Gives each distinct unit (a token or a line) one character, so that the
 * diff compares whole units instead of single characters.
 *
 * @returns Both sequences encoded, or `null` when they hold more distinct units than there are characters for them.
 */
function encodeUnits(oldUnits: readonly string[], newUnits: readonly string[]): [string, string] | null {
  const ids = new Map<string, string>();
  const encode = (units: readonly string[]): string | null => {
    let encoded = '';
    for (const unit of units) {
      let id = ids.get(unit);
      if (id === undefined) {
        if (ids.size >= MAX_TOKENS) {
          return null;
        }
        id = String.fromCharCode(ids.size + 1);
        ids.set(unit, id);
      }
      encoded += id;
    }
    return encoded;
  };
  const oldCodes = encode(oldUnits);
  const newCodes = oldCodes === null ? null : encode(newUnits);
  return oldCodes === null || newCodes === null ? null : [oldCodes, newCodes];
}

function diffTokens(before: string, after: string): WordChange[] {
  const oldTokens = before.match(TOKEN) ?? [];
  const newTokens = after.match(TOKEN) ?? [];
  const codes = encodeUnits(oldTokens, newTokens);
  if (!codes) {
    return whole(before, after);
  }
  const diffs = engine().diff_main(codes[0], codes[1], false);

  const changes: WordChange[] = [];
  let oldToken = 0;
  let newToken = 0;
  let oldPos = 0;
  let newPos = 0;
  let open: WordChange | null = null;
  for (const [op, codes] of diffs) {
    if (op === DiffMatchPatch.DIFF_EQUAL) {
      if (open) {
        changes.push(open);
        open = null;
      }
      for (let i = 0; i < codes.length; i++) {
        oldPos += oldTokens[oldToken++].length;
        newPos += newTokens[newToken++].length;
      }
      continue;
    }
    open ??= { from: oldPos, to: oldPos, newFrom: newPos, newTo: newPos };
    for (let i = 0; i < codes.length; i++) {
      if (op === DiffMatchPatch.DIFF_DELETE) {
        oldPos += oldTokens[oldToken++].length;
        open.to = oldPos;
      } else {
        newPos += newTokens[newToken++].length;
        open.newTo = newPos;
      }
    }
  }
  if (open) {
    changes.push(open);
  }
  const joined = joinFragments(changes, before);
  if (joined.length > MAX_CHANGES) {
    const first = joined[0];
    const last = joined[joined.length - 1];
    return [{ from: first.from, to: last.to, newFrom: first.newFrom, newTo: last.newTo }];
  }
  return slideInsertedLines(joined, before, after);
}

function diffLines(oldLines: readonly string[], newLines: readonly string[]): LineChange[] | null {
  const codes = encodeUnits(oldLines, newLines);
  if (!codes) {
    return null;
  }
  const changes: LineChange[] = [];
  let oldLine = 0;
  let newLine = 0;
  let open: LineChange | null = null;
  for (const [op, lines] of engine().diff_main(codes[0], codes[1], false)) {
    if (op === DiffMatchPatch.DIFF_EQUAL) {
      if (open) {
        changes.push(open);
        open = null;
      }
      oldLine += lines.length;
      newLine += lines.length;
      continue;
    }
    open ??= { from: oldLine, to: oldLine, newFrom: newLine, newTo: newLine };
    if (op === DiffMatchPatch.DIFF_DELETE) {
      oldLine += lines.length;
      open.to = oldLine;
    } else {
      newLine += lines.length;
      open.newTo = newLine;
    }
  }
  if (open) {
    changes.push(open);
  }
  return changes;
}

/** Returns the cached result for a key, or computes and caches it, dropping the least recently used entries beyond the limit. */
function remembered(key: string, compute: () => WordChange[]): WordChange[] {
  const cached = cache.get(key);
  if (cached) {
    // Moved to the end, so that the entries still in use are the last to go.
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const changes = compute();
  cache.set(key, changes);
  cachedChars += key.length;
  for (const oldest of cache.keys()) {
    if (cachedChars <= CACHE_CHARS) {
      break;
    }
    cache.delete(oldest);
    cachedChars -= oldest.length;
  }
  return changes;
}

/**
 * Finds the passages that really differ between two texts, word by word,
 * so a suggestion or change marks only what it changes and leaves the text
 * it keeps unmarked. Applying every change (old passage replaced by the new
 * one) to `before` always gives exactly `after`: nothing that changes goes
 * unmarked.
 *
 * @param before - The old text.
 * @param after - The new text.
 * @returns The changes in order, none overlapping; empty when both texts are equal.
 */
export function wordChanges(before: string, after: string): WordChange[] {
  if (before === after) {
    return [];
  }
  if (before.length + after.length > MAX_DIFF_CHARS) {
    return whole(before, after);
  }
  return remembered(`${before.length}\u0000${before}\u0000${after}`, () => diffTokens(before, after));
}

/**
 * Finds the lines that really differ between two texts, so that a preview
 * shows only the lines a suggestion changes and leaves the lines it keeps,
 * and text typed next to it since, as they are. Applying every change (old
 * lines replaced by the new ones) to the lines of `before` always gives the
 * lines of `after`.
 *
 * @param before - The old text.
 * @param after - The new text.
 * @returns The runs of changed lines in order, none overlapping; empty when both texts are equal.
 */
export function lineChanges(before: string, after: string): LineChange[] {
  if (before === after) {
    return [];
  }
  const oldLines = before.split('\n');
  const newLines = after.split('\n');
  const all = [{ from: 0, to: oldLines.length, newFrom: 0, newTo: newLines.length }];
  if (before.length + after.length > MAX_LINE_DIFF_CHARS || oldLines.length + newLines.length > MAX_DIFF_LINES) {
    return all;
  }
  // The leading letter keeps these keys apart from those of word changes, which start with a digit.
  return remembered(`L\u0000${before.length}\u0000${before}\u0000${after}`, () => diffLines(oldLines, newLines) ?? all);
}
