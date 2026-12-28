import { parseOutline, type NoteOutline } from './outline';
import { canvasProblems } from './canvas';
import { parseErrorReason } from './text';

/**
 * The kinds of files that can be shared with the agent:
 * - `markdown`: an ordinary note (`.md`).
 * - `canvas`: a canvas (`.canvas`, JSON Canvas).
 * - `base`: a base (`.base`, the YAML definition of an Obsidian Bases query).
 */
export type NoteKind = 'markdown' | 'canvas' | 'base';

/** File extensions of shareable files and their kinds. */
const KIND_BY_EXTENSION: Readonly<Record<string, NoteKind>> = { md: 'markdown', canvas: 'canvas', base: 'base' };

/** View types Obsidian shows shareable files in. */
export const NOTE_VIEW_TYPES: readonly string[] = ['markdown', 'canvas', 'bases'];

/**
 * Tells which kind of shareable file a path names, by its extension.
 *
 * @param path - Vault path or file name.
 * @returns The kind, or `null` for any other file.
 */
export function noteKindOf(path: string): NoteKind | null {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  const extension = name.slice(dot + 1);
  return Object.hasOwn(KIND_BY_EXTENSION, extension) ? KIND_BY_EXTENSION[extension] : null;
}

/**
 * Returns the outline the agent works with: headings for a Markdown note,
 * none for a canvas or base (their text is JSON or YAML, where a `#` line is
 * not a heading).
 *
 * @param path - Vault path, which decides the kind.
 * @param content - Current text of the file.
 * @returns The outline.
 */
export function outlineFor(path: string, content: string): NoteOutline {
  if (noteKindOf(path) === 'markdown') {
    return parseOutline(content);
  }
  return { length: content.length, preambleEnd: content.length, sections: [] };
}

/**
 * Checks that a text is still a valid file of its kind, so Tephra never
 * writes a canvas Obsidian cannot open or a base it cannot read. Markdown is
 * always valid.
 *
 * @param path - Vault path, which decides the kind.
 * @param text - The text to check.
 * @param parseYaml - Obsidian's YAML parser; throws on invalid YAML.
 * @returns What is wrong, in English for the model; empty if the text is valid.
 */
export function noteProblems(path: string, text: string, parseYaml: (yaml: string) => unknown): string[] {
  const kind = noteKindOf(path);
  if (kind === 'canvas') {
    return canvasProblems(text);
  }
  if (kind === 'base') {
    if (text.trim().length === 0) {
      return [];
    }
    let parsed: unknown;
    try {
      parsed = parseYaml(text);
    } catch (error) {
      return [`The base is no longer valid YAML: ${parseErrorReason(error)}`];
    }
    if (parsed !== null && parsed !== undefined && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      return ['A base must be a YAML mapping (keys such as filters, formulas, properties and views).'];
    }
    const views = (parsed as Record<string, unknown> | null)?.views;
    if (views !== undefined && views !== null && !Array.isArray(views)) {
      return ['"views" in a base must be a list.'];
    }
  }
  return [];
}
