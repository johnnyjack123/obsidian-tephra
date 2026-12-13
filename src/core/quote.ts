import { normalizeForMatch } from './text';

/** Result of looking up a model-supplied quote in a note. */
export type QuoteMatch =
  | { ok: true; from: number; to: number; tolerant: boolean }
  | { ok: false; reason: 'empty' | 'not-found' | 'ambiguous'; count: number };

/**
 * Locates a quote the model copied from a note. An exact match is preferred;
 * if there is none, a whitespace- and quote-tolerant match is tried so small
 * copying differences (line breaks, typographic quotes) do not fail the call.
 * The quote must be unique so the location is never guessed.
 *
 * @param doc - Current note text.
 * @param quote - Text the model quoted.
 * @returns The unique range, or the reason why no unique range exists.
 */
export function findQuote(doc: string, quote: string): QuoteMatch {
  if (quote.trim().length === 0) {
    return { ok: false, reason: 'empty', count: 0 };
  }
  const exact = allIndexes(doc, quote);
  if (exact.length === 1) {
    return { ok: true, from: exact[0], to: exact[0] + quote.length, tolerant: false };
  }
  if (exact.length > 1) {
    return { ok: false, reason: 'ambiguous', count: exact.length };
  }

  const normalizedDoc = normalizeForMatch(doc);
  const normalizedQuote = normalizeForMatch(quote.trim()).text;
  if (normalizedQuote.length === 0) {
    return { ok: false, reason: 'empty', count: 0 };
  }
  const tolerant = allIndexes(normalizedDoc.text, normalizedQuote);
  if (tolerant.length === 1) {
    const start = tolerant[0];
    const end = start + normalizedQuote.length;
    const from = normalizedDoc.map[start];
    // Map the end back to just after the last matched original character.
    const to = normalizedDoc.map[end - 1] + 1;
    return { ok: true, from, to, tolerant: true };
  }
  if (tolerant.length > 1) {
    return { ok: false, reason: 'ambiguous', count: tolerant.length };
  }
  return { ok: false, reason: 'not-found', count: 0 };
}

function allIndexes(haystack: string, needle: string): number[] {
  const result: number[] = [];
  let index = haystack.indexOf(needle);
  while (index !== -1 && result.length < 1000) {
    result.push(index);
    index = haystack.indexOf(needle, index + 1);
  }
  return result;
}

/**
 * Explains a failed quote lookup to the model so it can correct its call.
 *
 * @param match - The failed lookup.
 * @param what - Name of the argument, e.g. `quote` or `old_text`.
 * @returns An English instruction for the model.
 */
export function describeQuoteFailure(match: Extract<QuoteMatch, { ok: false }>, what: string): string {
  switch (match.reason) {
    case 'empty':
      return `${what} is empty. Copy a short, unique passage from the latest read_note output.`;
    case 'ambiguous':
      return `${what} occurs ${match.count} times in the note. Include more surrounding words so it matches exactly once.`;
    case 'not-found':
      return `${what} was not found in the current note. The note may have changed: call read_note again and copy the text exactly.`;
  }
}
