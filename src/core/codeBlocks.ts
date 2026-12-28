/**
 * Fenced code blocks and inline code that Obsidian plugins run or render
 * when a note is shown (Dataview, Tasks, Meta Bind, PlantUML, …), as opposed
 * to ordinary code listings that are only highlighted. No Obsidian dependency.
 */

/**
 * Container prefix of a line (indentation, blockquote markers and list
 * markers) followed by a run of three or more backticks or tildes: a line
 * that may open or close a fenced code block, also inside quotes and lists.
 */
const FENCE = /^((?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*)(`{3,}|~{3,})(.*)$/;

/**
 * Matches a fence line, or returns `null`. A backtick fence's info string
 * cannot contain backticks; such a line is inline code, not a fence.
 *
 * @param line - One line of Markdown.
 * @returns Container prefix (1), fence run (2) and info string (3), or `null`.
 */
export function matchFence(line: string): RegExpExecArray | null {
  const match = FENCE.exec(line);
  return match && !(match[2][0] === '`' && match[3].includes('`')) ? match : null;
}

/**
 * Languages of ordinary code listings: Obsidian only highlights them. Every
 * other language counts as plugin code, because any installed plugin may
 * register a renderer for it (unknown names included).
 */
export const CLASSIC_CODE_LANGUAGES: ReadonlySet<string> = new Set([
  'text', 'txt', 'plain', 'plaintext', 'markdown', 'md', 'js', 'javascript', 'mjs', 'cjs', 'ts', 'typescript', 'jsx', 'tsx',
  'json', 'json5', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'xml', 'html', 'htm', 'svg', 'css', 'scss', 'sass', 'less',
  'python', 'py', 'bash', 'sh', 'zsh', 'fish', 'shell', 'console', 'powershell', 'ps1', 'bat', 'batch', 'cmd', 'sql',
  'java', 'kotlin', 'kt', 'scala', 'groovy', 'gradle', 'c', 'h', 'cpp', 'c++', 'hpp', 'cc', 'csharp', 'cs', 'fsharp',
  'go', 'golang', 'rust', 'rs', 'ruby', 'rb', 'php', 'swift', 'objectivec', 'objc', 'dart', 'diff', 'patch', 'latex', 'tex',
  'r', 'matlab', 'julia', 'lua', 'perl', 'pl', 'haskell', 'hs', 'elixir', 'erlang', 'clojure', 'lisp', 'scheme', 'ocaml',
  'elm', 'vb', 'vbnet', 'vba', 'fortran', 'asm', 'nasm', 'wasm', 'solidity', 'graphql', 'gql', 'protobuf', 'proto',
  'dockerfile', 'docker', 'makefile', 'make', 'cmake', 'nginx', 'apache', 'http', 'regex', 'csv', 'tsv', 'log',
  'properties', 'env', 'gitignore', 'vim', 'terraform', 'hcl', 'prisma', 'zig', 'nim', 'vue', 'svelte', 'astro',
  'handlebars', 'hbs', 'jinja', 'twig', 'liquid', 'pug', 'coffee', 'coffeescript', 'mermaid', 'math',
]);

/**
 * The prose of a note: fenced code blocks, inline code and comments
 * (`%%…%%`, `<!--…-->`) are replaced by line breaks or nothing, since links
 * in them are no links.
 *
 * @param text - Note text.
 * @returns The text outside code and comments.
 */
export function proseOnly(text: string): string {
  const prose: string[] = [];
  let open: string | null = null;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const fence = matchFence(line);
    if (open) {
      if (fence && fence[2][0] === open[0] && fence[2].length >= open.length && fence[3].trim() === '') {
        open = null;
      }
      prose.push('');
      continue;
    }
    if (fence) {
      open = fence[2];
      prose.push('');
      continue;
    }
    prose.push(line);
  }
  return prose
    .join('\n')
    .replace(/%%[^]*?(?:%%|$)/g, '')
    .replace(/<!--[^]*?(?:-->|$)/g, '')
    .replace(/(`+)[^]*?\1/g, '');
}

/**
 * Tells whether a code block language is rendered or run by a plugin.
 *
 * @param language - First word of the fence's info string.
 * @returns `true` for every language that is not a classic code listing.
 */
export function isPluginLanguage(language: string): boolean {
  const name = language.trim().toLowerCase();
  return name.length > 0 && !CLASSIC_CODE_LANGUAGES.has(name);
}

/** Inline code that plugins evaluate: Dataview's `= …` and `$= …`, Meta Bind's `INPUT[…]`, `VIEW[…]` and `BUTTON[…]`. */
const INLINE_PLUGIN_CODE = /`[ \t]*\$?=[^`]*`|`(?:INPUT|VIEW|BUTTON)\[[^`]*`/g;

/**
 * Lists the plugin code of a note: every fenced block in a plugin language
 * (language and content) and every inline query. Sorted, so two notes with
 * the same plugin code give the same list.
 *
 * @param text - Note text.
 * @returns One entry per block or inline query.
 */
export function pluginCode(text: string): string[] {
  const found: string[] = [];
  const prose: string[] = [];
  let open: { marker: string; language: string; body: string[] } | null = null;
  const close = (block: { language: string; body: string[] }): void => {
    if (isPluginLanguage(block.language)) {
      found.push(`${block.language}\n${block.body.join('\n')}`);
    }
  };
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const fence = matchFence(line);
    if (open) {
      if (fence && fence[2][0] === open.marker[0] && fence[2].length >= open.marker.length && fence[3].trim() === '') {
        close(open);
        open = null;
      } else {
        open.body.push(line);
      }
      continue;
    }
    if (fence) {
      open = { marker: fence[2], language: fence[3].trim().split(/\s+/)[0]?.toLowerCase() ?? '', body: [] };
      continue;
    }
    prose.push(line);
  }
  if (open) {
    // An unclosed fence runs to the end of the note.
    close(open);
  }
  for (const match of prose.join('\n').matchAll(INLINE_PLUGIN_CODE)) {
    found.push(match[0]);
  }
  return found.sort();
}

/**
 * Tells whether a change adds, removes or alters any plugin code. Changes
 * elsewhere in the note, and to classic code listings, do not count.
 *
 * @param before - Note text before the change.
 * @param after - Note text after the change.
 * @returns `true` if the plugin code differs.
 */
export function pluginCodeChanged(before: string, after: string): boolean {
  const a = pluginCode(before);
  const b = pluginCode(after);
  return a.length !== b.length || a.some((item, index) => item !== b[index]);
}
