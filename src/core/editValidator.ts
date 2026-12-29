import DiffMatchPatch from 'diff-match-patch';
import { describeQuoteFailure, findQuote } from './quote';
import { countHeadings, frontmatterRange, removedLinks } from './text';
import { introducedUrls } from './web';
import { pluginCodeChanged } from './codeBlocks';
import { t } from '../i18n';

/** One replacement as requested by the model. */
export interface EditRequest {
  /** Text to replace; must occur exactly once in the note. */
  oldText: string;
  /** Replacement text. */
  newText: string;
  /** What this one replacement does, shown on its card; without it the card shows the summary of the whole call. */
  explanation?: string;
}

/** User-configurable thresholds above which an edit needs confirmation in the chat. */
export interface GuardSettings {
  /** Share of the note (0–1) that may be deleted without confirmation. */
  maxDeletionRatio: number;
  /** Number of characters that may be deleted without confirmation. */
  maxDeletedChars: number;
  /** Ask before any change inside the YAML frontmatter. */
  confirmFrontmatter: boolean;
  /** Ask before an edit removes links or embeds. */
  confirmLinkRemoval: boolean;
}

/**
 * Limits that cannot be changed in the settings. Requests above them are
 * rejected outright instead of being offered for confirmation.
 */
export const HARD_LIMITS = {
  /** Maximum replacements per call. */
  maxHunks: 25,
  /** Maximum characters of new text per call. */
  maxNewTextChars: 50_000,
} as const;

/** A validated replacement with its exact position in the current note. */
export interface PlannedHunk {
  /** Start offset in the note the plan was made for. */
  from: number;
  /** End offset in the note the plan was made for. */
  to: number;
  /** The exact current text in `[from, to)`. */
  oldText: string;
  /** Replacement text. */
  newText: string;
  /** What this one replacement does, as the model explained it. */
  explanation?: string;
}

/** A reason why an edit needs the user's explicit confirmation. */
export interface RiskFlag {
  /** Machine-readable code. */
  code: 'empties-note' | 'replaces-note' | 'deletion-ratio' | 'deletion-size' | 'frontmatter' | 'links-removed' | 'headings-removed' | ActiveContentCode | BaseScopeCode;
  /** German explanation shown on the confirmation card. */
  message: string;
}

/**
 * Risks of content that acts on its own once Obsidian shows the note: web
 * addresses (which the agent could later fetch or the user could click),
 * images and embeds (loaded automatically), raw HTML, and adding, changing
 * or removing code that plugins run or render (`dataviewjs`, `dataview`,
 * `tasks`, Dataview's inline `=` and `$=`, …).
 */
export type ActiveContentCode = 'adds-urls' | 'adds-embeds' | 'adds-html' | 'plugin-code';

/**
 * Changes to what a base shows, and with it what the agent sees: its filters,
 * formulas or columns (`changes-scope`), or functions that read other notes
 * than the ones it lists (`reads-vault`).
 */
export type BaseScopeCode = 'changes-scope' | 'reads-vault';

/** Size statistics of a planned edit. */
export interface EditStats {
  /** Characters removed (diff-based, not just length difference). */
  removedChars: number;
  /** Characters inserted. */
  insertedChars: number;
  /** Length of the note before the edit. */
  docChars: number;
}

/** Outcome of {@link validateEdits}. */
export type ValidationResult =
  | { ok: false; errors: string[] }
  | { ok: true; hunks: PlannedHunk[]; risks: RiskFlag[]; stats: EditStats; resultText: string };

/** A range that must not be touched, e.g. a pending suggestion. */
export interface BlockedRange {
  /** Start offset. */
  from: number;
  /** End offset. */
  to: number;
  /** Label used in the error message, e.g. `s3`. */
  label: string;
  /** Whether the suggestion belongs to the chat that edits; another chat's may carry the same label. */
  own?: boolean;
}

let diffEngine: DiffMatchPatch | null = null;

function engine(): DiffMatchPatch {
  if (!diffEngine) {
    diffEngine = new DiffMatchPatch();
    diffEngine.Diff_Timeout = 0.5;
  }
  return diffEngine;
}

