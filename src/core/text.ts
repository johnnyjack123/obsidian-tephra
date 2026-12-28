/**
 * Small text helpers without any Obsidian dependency.
 */
import { proseOnly } from './codeBlocks';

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
 * Lists the targets of all wiki links, Markdown links and embeds, one entry
 * per link (a target linked twice appears twice). Lets a check notice a link
 * that was replaced by another one, which a mere count would miss.
 *
 * @param text - Markdown text.
 * @returns Link targets, e.g. `Vertrag 2025` for `[[Vertrag 2025|Vertrag]]`.
 */
export function linkTargets(text: string): string[] {
  const targets: string[] = [];
  for (const match of text.matchAll(WIKILINK)) {
    targets.push(match[0].replace(/^!?\[\[/, '').replace(/\]\]$/, '').split('|')[0].trim());
  }
  for (const match of text.matchAll(MD_LINK)) {
    targets.push(/\]\(([^)\n]+)\)$/.exec(match[0])?.[1].trim() ?? '');
  }
  return targets;
}

/**
 * Finds link targets generously: wiki links and embeds, and the target of
 * every Markdown link however its text is written (nested brackets, line
 * breaks, a title after the target, a target in angle brackets).
 *
 * @param text - Markdown text.
 * @param scope - `prose` leaves out code and comments, where links are no links;
 *   `everywhere` also takes those, for text whose links must all be found even if a few are not real.
 * @returns Link targets as written, without alias or angle brackets.
 */
export function linkDestinations(text: string, scope: 'prose' | 'everywhere' = 'prose'): string[] {
  const everywhere = scope === 'everywhere';
  const prose = everywhere ? text : proseOnly(text);
  const found: string[] = [];
  // Everywhere, any `[[` starts a target, up to its alias, also without a closing `]]`.
  for (const match of prose.matchAll(everywhere ? /\[\[([^\]|\n]+)/g : /\[\[([^\]\n]+)\]\]/g)) {
    // `\|` separates the alias inside a table.
    found.push(match[1].split('|')[0].replace(/\\$/, '').trim());
  }
  for (const match of prose.matchAll(/\]\(\s*(<[^>\n]*>|[^)\s]+)/g)) {
    found.push(match[1].replace(/^<|>$/g, '').trim());
  }
  if (everywhere) {
    // A target with spaces, as some apps accept it, up to the closing parenthesis or a title.
    for (const match of prose.matchAll(/\]\(\s*([^)<\n"']+?)\s*(?:["'][^)\n]*)?\)/g)) {
      found.push(match[1].trim());
    }
  }
  return found.filter((target) => target !== '');
}

/**
 * Counts the links of `before` that are missing in `after`, link by link.
 *
 * @param before - Text before a change.
 * @param after - Text after the change.
 * @returns Number of removed or retargeted links.
 */
export function removedLinks(before: string, after: string): number {
  const remaining = new Map<string, number>();
  for (const target of linkTargets(after)) {
    remaining.set(target, (remaining.get(target) ?? 0) + 1);
  }
  let removed = 0;
  for (const target of linkTargets(before)) {
    const left = remaining.get(target) ?? 0;
    if (left > 0) {
      remaining.set(target, left - 1);
    } else {
      removed++;
    }
  }
  return removed;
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
  // A byte order mark (common in files from Windows editors) may precede the fence.
  const match = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(doc);
  if (!match) {
    return null;
  }
  return { from: 0, to: match[0].length };
}

/**
 * Escapes closing tags of the blocks that wrap note content in prompts
 * (`</note>`, `</outline>`, `</selection>`, …) inside note text. Otherwise a
 * note containing such a tag would end its block early, and removing the
 * block after the user revokes access would leave the rest of the note in
 * the history.
 *
 * @param text - Note text to embed.
 * @returns The text with `</note` written as `<\/note` (and likewise for the other blocks).
 */
export function escapeBlockEnds(text: string): string {
  return text.replace(/<\/(?=(?:note|outline|selections?|search|web_page|base_results)\b)/gi, '<\\/');
}

/**
 * Returns a Markdown code fence of backticks that is longer than every run of
 * backticks in `text`, so that no line of the text can close it.
 *
 * @param text - The text to wrap in the fence.
 * @returns At least three backticks.
 */
export function codeFence(text: string): string {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Returns why parsing JSON or YAML failed, without the excerpt of the parsed
 * text that parsers like to quote, so that a tool result does not repeat note
 * text that a later revoke could not find.
 *
 * @param error - What the parser threw.
 * @returns The first line of the message, without quoted input.
 */
export function parseErrorReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Parsers put the excerpt after the first line or in double quotes; quotes inside the excerpt make it impossible to cut out exactly.
  const reason = message
    .split('\n')[0]
    .split('"')[0]
    .replace(/[\s,.:…]+$/, '');
  return shorten(reason, 160);
}

/**
 * Reduces a link target to a key that is the same for every way of writing
 * it: without alias, heading or block part, URL escapes, a leading `./` or
 * `/`, the `.md` extension and case. `[[Plan#Ziele|Plan]]`, `[x](./plan.md)`
 * and the file card `Plan.md` all give `plan`.
 *
 * @param link - A link target as written in a note or canvas.
 * @returns The key, or an empty string for a web address or an empty target.
 */
export function linkKey(link: string): string {
  // A trailing backslash is the escape of `\|`, which separates an alias inside a table.
  let target = link.split('|')[0].split('#')[0].split('^')[0].trim().replace(/\\$/, '').trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    return '';
  }
  try {
    target = decodeURIComponent(target);
  } catch {
    // A stray % is part of the name.
  }
  return target.replace(/^\.?\//, '').replace(/\.md$/i, '').trim().toLowerCase();
}
