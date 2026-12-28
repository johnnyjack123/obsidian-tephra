/**
 * Risks of edits to canvases and bases. Their text is JSON or YAML, where
 * escapes such as `\u0068ttps` or `\n` hide what Obsidian renders from
 * checks on the raw text. These checks look at the decoded content instead:
 * the Markdown of text cards, the addresses of link cards, the files cards
 * show, and every string of a base, plus what decides which notes and values
 * a base shows.
 */
import { t } from '../i18n';
import { activeContentRisks, addedItems, type RiskFlag } from './editValidator';

/** Most items named in one risk message. */
const LISTED = 5;

/** Base functions that read other notes than the ones listed (`file("Path")`, `file.properties`, `link("X").asFile()`). */
const READS_VAULT = /\bfile\s*\(|\bfile\.properties\b|\.asFile\s*\(/i;

/** Base functions that load images or render HTML when the base is shown. */
const LOADS_IMAGES = /\bimage\s*\(/i;
const RENDERS_HTML = /\bhtml\s*\(/i;

/** Colors as JSON Canvas defines them: a preset from 1 to 6 or a hex value. */
const CANVAS_COLOR = /^(?:[1-6]|#[0-9a-f]{3,8})$/i;

/** Settings of a view that only change how it looks, not which notes and values it shows. */
const COSMETIC_VIEW_KEYS = new Set(['name', 'columnSize', 'rowHeight', 'cardSize', 'imageAspectRatio', 'imageFit']);

/** Most values looked at in one base; YAML aliases can make a short file expand enormously. */
const MAX_BASE_NODES = 20000;

/** Deepest nesting looked at in one base. */
const MAX_BASE_DEPTH = 200;

/**
 * Checks an edit of a canvas or base for content that acts on its own once
 * Obsidian shows the file, and for a base also for changes to what it shows.
 *
 * @param kind - The kind of file.
 * @param before - File text before the edit.
 * @param after - File text after the edit (valid, as checked before).
 * @param parseYaml - YAML parser (Obsidian's, or a stand-in in tests).
 * @param isKnownUrl - Tells whether an address came from somewhere other than the agent.
 * @returns The risks, without duplicates.
 */
export function fileRisks(kind: 'canvas' | 'base', before: string, after: string, parseYaml: (yaml: string) => unknown, isKnownUrl: (url: string) => boolean = () => false): RiskFlag[] {
  const risks = kind === 'canvas' ? canvasRisks(before, after, isKnownUrl) : baseRisks(before, after, parseYaml, isKnownUrl);
  const seen = new Set<string>();
  return risks.filter((risk) => {
    const key = `${risk.code}\u0000${risk.message}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

interface CanvasContent {
  /** The Markdown of each text card, by card id. */
  texts: Map<string, string>;
  /** Addresses of link cards. */
  urls: string[];
  /** Files shown by file cards, with their subpath. */
  files: string[];
  /** Background images of groups. */
  backgrounds: string[];
  /** Colors of cards and connections that are neither a preset nor a hex value; Obsidian puts them into the page's styles. */
  oddColors: string[];
}

function canvasContent(text: string): CanvasContent {
  const content: CanvasContent = { texts: new Map(), urls: [], files: [], backgrounds: [], oddColors: [] };
  let data: unknown;
  try {
    data = text.trim() ? JSON.parse(text) : {};
  } catch {
    return content;
  }
  if (!isRecord(data) || !Array.isArray(data.nodes)) {
    return content;
  }
  const nodes = (data.nodes as unknown[]).filter(isRecord);
  nodes.forEach((node, index) => {
    if (node.type === 'text' && typeof node.text === 'string') {
      const id = typeof node.id === 'string' && !content.texts.has(node.id) ? node.id : `\u0000${index}`;
      content.texts.set(id, node.text);
    } else if (node.type === 'link' && typeof node.url === 'string') {
      content.urls.push(node.url.trim());
    } else if (node.type === 'file' && typeof node.file === 'string') {
      content.files.push(`${node.file}${typeof node.subpath === 'string' ? node.subpath : ''}`);
    }
    if (typeof node.background === 'string' && node.background.trim()) {
      content.backgrounds.push(node.background.trim());
    }
  });
  const edges = Array.isArray(data.edges) ? (data.edges as unknown[]).filter(isRecord) : [];
  for (const item of [...nodes, ...edges]) {
    if (typeof item.color === 'string' && !CANVAS_COLOR.test(item.color.trim())) {
      content.oddColors.push(item.color);
    }
  }
  return content;
}

function canvasRisks(before: string, after: string, isKnownUrl: (url: string) => boolean): RiskFlag[] {
  const old = canvasContent(before);
  const next = canvasContent(after);
  // Text cards are Markdown that Obsidian renders: the same checks as for a note, card by card,
  // because each card is rendered on its own (an open code fence in one card does not hide the next).
  const risks: RiskFlag[] = [];
  for (const id of new Set([...old.texts.keys(), ...next.texts.keys()])) {
    const before = old.texts.get(id) ?? '';
    const after = next.texts.get(id) ?? '';
    if (before !== after) {
      risks.push(...activeContentRisks(before, after, isKnownUrl));
    }
  }
  // Obsidian shows a link card as the web page itself, which can read every part of the address:
  // a new one always needs a look, even with an address from search results.
  const urls = addedItems(old.urls, next.urls);
  if (urls.length > 0) {
    risks.push({ code: 'adds-urls', message: t('risk.linkCards', { count: urls.length, urls: listed(urls) }) });
  }
  const files = addedItems(old.files, next.files);
  if (files.length > 0) {
    risks.push({ code: 'adds-embeds', message: t('risk.fileCards', { count: files.length, files: listed(files) }) });
  }
  if (addedItems(old.backgrounds, next.backgrounds).length > 0) {
    risks.push({ code: 'adds-embeds', message: t('risk.backgrounds') });
  }
  const colors = addedItems(old.oddColors, next.oddColors);
  if (colors.length > 0) {
    risks.push({ code: 'adds-html', message: t('risk.canvasColor', { colors: listed(colors) }) });
  }
  return risks;
}

function baseRisks(before: string, after: string, parseYaml: (yaml: string) => unknown, isKnownUrl: (url: string) => boolean): RiskFlag[] {
  const old = parseBase(before, parseYaml);
  const next = parseBase(after, parseYaml);
  const oldStrings = strings(old);
  const nextStrings = strings(next);
  if (oldStrings === null || nextStrings === null) {
    // Too large to decode (YAML aliases or padding): treat it as a change of everything, and look at the raw text
    // for what can be seen there, conservatively, since a function that was already there cannot be told apart.
    const risks = activeContentRisks(before, after, isKnownUrl);
    risks.push({ code: 'changes-scope', message: t('risk.baseTooLarge') });
    const found: Array<[RegExp, RiskFlag]> = [
      [READS_VAULT, { code: 'reads-vault', message: t('risk.baseReadsVault') }],
      [LOADS_IMAGES, { code: 'adds-embeds', message: t('risk.baseImages') }],
      [RENDERS_HTML, { code: 'adds-html', message: t('risk.baseHtml') }],
    ];
    for (const [pattern, risk] of found) {
      if (pattern.test(after) && !risks.some((known) => known.code === risk.code)) {
        risks.push(risk);
      }
    }
    return risks;
  }
  // Every string of a base, decoded: formulas, filters, names and the values in them.
  const risks = activeContentRisks(oldStrings.join('\n'), nextStrings.join('\n'), isKnownUrl);
  if (scope(old) !== scope(next)) {
    risks.push({ code: 'changes-scope', message: t('risk.baseScope') });
  }
  // A new or changed formula with one of these functions counts, not only one more of them.
  const adds = (pattern: RegExp): boolean => addedItems(oldStrings.filter((text) => pattern.test(text)), nextStrings.filter((text) => pattern.test(text))).length > 0;
  if (adds(READS_VAULT)) {
    risks.push({ code: 'reads-vault', message: t('risk.baseReadsVault') });
  }
  // image() and html() build their content from values, so they are flagged even without a literal tag or address.
  if (adds(LOADS_IMAGES) && !risks.some((risk) => risk.code === 'adds-embeds')) {
    risks.push({ code: 'adds-embeds', message: t('risk.baseImages') });
  }
  if (adds(RENDERS_HTML) && !risks.some((risk) => risk.code === 'adds-html')) {
    risks.push({ code: 'adds-html', message: t('risk.baseHtml') });
  }
  return risks;
}

function parseBase(text: string, parseYaml: (yaml: string) => unknown): Record<string, unknown> {
  try {
    const parsed = text.trim() ? parseYaml(text) : {};
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * What decides which notes and values a base shows: everything except view
 * names, sizes and the display names of properties. Filters, formulas,
 * columns, sorting, grouping, limits and summaries all count.
 */
function scope(config: Record<string, unknown>): string {
  const views = Array.isArray(config.views) ? config.views.filter(isRecord) : [];
  const properties = isRecord(config.properties) ? config.properties : {};
  const shown = {
    ...config,
    properties: Object.fromEntries(Object.entries(properties).map(([key, value]) => [key, isRecord(value) ? { ...value, displayName: null } : value])),
    views: views.map((view) => Object.fromEntries(Object.entries(view).filter(([key]) => !COSMETIC_VIEW_KEYS.has(key)))),
  };
  return canonical(shown, { left: MAX_BASE_NODES }) ?? '\u0000too large';
}

/** A stable text form of a parsed YAML value; null beyond the budget of values or the depth limit. */
function canonical(value: unknown, budget: { left: number }, depth = 0): string | null {
  if (--budget.left < 0 || depth > MAX_BASE_DEPTH) {
    return null;
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => canonical(item, budget, depth + 1));
    return items.includes(null) ? null : `[${items.join(',')}]`;
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => {
        const item = canonical(value[key], budget, depth + 1);
        return item === null ? null : `${JSON.stringify(key)}:${item}`;
      });
    return entries.includes(null) ? null : `{${entries.join(',')}}`;
  }
  return JSON.stringify(value ?? null) ?? 'null';
}

/** All keys and string values of a parsed YAML value, depth first; null beyond the budget of values or the depth limit. */
function strings(value: unknown, out: string[] = [], budget = { left: MAX_BASE_NODES }, depth = 0): string[] | null {
  if (--budget.left < 0 || depth > MAX_BASE_DEPTH) {
    return null;
  }
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      if (strings(item, out, budget, depth + 1) === null) {
        return null;
      }
    }
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      if (strings(item, out, budget, depth + 1) === null) {
        return null;
      }
    }
  }
  return out;
}

function listed(items: string[]): string {
  return items.slice(0, LISTED).join(', ') + (items.length > LISTED ? ', …' : '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
