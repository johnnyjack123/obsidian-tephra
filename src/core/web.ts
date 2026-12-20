/**
 * Pure helpers for the web research tools: URL checks and URL provenance.
 */

/** Maximum length of a URL the agent may fetch. */
export const MAX_URL_LENGTH = 2000;

/**
 * Name suffixes that only resolve inside a home or company network (or are
 * reserved and never public).
 */
const PRIVATE_SUFFIXES = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'home.arpa', 'corp', 'private', 'localdomain', 'box', 'test', 'invalid', 'arpa'];

/** Public names that are known to resolve to this machine. */
const LOOPBACK_DOMAINS = ['localtest.me', 'lvh.me', 'vcap.me', 'lacolhost.com', 'readme.localtest.me', 'traefik.me'];

/**
 * Tells whether a URL points to this machine or a private network. Works on
 * the host name alone (see {@link isPrivateAddress} for resolved addresses):
 * private and special IPv4 ranges, IPv6 loopback, link-local, unique local
 * and site-local addresses, IPv6 addresses that embed a private IPv4 address
 * (mapped, compatible, NAT64, 6to4), names with a trailing dot, names without
 * a dot (intranet hosts such as `http://wiki/`), private suffixes such as
 * `.lan`, `.home.arpa` or `fritz.box`, and wildcard DNS names that embed a
 * private address (`127.0.0.1.nip.io`, `10-0-0-1.sslip.io`).
 *
 * @param url - Parsed URL.
 * @returns `true` if the host is or may be local.
 */
export function isLocalUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (host.length === 0) {
    return true;
  }
  if (host.includes(':')) {
    return isPrivateAddress(host);
  }
  if (/^[\d.]+$/.test(host)) {
    // URL parsing already turned every numeric form (127.1, 0x7f000001, 2130706433) into dotted quads.
    return isPrivateAddress(host);
  }
  if (!host.includes('.')) {
    return true;
  }
  if (PRIVATE_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`))) {
    return true;
  }
  if (LOOPBACK_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    return true;
  }
  return embedsPrivateIpv4(host);
}

/**
 * Tells whether an IP address (as text) belongs to this machine, a private
 * network or a special-purpose range that is never a public web server.
 *
 * @param address - IPv4 address in dotted form or IPv6 address (brackets allowed).
 * @returns `true` for private and special addresses, and for anything that does not parse.
 */
export function isPrivateAddress(address: string): boolean {
  const value = address.replace(/^\[|\]$/g, '').toLowerCase();
  if (value.includes(':')) {
    const words = parseIpv6(value);
    return words === null ? true : isPrivateIpv6(words);
  }
  const octets = parseIpv4(value);
  return octets === null ? true : isPrivateIpv4(octets);
}

function parseIpv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return null;
  }
  const octets = parts.map(Number);
  return octets.some((octet) => octet > 255) ? null : octets;
}

function isPrivateIpv4([a, b, c]: number[]): boolean {
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  );
}

/** Parses an IPv6 address into eight 16-bit words (an embedded IPv4 tail is allowed). */
function parseIpv6(text: string): number[] | null {
  let value = text.split('%')[0];
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(value);
  if (v4) {
    const octets = parseIpv4(v4[1]);
    if (!octets) {
      return null;
    }
    value = `${value.slice(0, -v4[1].length)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const halves = value.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 1)) {
    return null;
  }
  const words = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (words.some((word) => !/^[0-9a-f]{1,4}$/.test(word))) {
    return null;
  }
  return words.map((word) => parseInt(word, 16));
}