/**
 * Parses and checks the replacements the model asked for before anything is
 * applied. Every `oldText` must match the current note exactly once (or, with
 * tolerant whitespace matching, map to exactly one range); one edit per call
 * may have an empty `oldText`, which fills an empty note or adds its text at
 * the end of the note in a paragraph of its own. Hunks must not
 * overlap each other or blocked ranges, and hard limits apply. The result also
 * lists every risk that requires a confirmation in the chat, such as emptying
 * the note (the "select all + delete" case), large deletions, frontmatter
 * changes or removed links.
 *
 * @param doc - The current note text.
 * @param edits - Replacements requested by the model.
 * @param guard - Confirmation thresholds.
 * @param blocked - Ranges that must not be edited (pending suggestions).
 * @param isKnownUrl - Tells whether a web address came from elsewhere (search results, the user); new unknown addresses need confirmation.
 * @returns Either English error messages for the model, or the planned hunks with risks.
 */
export function validateEdits(doc: string, edits: EditRequest[], guard: GuardSettings, blocked: BlockedRange[] = [], isKnownUrl: (url: string) => boolean = () => false): ValidationResult {
  const errors: string[] = [];
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, errors: ['edits must contain at least one {old_text, new_text} pair.'] };
  }
  if (edits.length > HARD_LIMITS.maxHunks) {
    return { ok: false, errors: [`Too many edits in one call (${edits.length}). The limit is ${HARD_LIMITS.maxHunks}; split the work.`] };
  }
  const totalNew = edits.reduce((sum, edit) => sum + (typeof edit.newText === 'string' ? edit.newText.length : 0), 0);
  if (totalNew > HARD_LIMITS.maxNewTextChars) {
    return { ok: false, errors: [`New text is too long (${totalNew} characters, limit ${HARD_LIMITS.maxNewTextChars}).`] };
  }

  const hunks: PlannedHunk[] = [];
  let appended = false;
  edits.forEach((edit, index) => {
    const n = index + 1;
    const explained = edit.explanation ? { explanation: edit.explanation } : {};
    if (typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') {
      errors.push(`Edit ${n}: old_text and new_text must both be strings.`);
      return;
    }
    if (edit.oldText.length === 0) {
      // An empty old_text writes into an empty note or adds text at the end of the note.
      if (appended) {
        errors.push(`Edit ${n}: only one edit per call may have an empty old_text. Put all text for the end of the note into that one edit.`);
        return;
      }
      appended = true;
      if (edit.newText.trim().length === 0) {
        errors.push(`Edit ${n}: new_text must contain text when old_text is empty.`);
      } else if (doc.trim().length === 0) {
        hunks.push({ from: 0, to: doc.length, oldText: doc, newText: edit.newText, ...explained });
      } else {
        hunks.push({ from: doc.length, to: doc.length, oldText: '', newText: appendSeparator(doc, edit.newText) + edit.newText, ...explained });
      }
      return;
    }
    const match = findQuote(doc, edit.oldText, { keepParagraphs: true });
    if (!match.ok) {
      errors.push(`Edit ${n}: ${describeQuoteFailure(match, 'old_text')}`);
      return;
    }
    const oldText = doc.slice(match.from, match.to);
    if (oldText === edit.newText) {
      errors.push(`Edit ${n}: new_text is identical to old_text.`);
      return;
    }
    hunks.push({ from: match.from, to: match.to, oldText, newText: edit.newText, ...explained });
  });
  if (errors.length > 0) {
    return { ok: false, errors };
  }

  hunks.sort((a, b) => a.from - b.from);
  for (let i = 1; i < hunks.length; i++) {
    if (hunks[i].from < hunks[i - 1].to) {
      errors.push('Two edits overlap. Merge them into one edit or choose non-overlapping old_text passages.');
      break;
    }
  }
  for (const hunk of hunks) {
    for (const range of blocked) {
      if (rangesTouch(hunk.from, hunk.to, range.from, range.to)) {
        errors.push(
          range.own
            ? `An edit overlaps your pending suggestion ${range.label}. To revise it, pass its label in replaces; otherwise wait until the user accepted or rejected it, or edit a different passage.`
            : `An edit overlaps a pending suggestion of another chat. Wait until the user accepted or rejected it, or edit a different passage.`,
        );
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors: [...new Set(errors)] };
  }

  const resultText = applyHunks(doc, hunks);
  const stats = measure(doc, hunks);
  const risks = [...assessRisks(doc, resultText, hunks, stats, guard), ...activeContentRisks(doc, resultText, isKnownUrl)];
  return { ok: true, hunks, risks, stats, resultText };
}

