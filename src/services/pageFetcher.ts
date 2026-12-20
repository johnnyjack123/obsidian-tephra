/** One address from Node's `dns.lookup`; a type only, so nothing is loaded on mobile. */
type LookupAddress = import('node:dns').LookupAddress;
/** The options of Node's `dns.lookup`. */
type LookupOptions = import('node:dns').LookupOptions;
import { isPrivateAddress, parseFetchableUrl } from '../core/web';

/**
 * Fetches public web pages with Node's `http`/`https` (desktop only) so that
 * every hop can be checked before a connection is made:
 * - every resolved address of a host must be public; the check runs inside
 *   the connection's own DNS lookup, so a host cannot resolve to a public
 *   address for the check and to a private one for the connection;
 * - redirects are not followed automatically: each target is checked like
 *   the first address (public http/https, public addresses) before it is
 *   requested.
 * Obsidian's `requestUrl` follows redirects on its own and resolves names
 * without a check, so a public page could redirect the agent to
 * `http://127.0.0.1:…` or a router in the home network.
 */

/** A fetched response. */
export interface CheckedResponse {
  /** HTTP status of the last hop. */
  status: number;
  /** Decoded body, cut at the byte limit. */
  text: string;
  /** Response headers of the last hop, lower-case names. */
  headers: Record<string, string>;
  /** Address of the last hop (after redirects). */
  url: string;
}

/** A target (address or redirect) that must not be contacted. */
export class BlockedTargetError extends Error {
  /**
   * @param target - What was blocked, for the console.
   */
  constructor(target: string) {
    super(`Blocked request to a local or private target: ${target}`);
    this.name = 'BlockedTargetError';
  }
}

type LookupCallback = (error: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;

/** Node modules and policies the fetcher needs; injected so tests can use their own. */
export interface PageFetcherDeps {
  /** `node:http`. */
  http: typeof import('node:http');
  /** `node:https`. */
  https: typeof import('node:https');
  /** A `dns.lookup` compatible resolver. */
  lookup: (hostname: string, options: LookupOptions, callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void) => void;
  /** `node:zlib`, to decode compressed responses; without it, compression is not offered. */
  zlib?: typeof import('node:zlib');
  /** Certificates to trust instead of Node's default list (e.g. plus the system's). */
  ca?: string[];
  /** Whether a resolved address may be contacted; default: public addresses only. */
  allowAddress?: (address: string) => boolean;
  /** Whether a URL may be requested; default: {@link parseFetchableUrl}. */
  allowUrl?: (url: string) => URL | null;
}

/** Limits of one fetch. */
export interface FetchLimits {
  /** Maximum decoded body size in bytes. */
  maxBytes: number;
  /** Maximum redirects to follow. */
  maxRedirects?: number;
  /** Timeout per hop in milliseconds. */
  timeoutMs?: number;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Error codes of connections that failed before any data was exchanged with
 * the server (name resolution, refused, unreachable, timed out). In networks
 * that only reach the web through a proxy, Node cannot connect while
 * Obsidian can; only these errors allow the caller to fall back. A server
 * cannot cause them selectively for Node's connections.
 */
export const PRE_CONNECT_ERRORS = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH']);

/**
 * Fetches a URL with the checks described above.
 *
 * @param start - Address to fetch.
 * @param headers - Request headers.
 * @param deps - Node modules and policies.
 * @param limits - Size, redirect and time limits.
 * @returns The response of the last hop.
 * @throws {BlockedTargetError} If the address or a redirect target is local or private.
 * @throws {Error} With a Node error `code` for network failures.
 */
export async function fetchChecked(start: URL, headers: Record<string, string>, deps: PageFetcherDeps, limits: FetchLimits): Promise<CheckedResponse> {
  const allowUrl = deps.allowUrl ?? parseFetchableUrl;
  const maxRedirects = limits.maxRedirects ?? 5;
  let current = start.toString();
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = allowUrl(current);
    if (!url) {
      throw new BlockedTargetError(current);
    }
    const response = await requestOnce(url, headers, deps, limits);
    const location = response.headers.location;
    if (REDIRECTS.has(response.status) && location) {
      current = new URL(location, url).toString();
      continue;
    }
    return { ...response, url: url.toString() };
  }
  throw Object.assign(new Error('Too many redirects'), { code: 'ETOOMANYREDIRECTS' });
}

/**
 * Wraps a resolver so it refuses hosts with any non-public address.
 *
 * @param deps - Resolver and address policy.
 * @returns A `lookup` function for `http.request`.
 */
export function guardedLookup(deps: Pick<PageFetcherDeps, 'lookup' | 'allowAddress'>): (hostname: string, options: LookupOptions | number, callback: LookupCallback) => void {
  const allow = deps.allowAddress ?? ((address: string) => !isPrivateAddress(address));
  return (hostname, rawOptions, callback) => {
    const options: LookupOptions = typeof rawOptions === 'number' ? { family: rawOptions } : (rawOptions ?? {});
    deps.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        callback(error);
        return;
      }
      const list = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        callback(Object.assign(new Error(`No address for ${hostname}`), { code: 'ENOTFOUND' }));
        return;
      }
      if (list.some((entry) => !allow(entry.address))) {
        callback(new BlockedTargetError(`${hostname} (${list.map((entry) => entry.address).join(', ')})`));
        return;
      }
      if (options.all) {
        callback(null, list);
      } else {
        callback(null, list[0].address, list[0].family);
      }
    });
  };
}