function isPrivateIpv6(w: number[]): boolean {
  const embedded = (high: number, low: number): boolean => isPrivateIpv4([high >> 8, high & 0xff, low >> 8, low & 0xff]);
  const zeroUntil = (index: number): boolean => w.slice(0, index).every((word) => word === 0);
  if (zeroUntil(8) || (zeroUntil(7) && w[7] === 1)) {
    // Unspecified (::) and loopback (::1).
    return true;
  }
  if (zeroUntil(5) && (w[5] === 0xffff || w[5] === 0)) {
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d).
    return embedded(w[6], w[7]);
  }
  if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((word) => word === 0)) {
    // NAT64 (64:ff9b::a.b.c.d).
    return embedded(w[6], w[7]);
  }
  if (w[0] === 0x2002) {
    // 6to4 (2002:aabb:ccdd::).
    return embedded(w[1], w[2]);
  }
  return (
    (w[0] & 0xfe00) === 0xfc00 || // unique local fc00::/7
    (w[0] & 0xffc0) === 0xfe80 || // link-local fe80::/10
    (w[0] & 0xffc0) === 0xfec0 || // site-local fec0::/10
    (w[0] & 0xff00) === 0xff00 || // multicast
    (w[0] === 0x2001 && w[1] === 0x0db8) || // documentation
    (w[0] === 0x0100 && w.slice(1, 4).every((word) => word === 0)) // discard prefix
  );
}

/** Wildcard DNS names such as `127.0.0.1.nip.io` or `10-0-0-1.sslip.io` resolve to the address they contain. */
function embedsPrivateIpv4(host: string): boolean {
  const labels = host.split('.');
  for (let i = 0; i + 4 <= labels.length; i++) {
    const octets = parseIpv4(labels.slice(i, i + 4).join('.'));
    if (octets && isPrivateIpv4(octets)) {
      return true;
    }
  }
  for (const label of labels) {
    const dashed = /(?:^|-)(\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3})$/.exec(label);
    const octets = dashed ? parseIpv4(dashed[1].replace(/-/g, '.')) : null;
    if (octets && isPrivateIpv4(octets)) {
      return true;
    }
  }
  // Other encodings (e.g. hex labels) are caught when the resolved address is checked before fetching.
  return false;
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
  return rawUrls(text).map(trimUrl);
}

/** URL-like runs in a text, including trailing punctuation and parentheses. */
function rawUrls(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s<>"'`\]]+/g)].map((match) => match[0]);
}

/**
 * Removes what follows a URL in prose: trailing punctuation and closing
 * parentheses that have no opening partner inside the URL (so
 * `…/wiki/Java_(Programmiersprache)` keeps its parenthesis, `(see https://x.org)` loses it).
 */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const trimmed = url.replace(/[.,;:!?*_~]+$/, '');
    if (trimmed.endsWith(')') && count(trimmed, '(') < count(trimmed, ')')) {
      url = trimmed.slice(0, -1);
      continue;
    }
    if (trimmed === url) {
      return url;
    }
    url = trimmed;
  }
}

function count(text: string, char: string): number {
  return text.split(char).length - 1;
}

/**
 * Every form in which a URL may appear in a text, for the provenance check:
 * the cleaned URL and, when they differ, the run as written including
 * trailing punctuation (`https://example.org/wow!` may really end with `!`).
 * Each candidate occurs literally in the text.
 *
 * @param text - Any text.
 * @returns Candidate URLs.
 */
export function urlCandidates(text: string): string[] {
  const candidates = new Set<string>();
  for (const raw of rawUrls(text)) {
    const clean = trimUrl(raw);
    candidates.add(clean);
    let partial = raw;
    while (partial.length > clean.length) {
      candidates.add(partial);
      partial = partial.slice(0, -1);
    }
  }
  return [...candidates];
}

/**
 * URLs that a change created: present after it, absent before. Used to
 * remember addresses the agent wrote into a note, so they never count as
 * coming from the user (see {@link isKnownUrl}), and to ask before the agent
 * adds addresses. Detected on the whole text, so an address assembled from
 * several small edits, or from an edit and the text next to it, is found too.
 *
 * @param before - Note text before the change.
 * @param after - Note text after the change.
 * @param forms - `clean` lists each address once as it would be read; `all` also lists the forms with trailing punctuation (see {@link urlCandidates}), so none of them can be fetched.
 * @returns Normalized URLs that are new.
 */
export function introducedUrls(before: string, after: string, forms: 'clean' | 'all' = 'clean'): string[] {
  const old = new Set(urlCandidates(before).map(normalizeUrl));
  const current = forms === 'all' ? urlCandidates(after) : extractUrls(after);
  return [...new Set(current.map(normalizeUrl))].filter((url) => !old.has(url));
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
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
