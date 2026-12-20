import type { ResearchItem, WebLink } from '../types';

/** The fields of an Anthropic content block this module reads. */
type Block = { type?: unknown; [key: string]: unknown };

/**
 * Joins the text blocks of an Anthropic answer. Adjacent text blocks (the API
 * splits text where citations start or end) are concatenated directly; text
 * separated by tool or thinking blocks becomes a new paragraph.
 *
 * @param content - The answer's content blocks.
 * @returns The visible text.
 */
export function joinTextBlocks(content: unknown[]): string {
  let text = '';
  let previousWasText = false;
  for (const raw of content) {
    const block = raw as Block;
    if (block.type === 'text' && typeof block.text === 'string') {
      if (text && !previousWasText && block.text.trim()) {
        text = `${text.replace(/\s+$/, '')}\n\n`;
      }
      text += block.text;
      previousWasText = true;
    } else {
      previousWasText = false;
    }
  }
  return text.trim();
}

/**
 * Lists the server-side web searches and page fetches of an answer, with the
 * pages they returned, so the chat can show where the agent researched.
 *
 * @param content - The answer's content blocks.
 * @returns Research steps in order.
 */
export function extractResearch(content: unknown[]): ResearchItem[] {
  const items = new Map<string, ResearchItem>();
  const order: string[] = [];
  for (const raw of content) {
    const block = raw as Block;
    if (block.type === 'server_tool_use' && typeof block.id === 'string') {
      const input = (typeof block.input === 'object' && block.input !== null ? block.input : {}) as Record<string, unknown>;
      if (block.name === 'web_search') {
        items.set(block.id, { kind: 'search', query: typeof input.query === 'string' ? input.query : '', results: [] });
        order.push(block.id);
      } else if (block.name === 'web_fetch') {
        const url = typeof input.url === 'string' ? input.url : '';
        items.set(block.id, { kind: 'fetch', url, results: [] });
        order.push(block.id);
      }
      continue;
    }
    const toolUseId = typeof block.tool_use_id === 'string' ? block.tool_use_id : '';
    const item = items.get(toolUseId);
    if (!item) {
      continue;
    }
    if (block.type === 'web_search_tool_result') {
      if (Array.isArray(block.content)) {
        item.results = block.content
          .map((result: unknown) => toLink(result as Block))
          .filter((link): link is WebLink => link !== null);
      } else if (typeof block.content === 'object' && block.content !== null) {
        item.error = errorCode((block.content as Block).error_code);
      }
    } else if (block.type === 'web_fetch_tool_result') {
      const result = (typeof block.content === 'object' && block.content !== null ? block.content : {}) as Block;
      if (result.type === 'web_fetch_result' && typeof result.url === 'string') {
        const document = (typeof result.content === 'object' && result.content !== null ? result.content : {}) as Block;
        const title = typeof document.title === 'string' && document.title.trim() ? document.title.trim() : result.url;
        item.url = result.url;
        item.results = isHttpUrl(result.url) ? [{ title, url: result.url }] : [];
      } else {
        item.error = errorCode(result.error_code);
      }
    }
  }
  return order.map((id) => items.get(id)).filter((item): item is ResearchItem => item !== undefined);
}

/** The error code of a failed server tool call, as text; anything that is not a string counts as a plain `error`. */
function errorCode(value: unknown): string {
  return typeof value === 'string' && value !== '' ? value : 'error';
}

function toLink(block: Block): WebLink | null {
  if (block.type !== 'web_search_result' || typeof block.url !== 'string' || !isHttpUrl(block.url)) {
    return null;
  }
  const title = typeof block.title === 'string' && block.title.trim() ? block.title.trim() : block.url;
  return { title, url: block.url };
}

/**
 * Tells whether a string is an absolute http(s) URL.
 *
 * @param value - Candidate URL.
 * @returns `true` for http and https URLs.
 */
export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}
