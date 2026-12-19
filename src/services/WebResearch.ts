import { Platform, requestUrl, type App } from 'obsidian';
import { decodeDuckDuckGoHref, isPrivateAddress, parseFetchableUrl, tidyText } from '../core/web';
import { BlockedTargetError, fetchChecked, PRE_CONNECT_ERRORS, type PageFetcherDeps } from './pageFetcher';
import { t } from '../i18n';
import type { ScopedAgentSettings } from '../settings';

/** One search hit. */
export interface SearchResult {
  /** Page title. */
  title: string;
  /** Page address. */
  url: string;
  /** Short excerpt from the search engine. */
  snippet: string;
}

/** A fetched web page reduced to text. */
export interface FetchedPage {
  /** Final address. */
  url: string;
  /** Page title. */
  title: string;
  /** Readable text, possibly truncated. */
  text: string;
  /** Total length of the extracted text before truncation. */
  totalChars: number;
}

/** Failure with a message for the model and one for the chat. */
export class WebError extends Error {
  /**
   * @param message - English explanation for the model.
   * @param userMessage - Short text for the chat in the UI language.
   */
  constructor(message: string, readonly userMessage: string) {
    super(message);
    this.name = 'WebError';
  }
}

const MAX_DOWNLOAD_CHARS = 2_000_000;
const REMOVED_ELEMENTS = 'script, style, noscript, template, svg, canvas, iframe, object, embed, nav, footer, header, aside, form, button, select, dialog';
const BLOCK_ELEMENTS = new Set(['P', 'DIV', 'SECTION', 'ARTICLE', 'MAIN', 'LI', 'UL', 'OL', 'TR', 'TABLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'BR', 'HR', 'DD', 'DT', 'FIGCAPTION']);

/**
 * The plugin's own web research for providers without built-in web tools
 * (llama.cpp, Strata, OpenRouter, …). Searches go to the backend chosen in
 * the settings; pages are downloaded through Obsidian's `requestUrl` and
 * reduced to plain text, so no script of the page ever runs.
 */
export class WebResearch {
  /**
   * @param app - The Obsidian app (secret storage).
   * @param settings - Returns the current settings.
   */
  constructor(private readonly app: App, private readonly settings: () => ScopedAgentSettings) {}

  /**
   * Tells whether a search backend is configured completely.
   *
   * @returns `null` when ready, otherwise a short reason in the UI language.
   */
  problem(): string | null {
    const web = this.settings().web;
    switch (web.provider) {
      case 'none':
        return t('web.problem.none');
      case 'searxng':
        return parseUrl(web.searxngUrl) ? null : t('web.problem.searxng');
      case 'brave':
      case 'tavily':
        return this.apiKey() ? null : t('web.problem.key');
      case 'duckduckgo':
        return null;
    }
  }

  /**
   * Runs a web search.
   *
   * @param query - Search terms.
   * @returns Up to the configured number of results.
   * @throws {WebError} If the backend is not configured or fails.
   */
  async search(query: string): Promise<SearchResult[]> {
    const problem = this.problem();
    if (problem) {
      throw new WebError('Web search is not configured. Tell the user to choose a search provider in the plugin settings.', problem);
    }
    const web = this.settings().web;
    const max = web.maxResults;
    let results: SearchResult[];
    switch (web.provider) {
      case 'searxng':
        results = await this.searchSearxng(web.searxngUrl, query);
        break;
      case 'brave':
        results = await this.searchBrave(query, max);
        break;
      case 'tavily':
        results = await this.searchTavily(query, max);
        break;
      default:
        results = await this.searchDuckDuckGo(query);
        break;
    }
    const seen = new Set<string>();
    return results
      .filter((result) => parseFetchableUrl(result.url) !== null)
      .filter((result) => {
        if (seen.has(result.url)) {
          return false;
        }
        seen.add(result.url);
        return true;
      })
      .slice(0, max)
      .map((result) => ({ title: oneLine(result.title).slice(0, 200) || result.url, url: result.url, snippet: oneLine(result.snippet).slice(0, 400) }));
  }

  /**
   * Downloads a page and reduces it to readable text.
   *
   * @param rawUrl - Address of the page.
   * @param offset - Character offset to continue reading a long page.
   * @returns The page text.
   * @throws {WebError} For blocked addresses, HTTP errors and unsupported content.
   */
  async fetchPage(rawUrl: string, offset = 0): Promise<FetchedPage> {
    const url = parseFetchableUrl(rawUrl);
    if (!url) {
      throw new WebError('That address cannot be fetched (only public http/https pages are allowed).', t('web.error.blocked'));
    }
    const response = await this.requestPage(url, { Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5' });
    if (response.status >= 400) {
      throw new WebError(`The page returned HTTP ${response.status}.`, t('web.error.http', { status: response.status }));
    }
    const type = (response.headers['content-type'] ?? response.headers['Content-Type'] ?? '').toLowerCase();
    const body = response.text.slice(0, MAX_DOWNLOAD_CHARS);
    let title = url.hostname;
    let text: string;
    if (type.includes('html') || (!type && /^\s*</.test(body))) {
      const doc = new DOMParser().parseFromString(body, 'text/html');
      title = oneLine(doc.title) || title;
      doc.querySelectorAll(REMOVED_ELEMENTS).forEach((node) => node.remove());
      const root = doc.querySelector('article') ?? doc.querySelector('main') ?? doc.querySelector('[role="main"]') ?? doc.body;
      text = root ? tidyText(domToText(root)) : '';
    } else if (type.startsWith('text/') || type.includes('json') || type.includes('xml') || type.includes('markdown')) {
      text = tidyText(body);
    } else {
      throw new WebError(`Unsupported content type "${type || 'unknown'}". Only web pages and text can be read.`, t('web.error.type'));
    }
    if (!text) {
      throw new WebError('The page contains no readable text (it may need JavaScript).', t('web.error.empty'));
    }
    const max = this.settings().web.maxPageChars;
    const start = Math.max(0, Math.min(Math.floor(offset), text.length));
    return { url: response.url, title, text: text.slice(start, start + max), totalChars: text.length };
  }

  /**
   * Fetches a page the agent asked for. On the desktop every address and
   * redirect is checked before it is contacted (see {@link fetchChecked}).
   * Obsidian's own request function is used only on mobile, and on the
   * desktop when Node could not connect at all (networks that need a
   * proxy); then the name is resolved and checked first, but redirects
   * cannot be checked.
   */
  private async requestPage(url: URL, headers: Record<string, string>): Promise<{ status: number; text: string; headers: Record<string, string>; url: string }> {
    const deps = nodeFetcherDeps();
    if (deps) {
      try {
        return await fetchChecked(url, { 'user-agent': navigator.userAgent, ...headers }, deps, { maxBytes: MAX_DOWNLOAD_CHARS * 2 });
      } catch (error) {
        if (error instanceof BlockedTargetError) {
          console.warn('[scoped-agent]', error.message);
          throw new WebError('That address or one it redirects to is local or private and cannot be fetched.', t('web.error.blocked'));
        }
        const code = (error as { code?: unknown }).code;
        if (typeof code !== 'string' || !PRE_CONNECT_ERRORS.has(code)) {
          console.warn('[scoped-agent] Web request failed', error);
          throw new WebError('The request failed (network error or the site refused the connection).', t('web.error.network'));
        }
        if (await resolvesToPrivate(url.hostname, deps)) {
          throw new WebError('That address is local or private and cannot be fetched.', t('web.error.blocked'));
        }
      }
    }
    const response = await this.request(url.toString(), headers);
    return { ...response, url: url.toString() };
  }

  private apiKey(): string | null {
    const secret = this.settings().web.apiKeySecret;
    return secret ? this.app.secretStorage.getSecret(secret) : null;
  }

  private async request(url: string, headers: Record<string, string>, method = 'GET', body?: string): Promise<{ status: number; text: string; headers: Record<string, string> }> {
    try {
      const response = await requestUrl({ url, method, headers, body, throw: false });
      return { status: response.status, text: response.text, headers: response.headers };
    } catch (error) {
      console.warn('[scoped-agent] Web request failed', error);
      throw new WebError('The request failed (network error or the site refused the connection).', t('web.error.network'));
    }
  }

  private async searchDuckDuckGo(query: string): Promise<SearchResult[]> {
    const response = await this.request(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, { Accept: 'text/html' });
    if (response.status >= 400) {
      throw new WebError(`DuckDuckGo returned HTTP ${response.status}.`, t('web.error.ddg'));
    }
    const doc = new DOMParser().parseFromString(response.text, 'text/html');
    const results: SearchResult[] = [];
    doc.querySelectorAll('.result').forEach((element) => {
      if (element.classList.contains('result--ad')) {
        return;
      }
      const link = element.querySelector('a.result__a');
      const url = link ? decodeDuckDuckGoHref(link.getAttribute('href') ?? '') : null;
      if (link && url) {
        results.push({ title: link.textContent ?? url, url, snippet: element.querySelector('.result__snippet')?.textContent ?? '' });
      }
    });
    if (results.length === 0 && /anomaly|captcha|unusual traffic/i.test(response.text)) {
      throw new WebError('DuckDuckGo blocked the automated search. Tell the user to configure another search provider.', t('web.error.ddg'));
    }
    return results;
  }

  private async searchSearxng(base: string, query: string): Promise<SearchResult[]> {
    const url = `${base.replace(/\/+$/, '')}/search?q=${encodeURIComponent(query)}&format=json`;
    const response = await this.request(url, { Accept: 'application/json' });
    if (response.status >= 400) {
      throw new WebError(`SearXNG returned HTTP ${response.status}.`, t('web.error.searxng', { status: response.status }));
    }
    const json = parseJson(response.text) as { results?: Array<{ title?: string; url?: string; content?: string }> } | null;
    return (json?.results ?? []).map((item) => ({ title: item.title ?? '', url: item.url ?? '', snippet: item.content ?? '' }));
  }

  private async searchBrave(query: string, max: number): Promise<SearchResult[]> {
    const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${max}`;
    const response = await this.request(url, { Accept: 'application/json', 'X-Subscription-Token': this.apiKey() ?? '' });
    if (response.status >= 400) {
      throw new WebError(`Brave Search returned HTTP ${response.status}.`, t('web.error.provider', { name: 'Brave', status: response.status }));
    }
    const json = parseJson(response.text) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } } | null;
    return (json?.web?.results ?? []).map((item) => ({ title: stripTags(item.title ?? ''), url: item.url ?? '', snippet: stripTags(item.description ?? '') }));
  }

  private async searchTavily(query: string, max: number): Promise<SearchResult[]> {
    const response = await this.request(
      'https://api.tavily.com/search',
      { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey() ?? ''}` },
      'POST',
      JSON.stringify({ query, max_results: max }),
    );
    if (response.status >= 400) {
      throw new WebError(`Tavily returned HTTP ${response.status}.`, t('web.error.provider', { name: 'Tavily', status: response.status }));
    }
    const json = parseJson(response.text) as { results?: Array<{ title?: string; url?: string; content?: string }> } | null;
    return (json?.results ?? []).map((item) => ({ title: item.title ?? '', url: item.url ?? '', snippet: item.content ?? '' }));
  }
}

function domToText(node: Node): string {
  let out = '';
  node.childNodes.forEach((child) => {
    if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent ?? '';
    } else if (child.nodeType === Node.ELEMENT_NODE) {
      const element = child as Element;
      const block = BLOCK_ELEMENTS.has(element.tagName);
      if (block) {
        out += '\n';
      }
      if (/^H[1-6]$/.test(element.tagName)) {
        out += `${'#'.repeat(Number(element.tagName[1]))} `;
      } else if (element.tagName === 'LI') {
        out += '- ';
      }
      out += domToText(element);
      if (block) {
        out += '\n';
      }
    }
  });
  return out;
}

function parseUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function stripTags(text: string): string {
  return text.replace(/<[^>]*>/g, '');
}

/** Node modules for {@link fetchChecked}, or `null` where Node is not available (mobile). */
function nodeFetcherDeps(): PageFetcherDeps | null {
  if (!Platform.isDesktopApp || typeof require !== 'function') {
    return null;
  }
  try {
    // Loaded lazily: these modules only exist in the desktop app.
    const dns = require('node:dns') as typeof import('node:dns');
    const tls = require('node:tls') as typeof import('node:tls') & { getCACertificates?: (type: string) => string[] };
    let ca: string[] | undefined;
    try {
      // Trust the system's certificates too (company proxies), where Node can list them.
      const system = tls.getCACertificates?.('system');
      ca = system && system.length > 0 ? [...tls.rootCertificates, ...system] : undefined;
    } catch {
      ca = undefined;
    }
    return {
      http: require('node:http') as typeof import('node:http'),
      https: require('node:https') as typeof import('node:https'),
      zlib: require('node:zlib') as typeof import('node:zlib'),
      lookup: (hostname, options, callback) => dns.lookup(hostname, { ...options, all: true }, callback),
      ca,
    };
  } catch {
    return null;
  }
}

/** Resolves a name and tells whether any address is private; `false` if it cannot be resolved here. */
function resolvesToPrivate(hostname: string, deps: PageFetcherDeps): Promise<boolean> {
  return new Promise((resolve) => {
    deps.lookup(hostname, { all: true }, (error, addresses) => {
      resolve(!error && Array.isArray(addresses) && addresses.some((entry) => isPrivateAddress(entry.address)));
    });
  });
}
