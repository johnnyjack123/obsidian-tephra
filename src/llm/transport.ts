import { Platform } from 'obsidian';
import { isLocalUrl } from '../core/web';
import { obsidianFetch } from './http';

/** How a request was actually sent. */
export type TransportKind = 'fetch' | 'node' | 'buffered';

/** Fetch-compatible function. */
export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Remembers per origin which transport worked, so a server that blocks
 * browser requests (missing CORS headers, origin checks) costs only one
 * failed attempt per Obsidian session.
 */
const preferred = new Map<string, TransportKind>();

/**
 * Creates the fetch used for model requests. It returns real streaming
 * responses where possible and falls back step by step:
 *
 * 1. Local servers on desktop: Node's `http` module. It sends no `Origin`
 *    header, so servers without CORS setup (Strata, LM Studio) accept it.
 * 2. Everything else: the browser `fetch` (system proxy aware, streams).
 *    Anthropic and OpenRouter allow it via CORS.
 * 3. If that is blocked: Node's `http`/`https` on desktop.
 * 4. Last resort: Obsidian's `requestUrl`, which works everywhere but
 *    delivers the answer in one piece (no streaming).
 *
 * @returns A fetch-compatible function.
 */
export function createStreamingFetch(): FetchLike {
  return async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const origin = url.origin;
    const order = transportOrder(url);
    const remembered = preferred.get(origin);
    const attempts = remembered ? [remembered, ...order.filter((kind) => kind !== remembered)] : order;

    let lastError: unknown = null;
    for (const kind of attempts) {
      if (init?.signal?.aborted) {
        throw new DOMException('The request was aborted.', 'AbortError');
      }
      try {
        const response = await send(kind, input, init);
        // A 403 to a local server from the browser usually means "foreign Origin": try the next transport.
        if (kind === 'fetch' && response.status === 403 && isLocalUrl(url) && attempts.length > 1) {
          lastError = new Error('Forbidden for browser origin');
          continue;
        }
        preferred.set(origin, kind);
        return response;
      } catch (error) {
        if (isAbort(error)) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new TypeError('Network request failed');
  };
}

function transportOrder(url: URL): TransportKind[] {
  const node = nodeAvailable();
  if (isLocalUrl(url)) {
    return node ? ['node', 'buffered'] : ['fetch', 'buffered'];
  }
  return node ? ['fetch', 'node', 'buffered'] : ['fetch', 'buffered'];
}

function send(kind: TransportKind, input: string | URL | Request, init?: RequestInit): Promise<Response> {
  switch (kind) {
    case 'fetch':
      return window.fetch(input, init);
    case 'node':
      return nodeFetch(input, init);
    case 'buffered':
      return obsidianFetch(input, init);
  }
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException ? error.name === 'AbortError' : error instanceof Error && error.name === 'AbortError';
}

/** The part of `node:http` and `node:https` the Node transport uses. */
type NodeHttp = Pick<typeof import('node:http'), 'request'>;

async function nodeModule(protocol: string): Promise<NodeHttp | null> {
  if (!Platform.isDesktop) {
    return null;
  }
  try {
    // Loaded lazily: these modules only exist in the desktop app.
    return protocol === 'https:' ? await import('node:https') : await import('node:http');
  } catch {
    return null;
  }
}

function nodeAvailable(): boolean {
  return Platform.isDesktop;
}

/**
 * Minimal streaming fetch on top of Node's `http`/`https`.
 *
 * @param input - URL or request.
 * @param init - Fetch options (method, headers, string body, signal).
 * @returns A response whose body streams the server's chunks.
 */
async function nodeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const http = await nodeModule(url.protocol);
  if (!http) {
    throw new TypeError('Node transport unavailable');
  }
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, key) => {
    if (key !== 'content-length' && key !== 'host' && key !== 'origin') {
      headers[key] = value;
    }
  });
  const body = typeof init?.body === 'string' ? init.body : init?.body ? await new Response(init.body).text() : undefined;
  if (body !== undefined) {
    headers['content-length'] = String(new TextEncoder().encode(body).length);
  }

  return new Promise<Response>((resolve, reject) => {
    const request = http.request(url, { method: init?.method ?? 'GET', headers }, (incoming) => {
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (typeof value === 'string') {
          responseHeaders.set(key, value);
        } else if (Array.isArray(value)) {
          responseHeaders.set(key, value.join(', '));
        }
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          incoming.on('data', (chunk: Uint8Array) => controller.enqueue(new Uint8Array(chunk)));
          incoming.on('end', () => controller.close());
          incoming.on('error', (error) => controller.error(error));
        },
        cancel() {
          incoming.destroy();
        },
      });
      const status = incoming.statusCode ?? 500;
      const noBody = status === 204 || status === 304;
      resolve(new Response(noBody ? null : stream, { status, statusText: incoming.statusMessage, headers: responseHeaders }));
    });
    request.on('error', (error) => reject(error));
    const signal = init?.signal;
    if (signal) {
      if (signal.aborted) {
        request.destroy();
        reject(new DOMException('The request was aborted.', 'AbortError'));
        return;
      }
      signal.addEventListener(
        'abort',
        () => {
          request.destroy(new DOMException('The request was aborted.', 'AbortError'));
        },
        { once: true },
      );
    }
    if (body !== undefined) {
      request.write(body);
    }
    request.end();
  });
}