/**
 * Applies non-overlapping hunks (sorted or not) to a text.
 *
 * @param doc - Original text the hunks were planned against.
 * @param hunks - Replacements with offsets into `doc`.
 * @returns The edited text.
 */
export function applyHunks(doc: string, hunks: PlannedHunk[]): string {
  const sorted = [...hunks].sort((a, b) => b.from - a.from);
  let result = doc;
  for (const hunk of sorted) {
    result = result.slice(0, hunk.from) + hunk.newText + result.slice(hunk.to);
  }
  return result;
}

/**
 * Joins hunks into one that spans whole lines from the first to the last, so
 * they can only be accepted, applied or undone together and show as complete
 * lines. Used for canvases and bases, where one part of an edit alone can
 * leave the file invalid (a card removed without its connections) and each
 * line is a card or a setting.
 *
 * @param doc - The text the hunks were planned against.
 * @param hunks - Non-overlapping hunks planned against `doc`.
 * @returns One hunk with the same result, or no hunk if there were none. It keeps the hunks' explanation only if they all share one.
 */
export function mergeHunks(doc: string, hunks: PlannedHunk[]): PlannedHunk[] {
  if (hunks.length === 0) {
    return hunks;
  }
  const first = Math.min(...hunks.map((hunk) => hunk.from));
  const last = Math.max(...hunks.map((hunk) => hunk.to));
  const from = first > 0 ? doc.lastIndexOf('\n', first - 1) + 1 : 0;
  const lineEnd = doc.indexOf('\n', last);
  const to = lineEnd === -1 ? doc.length : lineEnd;
  const result = applyHunks(doc, hunks);
  const end = to + (result.length - doc.length);
  // Several different explanations would each describe only a part: the summary of the call then describes the whole.
  const explanations = new Set(hunks.map((hunk) => hunk.explanation ?? ''));
  const [explanation] = explanations;
  return [{ from, to, oldText: doc.slice(from, to), newText: result.slice(from, end), ...(explanations.size === 1 && explanation ? { explanation } : {}) }];
}

/** One run of lines in a line diff. */
export interface LineDiffPart {
  /** Whether the lines were kept, removed or added. */
  op: 'same' | 'delete' | 'insert';
  /** The lines, each with its line break except perhaps the last. */
  text: string;
}

/**
 * Compares two texts line by line, for showing a change to a canvas or base
 * (one card per line) without repeating the lines that stayed the same.
 *
 * @param before - Old text.
 * @param after - New text.
 * @returns Runs of kept, removed and added lines in order.
 */
export function lineDiff(before: string, after: string): LineDiffPart[] {
  const dmp = engine();
  const { chars1, chars2, lineArray } = dmp.diff_linesToChars_(before, after);
  const diffs = dmp.diff_main(chars1, chars2, false);
  dmp.diff_charsToLines_(diffs, lineArray);
  return diffs
    .filter(([, text]) => text.length > 0)
    .map(([op, text]) => ({ op: op === DiffMatchPatch.DIFF_DELETE ? 'delete' : op === DiffMatchPatch.DIFF_INSERT ? 'insert' : 'same', text }));
}

/**
 * Computes where each hunk's new text ends up after all hunks were applied.
 *
 * @param hunks - Non-overlapping hunks planned against the same text.
 * @returns For each hunk (in ascending order), the range of its new text in the result.
 */
