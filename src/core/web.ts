/**
 * Pure helpers for the web research tools: URL checks and URL provenance.
 */

/** Maximum length of a URL the agent may fetch. */
export const MAX_URL_LENGTH = 2000;

/**
 * Tells whether a URL points to this machine or a private network.
 *
 * @param url - Parsed URL.
 * @returns `true` for loopback and private IPv4 addresses, IPv6 loopback/link-local and `.local` hosts.
 */
export function isLocalUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host === '::1' || host === '::' || host.endsWith('.local') || host.endsWith('.localhost') || host.endsWith('.internal')) {
    return true;
  }
  if (host.includes(':')) {
    // IPv6: link-local, unique local and IPv4-mapped loopback.
    return host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('::ffff:127.') || host.startsWith('::ffff:10.') || host.startsWith('::ffff:192.168.');
  }
  const parts = host.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return a === 0 || a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

/**
 * Checks whether the agent may fetch a URL at all: absolute http(s), not too
 * long, no credentials and not on this machine or the local network.
 *
 * @param raw - URL as the model wrote it.
 * @returns The parsed URL, or `null` if it must not be fetched.
 */
export function parseFetchableUrl(raw: string): URL | null {
  if (typeof raw !== 'string' || raw.length > MAX_URL_LENGTH) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || isLocalUrl(url)) {
    return null;
  }
  return url;
}

/**
 * Normalizes a URL for comparisons: no fragment, lower-case host, no
 * trailing slash on the path.
 *
 * @param raw - URL text.
 * @returns Normalized URL, or the trimmed input if it does not parse.
 */
export function normalizeUrl(raw: string): string {
  try {
    const url = new URL(raw.trim());
    url.hash = '';
    url.hostname = url.hostname.toLowerCase();
    let text = url.toString();
    if (text.endsWith('/') && url.pathname !== '/') {
      text = text.slice(0, -1);
    }
    return text.replace(/\/$/, '');
  } catch {
    return raw.trim();
  }
}

/**
 * Finds http(s) URLs in free text (chat messages, notes, search results).
 *
 * @param text - Any text.
 * @returns URLs without trailing punctuation, in order of appearance.
 */
export function extractUrls(text: string): string[] {
  const urls: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'`)\]]+/g)) {
    urls.push(match[0].replace(/[.,;:!?]+$/, ''));
  }
  return urls;
}

/**
 * URL provenance check: the agent may only fetch pages whose address it did
 * not make up itself. A URL qualifies when it appeared in a search result, in
 * the user's own messages or in a shared note. This stops a prompt injection
 * from smuggling note content out by encoding it into a URL.
 *
 * @param url - URL the agent wants to fetch.
 * @param known - URLs from search results, user messages and shared notes.
 * @returns `true` if the URL is known.
 */
export function isKnownUrl(url: string, known: Iterable<string>): boolean {
  const wanted = normalizeUrl(url);
  for (const candidate of known) {
    if (normalizeUrl(candidate) === wanted) {
      return true;
    }
  }
  return false;
}

/**
 * Extracts the target of a DuckDuckGo result link (`//duckduckgo.com/l/?uddg=…`).
 *
 * @param href - The link's `href` attribute.
 * @returns The target URL, or `null` for ads and unparseable links.
 */
export function decodeDuckDuckGoHref(href: string): string | null {
  try {
    const url = new URL(href, 'https://duckduckgo.com');
    if (url.hostname.endsWith('duckduckgo.com') && url.pathname.startsWith('/l/')) {
      const target = url.searchParams.get('uddg');
      return target && /^https?:\/\//.test(target) ? target : null;
    }
    if (url.hostname.endsWith('duckduckgo.com')) {
      return null;
    }
    return /^https?:$/.test(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Collapses whitespace in extracted page text: at most one blank line, no
 * trailing spaces.
 *
 * @param text - Raw extracted text.
 * @returns Tidied text.
 */
export function tidyText(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
