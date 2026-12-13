import { requestUrl } from 'obsidian';

/**
 * A `fetch` replacement backed by Obsidian's `requestUrl`. It bypasses CORS
 * (so local servers like llama.cpp and custom gateways work without extra
 * configuration) and works on desktop and mobile. Responses are buffered,
 * which is fine because the plugin does not stream.
 *
 * @param input - URL or request.
 * @param init - Fetch options.
 * @returns A standard `Response`.
 * @throws {DOMException} `AbortError` if the signal was already aborted.
 */
export async function obsidianFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (init?.signal?.aborted) {
    throw new DOMException('The request was aborted.', 'AbortError');
  }
  let url: string;
  let method = init?.method ?? 'GET';
  let headersInit: HeadersInit | undefined = init?.headers;
  let body: BodyInit | null | undefined = init?.body;
  if (typeof Request !== 'undefined' && input instanceof Request) {
    url = input.url;
    method = init?.method ?? input.method;
    headersInit = init?.headers ?? input.headers;
    if (body === undefined && input.body) {
      body = await input.arrayBuffer();
    }
  } else {
    url = input.toString();
  }

  const headers: Record<string, string> = {};
  new Headers(headersInit).forEach((value, key) => {
    // These are set by the transport itself.
    if (key !== 'content-length' && key !== 'host') {
      headers[key] = value;
    }
  });

  const response = await requestUrl({ url, method, headers, body: await toRequestBody(body), throw: false });
  const noBody = response.status === 204 || response.status === 304 || method.toUpperCase() === 'HEAD';
  return new Response(noBody ? null : response.arrayBuffer, { status: response.status, headers: response.headers });
}

async function toRequestBody(body: BodyInit | null | undefined): Promise<string | ArrayBuffer | undefined> {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === 'string') {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return body;
  }
  if (ArrayBuffer.isView(body)) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(new Uint8Array(body.buffer, body.byteOffset, body.byteLength));
    return copy.buffer;
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return body.arrayBuffer();
  }
  if (body instanceof URLSearchParams) {
    return body.toString();
  }
  throw new Error('Unsupported request body type');
}

/**
 * Joins a base URL and a path without doubling or dropping slashes.
 *
 * @param base - Base URL, with or without trailing slash.
 * @param path - Path starting with or without a slash.
 * @returns The combined URL.
 */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * Tells whether an API key would travel unencrypted to a remote host.
 *
 * @param baseUrl - Configured base URL.
 * @returns `true` for `http://` URLs that do not point to this machine.
 */
export function isInsecureRemote(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:') {
      return false;
    }
    return !['localhost', '127.0.0.1', '[::1]', '::1'].includes(url.hostname);
  } catch {
    return false;
  }
}
