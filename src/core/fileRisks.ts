/**
 * Risks of edits to canvases and bases. Their text is JSON or YAML, where
 * escapes such as `\u0068ttps` or `\n` hide what Obsidian renders from
 * checks on the raw text. These checks look at the decoded content instead:
 * the Markdown of text cards, the addresses of link cards, the files cards
 * show, and every string of a base, plus what decides which notes and values
 * a base shows.
 */
import { t } from '../i18n';
import { activeContentRisks, type RiskFlag } from './editValidator';

/** Most items named in one risk message. */
const LISTED = 5;

/** Base functions that read other notes than the ones listed (`file("Path")`, `file.properties`). */
const READS_VAULT = /\bfile\s*\(|\bfile\.properties\b/g;

/** Base functions that load images or render HTML when the base is shown. */
const LOADS_IMAGES = /\bimage\s*\(/g;
const RENDERS_HTML = /\bhtml\s*\(/g;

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
  /** The Markdown of all text cards, ordered by card id. */
  markdown: string;
  /** Addresses of link cards. */
  urls: string[];
  /** Files shown by file cards, with their subpath. */
  files: string[];
  /** Background images of groups. */
  backgrounds: string[];
}

function canvasContent(text: string): CanvasContent {
  const content: CanvasContent = { markdown: '', urls: [], files: [], backgrounds: [] };
  let data: unknown;
  try {
    data = text.trim() ? JSON.parse(text) : {};
  } catch {
    return content;
  }
  if (!isRecord(data) || !Array.isArray(data.nodes)) {
    return content;
  }
  const nodes = (data.nodes as unknown[]).filter(isRecord).sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const texts: string[] = [];
  for (const node of nodes) {
    if (node.type === 'text' && typeof node.text === 'string') {
      texts.push(node.text);
    } else if (node.type === 'link' && typeof node.url === 'string') {
      content.urls.push(node.url.trim());
    } else if (node.type === 'file' && typeof node.file === 'string') {
      content.files.push(`${node.file}${typeof node.subpath === 'string' ? node.subpath : ''}`);
    }
    if (typeof node.background === 'string' && node.background.trim()) {
      content.backgrounds.push(node.background.trim());
    }
  }
  content.markdown = texts.join('\n\n');
  return content;
}

function canvasRisks(before: string, after: string, isKnownUrl: (url: string) => boolean): RiskFlag[] {
  const old = canvasContent(before);
  const next = canvasContent(after);
  // Text cards are Markdown that Obsidian renders: the same checks as for a note.
  const risks = activeContentRisks(old.markdown, next.markdown, isKnownUrl);
  const urls = added(old.urls, next.urls).filter((url) => !isKnownUrl(url));
  if (urls.length > 0) {
    // Obsidian shows a link card as the web page itself.
    risks.push({ code: 'adds-urls', message: t('risk.linkCards', { count: urls.length, urls: listed(urls) }) });
  }
  const files = added(old.files, next.files);
  if (files.length > 0) {
    risks.push({ code: 'adds-embeds', message: t('risk.fileCards', { count: files.length, files: listed(files) }) });
  }
  if (added(old.backgrounds, next.backgrounds).length > 0) {
    risks.push({ code: 'adds-embeds', message: t('risk.backgrounds') });
  }
  return risks;
}

function baseRisks(before: string, after: string, parseYaml: (yaml: string) => unknown, isKnownUrl: (url: string) => boolean): RiskFlag[] {
  const old = parseBase(before, parseYaml);
  const next = parseBase(after, parseYaml);
  const oldStrings = strings(old).join('\n');
  const nextStrings = strings(next).join('\n');
  // Every string of a base, decoded: formulas, filters, names and the values in them.
  const risks = activeContentRisks(oldStrings, nextStrings, isKnownUrl);
  if (scope(old) !== scope(next)) {
    risks.push({ code: 'changes-scope', message: t('risk.baseScope') });
  }
  if (count(nextStrings, READS_VAULT) > count(oldStrings, READS_VAULT)) {
    risks.push({ code: 'reads-vault', message: t('risk.baseReadsVault') });
  }
  // image() and html() build their content from values, so they are flagged even without a literal tag or address.
  if (count(nextStrings, LOADS_IMAGES) > count(oldStrings, LOADS_IMAGES) && !risks.some((risk) => risk.code === 'adds-embeds')) {
    risks.push({ code: 'adds-embeds', message: t('risk.baseImages') });
  }
  if (count(nextStrings, RENDERS_HTML) > count(oldStrings, RENDERS_HTML) && !risks.some((risk) => risk.code === 'adds-html')) {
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

/** What decides which notes and values a base shows: filters, formulas and the columns of each view. */
function scope(config: Record<string, unknown>): string {
  const views = Array.isArray(config.views) ? config.views.filter(isRecord) : [];
  return JSON.stringify({
    filters: config.filters ?? null,
    formulas: config.formulas ?? null,
    views: views.map((view) => ({ filters: view.filters ?? null, order: view.order ?? null })),
  });
}

/** All keys and string values of a parsed YAML value, depth first. */
function strings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 50) {
    return out;
  }
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      strings(item, out, depth + 1);
    }
  } else if (isRecord(value)) {
    for (const [key, item] of Object.entries(value)) {
      out.push(key);
      strings(item, out, depth + 1);
    }
  }
  return out;
}

/** Items of `after` that `before` does not have (counting repeats). */
function added(before: string[], after: string[]): string[] {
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

function listed(items: string[]): string {
  return items.slice(0, LISTED).join(', ') + (items.length > LISTED ? ', …' : '');
}

function count(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