export function resultRanges(hunks: PlannedHunk[]): Array<{ hunk: PlannedHunk; from: number; to: number }> {
  const sorted = [...hunks].sort((a, b) => a.from - b.from);
  let shift = 0;
  return sorted.map((hunk) => {
    const from = hunk.from + shift;
    const to = from + hunk.newText.length;
    shift += hunk.newText.length - (hunk.to - hunk.from);
    return { hunk, from, to };
  });
}

function measure(doc: string, hunks: PlannedHunk[]): EditStats {
  let removedChars = 0;
  let insertedChars = 0;
  for (const hunk of hunks) {
    const diffs = engine().diff_main(hunk.oldText, hunk.newText);
    engine().diff_cleanupSemantic(diffs);
    for (const [op, text] of diffs) {
      if (op === DiffMatchPatch.DIFF_DELETE) {
        removedChars += text.length;
      } else if (op === DiffMatchPatch.DIFF_INSERT) {
        insertedChars += text.length;
      }
    }
  }
  return { removedChars, insertedChars, docChars: doc.length };
}

function assessRisks(doc: string, result: string, hunks: PlannedHunk[], stats: EditStats, guard: GuardSettings): RiskFlag[] {
  const risks: RiskFlag[] = [];
  const docHasContent = doc.trim().length > 0;

  if (docHasContent && result.trim().length === 0) {
    risks.push({ code: 'empties-note', message: t('risk.emptiesNote') });
  }
  if (doc.length > 200 && hunks.some((h) => h.to - h.from >= doc.length * 0.9)) {
    risks.push({ code: 'replaces-note', message: t('risk.replacesNote') });
  }
  if (docHasContent && stats.docChars > 0) {
    const ratio = stats.removedChars / stats.docChars;
    if (ratio > guard.maxDeletionRatio) {
      risks.push({
        code: 'deletion-ratio',
        message: t('risk.deletionRatio', { percent: Math.round(ratio * 100), limit: Math.round(guard.maxDeletionRatio * 100) }),
      });
    }
  }
  if (stats.removedChars > guard.maxDeletedChars) {
    risks.push({
      code: 'deletion-size',
      message: t('risk.deletedChars', { count: stats.removedChars, limit: guard.maxDeletedChars }),
    });
  }
  const frontmatter = frontmatterRange(doc);
  if (guard.confirmFrontmatter && frontmatter && hunks.some((h) => rangesTouch(h.from, h.to, frontmatter.from, frontmatter.to))) {
    risks.push({ code: 'frontmatter', message: t('risk.frontmatter') });
  }
  risks.push(...structureRisks(doc, result, guard));
  return risks;
}

/** Removed or retargeted links and removed headings. */
function structureRisks(before: string, after: string, guard: GuardSettings): RiskFlag[] {
  const risks: RiskFlag[] = [];
  if (guard.confirmLinkRemoval) {
    const removed = removedLinks(before, after);
    if (removed > 0) {
      risks.push({ code: 'links-removed', message: t('risk.linksRemoved', { count: removed }) });
    }
  }
  const headingsRemoved = countHeadings(before) - countHeadings(after);
  if (headingsRemoved >= 2) {
    risks.push({ code: 'headings-removed', message: t('risk.headingsRemoved', { count: headingsRemoved }) });
  }
  return risks;
}

/**
 * HTML tags with their attributes. As in a browser, a quote starts a quoted
 * value only right after `=`, where a `>` inside it does not end the tag;
 * elsewhere a quote is part of the text (`title=it's`). Outside quotes a
 * blank line ends the tag, as Markdown ends a paragraph there: a stray `<`
 * does not take the rest of the note with it and make every later edit look
 * like new HTML. Inside quotes it does not, because raw HTML blocks such as
 * `<pre>` pass the text to the browser unchanged. A tag left open still counts.
 */
const HTML_TAG = /<[A-Za-z!/?](?:=\s*"[^"]*"|=\s*'[^']*'|[^>\n]|\n(?![ \t]*\n))*>?/g;
/**
 * A CSS `url(…)` whose target is not a plain web address (those are checked
 * as addresses). Obsidian's MathJax keeps it in a formula's
 * `\style{cursor:…}`, and the browser loads it when the formula is shown;
 * `//host/…` becomes a web address where the app is not served from `app://`.
 */
