/**
 * Small text helpers without any Obsidian dependency.
 */

/**
 * Computes a short, stable content hash (FNV-1a, 32 bit) used to detect
 * whether a note changed since the agent last saw it. Not cryptographic.
 *
 * @param text - Any string.
 * @returns Eight lowercase hex characters.
 */
export function contentHash(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Shortens text for display, collapsing whitespace and adding an ellipsis.
 *
 * @param text - Text to shorten.
 * @param max - Maximum number of characters including the ellipsis.
 * @returns The shortened single-line text.
 */
export function shorten(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) {
    return flat;
  }
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/** Text with a mapping from each character back to its offset in the original string. */
export interface MappedText {
  /** Normalized text. */
  text: string;
  /** `map[i]` is the original offset of normalized character `i`; `map[text.length]` is the original end. */
  map: number[];
}

const QUOTE_EQUIVALENTS: Record<string, string> = {
  '“': '"',
  '”': '"',
  '„': '"',
  '«': '"',
  '»': '"',
  '‘': "'",
  '’': "'",
  '‚': "'",
  '–': '-',
  '—': '-',
  ' ': ' ',
};

/**
 * Normalizes text for tolerant matching: whitespace runs become a single
 * space and typographic quotes and dashes become their ASCII forms. Keeps a
 * character map so matches can be translated back to original offsets.
 *
 * @param input - Original text.
 * @returns Normalized text plus offset map.
 */
export function normalizeForMatch(input: string): MappedText {
  const chars: string[] = [];
  const map: number[] = [];
  let inSpace = false;
  for (let i = 0; i < input.length; i++) {
    const raw = input[i];
    const ch = QUOTE_EQUIVALENTS[raw] ?? raw;
    if (/\s/.test(ch)) {
      if (!inSpace) {
        chars.push(' ');
        map.push(i);
        inSpace = true;
      }
      continue;
    }
    inSpace = false;
    chars.push(ch);
    map.push(i);
  }
  map.push(input.length);
  return { text: chars.join(''), map };
}

const WIKILINK = /!?\[\[[^\]\n]+\]\]/g;
const MD_LINK = /!?\[[^\]\n]*\]\([^)\n]+\)/g;

/**
 * Counts wiki links, Markdown links and embeds in a text.
 *
 * @param text - Markdown text.
 * @returns Number of links found.
 */
export function countLinks(text: string): number {
  return (text.match(WIKILINK)?.length ?? 0) + (text.match(MD_LINK)?.length ?? 0);
}

/**
 * Counts ATX headings (`# …`) outside fenced code blocks.
 *
 * @param text - Markdown text.
 * @returns Number of heading lines.
 */
export function countHeadings(text: string): number {
  let inFence = false;
  let count = 0;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence && /^#{1,6}\s/.test(line)) {
      count++;
    }
  }
  return count;
}

/**
 * Returns the character range of a YAML frontmatter block at the very start
 * of the document, if there is one.
 *
 * @param doc - Markdown text.
 * @returns `[from, to)` of the frontmatter including its fences, or `null`.
 */
export function frontmatterRange(doc: string): { from: number; to: number } | null {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(doc);
  if (!match) {
    return null;
  }
  return { from: 0, to: match[0].length };
}
