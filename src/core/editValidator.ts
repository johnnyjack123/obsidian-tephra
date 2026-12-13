import DiffMatchPatch from 'diff-match-patch';
import { describeQuoteFailure, findQuote } from './quote';
import { countHeadings, countLinks, frontmatterRange } from './text';

/** One replacement as requested by the model. */
export interface EditRequest {
  /** Text to replace; must occur exactly once in the note. */
  oldText: string;
  /** Replacement text. */
  newText: string;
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
}

/** A reason why an edit needs the user's explicit confirmation. */
export interface RiskFlag {
  /** Machine-readable code. */
  code: 'empties-note' | 'replaces-note' | 'deletion-ratio' | 'deletion-size' | 'frontmatter' | 'links-removed' | 'headings-removed';
  /** German explanation shown on the confirmation card. */
  message: string;
}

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
 * tolerant whitespace matching, map to exactly one range), hunks must not
 * overlap each other or blocked ranges, and hard limits apply. The result also
 * lists every risk that requires a confirmation in the chat, such as emptying
 * the note (the "select all + delete" case), large deletions, frontmatter
 * changes or removed links.
 *
 * @param doc - The current note text.
 * @param edits - Replacements requested by the model.
 * @param guard - Confirmation thresholds.
 * @param blocked - Ranges that must not be edited (pending suggestions).
 * @returns Either English error messages for the model, or the planned hunks with risks.
 */
export function validateEdits(doc: string, edits: EditRequest[], guard: GuardSettings, blocked: BlockedRange[] = []): ValidationResult {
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
  edits.forEach((edit, index) => {
    const n = index + 1;
    if (typeof edit.oldText !== 'string' || typeof edit.newText !== 'string') {
      errors.push(`Edit ${n}: old_text and new_text must both be strings.`);
      return;
    }
    if (edit.oldText.length === 0) {
      if (doc.trim().length === 0 && edits.length === 1) {
        hunks.push({ from: 0, to: doc.length, oldText: doc, newText: edit.newText });
      } else {
        errors.push(`Edit ${n}: old_text must not be empty. To insert text, include the neighbouring text in old_text and repeat it in new_text.`);
      }
      return;
    }
    const match = findQuote(doc, edit.oldText);
    if (!match.ok) {
      errors.push(`Edit ${n}: ${describeQuoteFailure(match, 'old_text')}`);
      return;
    }
    const oldText = doc.slice(match.from, match.to);
    if (oldText === edit.newText) {
      errors.push(`Edit ${n}: new_text is identical to old_text.`);
      return;
    }
    hunks.push({ from: match.from, to: match.to, oldText, newText: edit.newText });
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
        errors.push(`An edit overlaps the pending suggestion ${range.label}. Wait until the user accepted or rejected it, or edit a different passage.`);
      }
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors: [...new Set(errors)] };
  }

  const resultText = applyHunks(doc, hunks);
  const stats = measure(doc, hunks);
  const risks = assessRisks(doc, resultText, hunks, stats, guard);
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
    risks.push({ code: 'empties-note', message: 'Die Änderung würde die Notiz vollständig leeren.' });
  }
  if (doc.length > 200 && hunks.some((h) => h.to - h.from >= doc.length * 0.9)) {
    risks.push({ code: 'replaces-note', message: 'Die Änderung ersetzt (fast) die gesamte Notiz.' });
  }
  if (docHasContent && stats.docChars > 0) {
    const ratio = stats.removedChars / stats.docChars;
    if (ratio > guard.maxDeletionRatio) {
      risks.push({
        code: 'deletion-ratio',
        message: `Es würden ${Math.round(ratio * 100)} % der Notiz gelöscht (Grenze: ${Math.round(guard.maxDeletionRatio * 100)} %).`,
      });
    }
  }
  if (stats.removedChars > guard.maxDeletedChars) {
    risks.push({
      code: 'deletion-size',
      message: `Es würden ${stats.removedChars} Zeichen gelöscht (Grenze: ${guard.maxDeletedChars}).`,
    });
  }
  const frontmatter = frontmatterRange(doc);
  if (guard.confirmFrontmatter && frontmatter && hunks.some((h) => rangesTouch(h.from, h.to, frontmatter.from, frontmatter.to))) {
    risks.push({ code: 'frontmatter', message: 'Die Änderung betrifft die Frontmatter (Eigenschaften) der Notiz.' });
  }
  if (guard.confirmLinkRemoval) {
    const before = countLinks(doc);
    const after = countLinks(result);
    if (after < before) {
      risks.push({ code: 'links-removed', message: `Die Änderung entfernt ${before - after} Link(s) oder Einbettung(en).` });
    }
  }
  const headingsBefore = countHeadings(doc);
  const headingsAfter = countHeadings(result);
  if (headingsBefore - headingsAfter >= 2) {
    risks.push({ code: 'headings-removed', message: `Die Änderung entfernt ${headingsBefore - headingsAfter} Überschriften.` });
  }
  return risks;
}

function rangesTouch(aFrom: number, aTo: number, bFrom: number, bTo: number): boolean {
  if (aFrom === aTo || bFrom === bTo) {
    return aFrom <= bTo && bFrom <= aTo;
  }
  return aFrom < bTo && bFrom < aTo;
}