function requestOnce(url: URL, headers: Record<string, string>, deps: PageFetcherDeps, limits: FetchLimits): Promise<Omit<CheckedResponse, 'url'>> {
  const module = url.protocol === 'https:' ? deps.https : deps.http;
  const requestHeaders: Record<string, string> = { ...headers, 'accept-encoding': deps.zlib ? 'gzip, deflate, br' : 'identity' };
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, value?: Omit<CheckedResponse, 'url'>): void => {
      if (settled) {
        return;
      }
      settled = true;
      if (error) {
        reject(error);
      } else if (value) {
        resolve(value);
      }
    };
    const request = module.request(
      url,
      { method: 'GET', headers: requestHeaders, lookup: guardedLookup(deps) as never, ...(deps.ca && url.protocol === 'https:' ? { ca: deps.ca } : {}) },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        const responseHeaders: Record<string, string> = {};
        for (const [key, value] of Object.entries(incoming.headers)) {
          if (typeof value === 'string') {
            responseHeaders[key.toLowerCase()] = value;
          } else if (Array.isArray(value)) {
            responseHeaders[key.toLowerCase()] = value.join(', ');
          }
        }
        if (REDIRECTS.has(status)) {
          incoming.resume();
          finish(null, { status, text: '', headers: responseHeaders });
          request.destroy();
          return;
        }
        let stream: NodeJS.ReadableStream = incoming;
        const encoding = (responseHeaders['content-encoding'] ?? '').toLowerCase().trim();
        if (deps.zlib && encoding) {
          if (encoding === 'gzip' || encoding === 'x-gzip') {
            stream = incoming.pipe(deps.zlib.createGunzip());
          } else if (encoding === 'deflate') {
            stream = incoming.pipe(deps.zlib.createInflate());
          } else if (encoding === 'br') {
            stream = incoming.pipe(deps.zlib.createBrotliDecompress());
          }
        }
        const chunks: Uint8Array[] = [];
        let size = 0;
        const done = (): void => {
          finish(null, { status, text: decode(chunks, responseHeaders['content-type'] ?? ''), headers: responseHeaders });
          request.destroy();
        };
        stream.on('data', (chunk: Uint8Array) => {
          if (size >= limits.maxBytes) {
            return;
          }
          const part = chunk.subarray(0, limits.maxBytes - size);
          chunks.push(part);
          size += part.length;
          if (size >= limits.maxBytes) {
            done();
          }
        });
        stream.on('end', done);
        stream.on('error', (error: Error) => (size > 0 ? done() : finish(error)));
      },
    );
    request.setTimeout(limits.timeoutMs ?? 20_000, () => {
      request.destroy(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
    });
    request.on('error', (error) => finish(error));
    request.end();
  });
}

function decode(chunks: Uint8Array[], contentType: string): string {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const charset = /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}