const STYLE_URL = /url\s*\(\s*["']?(?!https?:\/\/)[^)\n]*\)?/gi;
/** Reference definitions (`[ref]: target`), which give images written as `![alt][ref]` their target; the target may stand on the next line. */
const REFERENCE_DEFINITION = /^ {0,3}\[[^\]\n]+\]:[ \t]*(?:\n[ \t]*)?[^\n]*/gm;
/** Start of a `<style>` element, whose content (`@import`, `url(…)`) the browser applies. */
const STYLE_START = /<style\b/gi;

/** The `<style>` elements of a text with their content; one left open runs to the end. */
function styleBlocks(text: string): string[] {
  const lower = text.toLowerCase();
  const blocks: string[] = [];
  STYLE_START.lastIndex = 0;
  for (let match = STYLE_START.exec(text); match; match = STYLE_START.exec(text)) {
    const close = lower.indexOf('</style', match.index + 6);
    const end = close === -1 ? text.length : close;
    blocks.push(text.slice(match.index, end));
    STYLE_START.lastIndex = end;
  }
  return blocks;
}

/** Longest stretch scanned for the end of an image. */
const MAX_IMAGE_LENGTH = 2000;

/** Index after the bracket or parenthesis that closes the one at `start`, honoring escapes, nesting and quotes; -1 if none. */
function closing(text: string, start: number, open: string, close: string): number {
  let depth = 0;
  const end = Math.min(text.length, start + MAX_IMAGE_LENGTH);
  for (let i = start; i < end; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
    } else if (open === '(' && depth === 1 && (((ch === '"' || ch === "'") && /\s/.test(text[i - 1])) || (ch === '<' && i === start + 1))) {
      // A title in quotes after a space, or a target in angle brackets, may contain parentheses.
      const quote = ch === '<' ? '>' : ch;
      const to = text.indexOf(quote, i + 1);
      i = to === -1 ? end : to;
    } else if (ch === open) {
      depth++;
    } else if (ch === close && --depth === 0) {
      return i + 1;
    }
  }
  return -1;
}

/**
 * The Markdown images of a text, each with its target (`![alt](target)` or
 * `![alt][ref]`), plus reference definitions; wiki embeds of notes
 * (`![[…]]`) are excluded. A remote image is loaded when the note is shown.
 */
function images(text: string): string[] {
  const found: string[] = [];
  for (let at = text.indexOf('!['); at !== -1; at = text.indexOf('![', at + 2)) {
    if (text[at + 2] === '[') {
      continue;
    }
    const altEnd = closing(text, at + 1, '[', ']');
    if (altEnd === -1) {
      found.push(text.slice(at, at + 300));
      continue;
    }
    const next = text[altEnd];
    const end = next === '(' ? closing(text, altEnd, '(', ')') : next === '[' ? closing(text, altEnd, '[', ']') : altEnd;
    found.push(text.slice(at, end === -1 ? altEnd + 300 : end));
  }
  return [...found, ...(text.match(REFERENCE_DEFINITION) ?? [])];
}

/**
 * Items of `after` that `before` does not have, counting repeats.
 *
 * @param before - Items before a change.
 * @param after - Items after it.
 * @returns The new items, in the order of `after`.
 */
export function addedItems(before: readonly string[], after: readonly string[]): string[] {
  const remaining = new Map<string, number>();
  for (const item of before) {
    remaining.set(item, (remaining.get(item) ?? 0) + 1);
  }
  const result: string[] = [];
  for (const item of after) {
    const left = remaining.get(item) ?? 0;
    if (left > 0) {
      remaining.set(item, left - 1);
    } else {
      result.push(item);
    }
  }
  return result;
}

/** Whether `after` has an occurrence of `pattern` that `before` lacks; a changed attribute or target counts as new. */
function addsAny(before: string, after: string, pattern: RegExp): boolean {
  return addedItems(before.match(pattern) ?? [], after.match(pattern) ?? []).length > 0;
}

