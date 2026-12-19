import type { PassageReference } from '../types';
import { resolveAnchor } from './anchor';
import { escapeBlockEnds } from './text';

/** Most passages that can be attached to one message. */
export const MAX_REFERENCES = 6;

/** Longest excerpt of one passage sent to the model, in characters. */
export const MAX_REFERENCE_CHARS = 2000;

/** What the plugin knows about the note of an attached passage when the message is sent. */
export interface ReferenceSource {
  /** The attached passage. */
  reference: PassageReference;
  /**
   * Handle of the note if it is shared in the session. `null` means the note is
   * not shared: then only the selected text itself is sent, nothing else.
   */
  handle: string | null;
  /** Current note content (shared notes only), or `null` if unknown or deleted. */
  doc: string | null;
}

/** Result of {@link buildReferenceContext}. */
export interface ReferenceContext {
  /** Text block for the model, empty if there are no passages. */
  text: string;
  /** Paths of shared notes whose text is embedded, for redaction on revoke. */
  embeddedPaths: string[];
}

/**
 * Returns the 1-based line numbers covered by a range.
 *
 * @param doc - Note text.
 * @param from - Start offset.
 * @param to - End offset.
 * @returns First and last line number.
 */
export function lineRange(doc: string, from: number, to: number): { first: number; last: number } {
  const lineAt = (offset: number): number => {
    let line = 1;
    for (let i = 0; i < offset && i < doc.length; i++) {
      if (doc.charCodeAt(i) === 10) {
        line++;
      }
    }
    return line;
  };
  const first = lineAt(from);
  // A selection ending right after a line break does not include the next line.
  const last = Math.max(first, lineAt(to > from && doc[to - 1] === '\n' ? to - 1 : to));
  return { first, last };
}

function excerpt(text: string): { body: string; truncated: boolean } {
  // Keep the block structure intact even if the passage contains a closing tag (also </note>, </selections>).
  const safe = escapeBlockEnds(text);
  if (safe.length <= MAX_REFERENCE_CHARS) {
    return { body: safe, truncated: false };
  }
  return { body: safe.slice(0, MAX_REFERENCE_CHARS), truncated: true };
}

/**
 * Formats the passages the user attached to a message as a block for the
 * model. Passages from shared notes carry the note handle and their current
 * text and line range, so the agent can comment, ping or edit right there.
 * Passages from notes that are not shared contain only the selected text:
 * no title, no path, no surrounding text.
 *
 * @param sources - Attached passages with their note state.
 * @returns The text block and the embedded shared paths.
 */
export function buildReferenceContext(sources: ReferenceSource[]): ReferenceContext {
  if (sources.length === 0) {
    return { text: '', embeddedPaths: [] };
  }
  const blocks: string[] = [
    '<selections>',
    'The user selected these passages and attached them to the message. Words like "this", "here" or "the marked part" refer to them. To comment, ping or edit at a passage, quote text from it.',
  ];
  const embedded = new Set<string>();

  sources.forEach((source, index) => {
    const n = index + 1;
    const { reference, handle, doc } = source;
    if (!handle) {
      const { body, truncated } = excerpt(reference.anchor.exact);
      const note = `from a note that is not shared with you: you cannot read or annotate it${truncated ? `; truncated, ${reference.anchor.exact.length} characters in total` : ''}`;
      blocks.push(`<selection ref="${n}" note="unshared" info="${note}">\n${body}\n</selection>`);
      return;
    }
    embedded.add(reference.path);
    const range = doc === null ? null : resolveAnchor(doc, reference.anchor);
    if (!range || doc === null) {
      const { body, truncated } = excerpt(reference.anchor.exact);
      const info = `the text changed after the user selected it; this is the selected text, which may no longer be in the note${truncated ? '; truncated' : ''}`;
      blocks.push(`<selection ref="${n}" note="${handle}" info="${info}">\n${body}\n</selection>`);
      return;
    }
    const current = doc.slice(range.from, range.to);
    const { body, truncated } = excerpt(current);
    const lines = lineRange(doc, range.from, range.to);
    const where = lines.first === lines.last ? `line ${lines.first}` : `lines ${lines.first}-${lines.last}`;
    const info = truncated ? ` info="truncated, ${current.length} characters in total; call read_note for the rest"` : '';
    blocks.push(`<selection ref="${n}" note="${handle}" at="${where}"${info}>\n${body}\n</selection>`);
  });

  blocks.push('</selections>');
  return { text: blocks.join('\n'), embeddedPaths: [...embedded] };
}

/**
 * Tells whether two references point at the same passage.
 *
 * @param a - First reference.
 * @param b - Second reference.
 * @returns `true` for the same note, text and start position.
 */
export function sameReference(a: PassageReference, b: PassageReference): boolean {
  return a.path === b.path && a.anchor.start === b.anchor.start && a.anchor.exact === b.anchor.exact;
}