/**
 * Lists content a change adds that acts on its own once the note is shown:
 * new web addresses the agent made up (an address can carry note content to
 * a server once fetched or clicked), addresses in CSS `url(…)` (for example
 * in a formula's style), Markdown images, raw HTML, and any change to code
 * that plugins run or render (see `core/codeBlocks`).
 * Addresses that came from search results or the user are fine.
 *
 * @param before - Note text before the change.
 * @param after - Note text after the change.
 * @param isKnownUrl - Tells whether an address came from elsewhere and may be written freely.
 * @returns One risk per kind of active content, with the new addresses named.
 */
export function activeContentRisks(before: string, after: string, isKnownUrl: (url: string) => boolean = () => false): RiskFlag[] {
  const risks: RiskFlag[] = [];
  const urls = introducedUrls(before, after).filter((url) => !isKnownUrl(url));
  if (urls.length > 0) {
    const listed = urls.slice(0, 5).join(', ') + (urls.length > 5 ? ', …' : '');
    risks.push({ code: 'adds-urls', message: t('risk.addsUrls', { count: urls.length, urls: listed }) });
  }
  if (addsAny(before, after, STYLE_URL)) {
    risks.push({ code: 'adds-urls', message: t('risk.addsStyleUrl') });
  }
  if (addedItems(images(before), images(after)).length > 0) {
    risks.push({ code: 'adds-embeds', message: t('risk.addsEmbeds') });
  }
  if (addsAny(before, after, HTML_TAG) || addedItems(styleBlocks(before), styleBlocks(after)).length > 0) {
    risks.push({ code: 'adds-html', message: t('risk.addsHtml') });
  }
  if (pluginCodeChanged(before, after)) {
    // Also editing or removing it: plugin code runs or queries the vault each time the note is shown.
    risks.push({ code: 'plugin-code', message: t('risk.pluginCode') });
  }
  return risks;
}

/**
 * Checks what several edits of one run did to a note together, so a large
 * deletion cannot be split into small steps that each stay below the limits.
 * Compares the note as it was before the run's first edit with the planned
 * result of the current one.
 *
 * @param baseline - Note text before the first edit of the run (or since the last confirmation).
 * @param result - Note text after the edit being planned.
 * @param guard - Confirmation thresholds.
 * @returns Risks of the combined change, worded as such.
 */
export function assessCumulative(baseline: string, result: string, guard: GuardSettings): RiskFlag[] {
  const diffs = engine().diff_main(baseline, result);
  engine().diff_cleanupSemantic(diffs);
  let removedChars = 0;
  for (const [op, text] of diffs) {
    if (op === DiffMatchPatch.DIFF_DELETE) {
      removedChars += text.length;
    }
  }
  const risks: RiskFlag[] = [];
  if (baseline.trim().length > 0 && result.trim().length === 0) {
    risks.push({ code: 'empties-note', message: t('risk.emptiesNote') });
  }
  if (baseline.trim().length > 0 && baseline.length > 0 && removedChars / baseline.length > guard.maxDeletionRatio) {
    risks.push({ code: 'deletion-ratio', message: t('risk.deletionRatio', { percent: Math.round((removedChars / baseline.length) * 100), limit: Math.round(guard.maxDeletionRatio * 100) }) });
  }
  if (removedChars > guard.maxDeletedChars) {
    risks.push({ code: 'deletion-size', message: t('risk.deletedChars', { count: removedChars, limit: guard.maxDeletedChars }) });
  }
  risks.push(...structureRisks(baseline, result, guard));
  return risks.map((risk) => ({ ...risk, message: t('risk.cumulative', { reason: risk.message }) }));
}

/** Line breaks that put appended text into a paragraph of its own. */
function appendSeparator(doc: string, newText: string): string {
  if (newText.startsWith('\n') || doc.endsWith('\n\n')) {
    return '';
  }
  return doc.endsWith('\n') ? '\n' : '\n\n';
}

function rangesTouch(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  if (aFrom === aTo || bFrom === bTo) {
    return aFrom <= bTo && bFrom <= aTo;
  }
  return aFrom < bTo && bFrom < aTo;
}
