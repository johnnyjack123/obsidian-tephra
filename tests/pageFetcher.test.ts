// Regression tests for the audit finding F5: redirects and DNS answers that lead to local targets.
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import zlib from 'node:zlib';
import { parseFetchableUrl } from '../src/core/web';
import { BlockedTargetError, fetchChecked, guardedLookup, type PageFetcherDeps } from '../src/services/pageFetcher';

let server: http.Server;
let port = 0;
const hits: string[] = [];

before(async () => {
  server = http.createServer((request, response) => {
    hits.push(`${request.headers.host} ${request.url}`);
    const url = request.url ?? '/';
    if (url.startsWith('/redirect?to=')) {
      response.writeHead(302, { location: decodeURIComponent(url.slice('/redirect?to='.length)) });
      response.end();
    } else if (url === '/loop') {
      response.writeHead(301, { location: '/loop' });
      response.end();
    } else if (url === '/gzip') {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-encoding': 'gzip' });
      response.end(zlib.gzipSync('komprimierter Text äöü'));
    } else if (url === '/big') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('x'.repeat(100_000));
    } else {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<title>ok</title>${url}`);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

after(() => {
  server.close();
});

/** The test server plays a public web site: "public.example" resolves to it, and only its address is allowed. */
const DNS: Record<string, string> = {
  'public.example': '127.0.0.1',
  'other.example': '127.0.0.1',
  'internal.example': '10.0.0.5',
  'router.example': '192.168.178.1',
  'rebind.example': '::ffff:127.0.0.1',
};

function deps(): PageFetcherDeps {
  return {
    http,
    https,
    zlib,
    lookup: (hostname, _options, callback) => {
      const address = DNS[hostname];
      if (!address) {
        callback(Object.assign(new Error('not found'), { code: 'ENOTFOUND' }), []);
        return;
      }
      callback(null, [{ address, family: address.includes(':') ? 6 : 4 }]);
    },
    // Only the test server counts as "public"; everything else is checked by the real rules.
    allowAddress: (address) => address === '127.0.0.1',
    allowUrl: (raw) => {
      const url = new URL(raw);
      if (url.hostname.endsWith('.example') && url.port === String(port)) {
        return url;
      }
      return parseFetchableUrl(raw);
    },
  };
}

const at = (host: string, path = '/'): URL => new URL(`http://${host}:${port}${path}`);

test('a public page is fetched and decoded', async () => {
  const page = await fetchChecked(at('public.example', '/hallo'), {}, deps(), { maxBytes: 10_000 });
  assert.equal(page.status, 200);
  assert.ok(page.text.includes('/hallo'));
  const packed = await fetchChecked(at('public.example', '/gzip'), {}, deps(), { maxBytes: 10_000 });
  assert.equal(packed.text, 'komprimierter Text äöü');
  const big = await fetchChecked(at('public.example', '/big'), {}, deps(), { maxBytes: 1000 });
  assert.equal(big.text.length, 1000);
});

test('F5 regression: a redirect to a local address is not followed', async () => {
  for (const target of [`http://127.0.0.1:${port}/secret`, `http://localhost:${port}/secret`, `http://localhost.:${port}/secret`, `http://[::ffff:127.0.0.1]:${port}/secret`, 'http://192.168.178.1/reboot', 'file:///etc/passwd']) {
    hits.length = 0;
    await assert.rejects(fetchChecked(at('public.example', `/redirect?to=${encodeURIComponent(target)}`), {}, deps(), { maxBytes: 1000 }), BlockedTargetError, target);
    assert.deepEqual(hits.filter((hit) => hit.includes('/secret')), [], `${target} must not be requested`);
  }
});

test('F5 regression: names that resolve to private addresses are refused, also after a redirect', async () => {
  for (const host of ['internal.example', 'router.example', 'rebind.example']) {
    await assert.rejects(fetchChecked(at(host), {}, deps(), { maxBytes: 1000 }), BlockedTargetError, host);
  }
  await assert.rejects(fetchChecked(at('public.example', `/redirect?to=${encodeURIComponent(`http://internal.example:${port}/`)}`), {}, deps(), { maxBytes: 1000 }), BlockedTargetError);
});

test('a redirect to another public page is followed and reported', async () => {
  const page = await fetchChecked(at('public.example', `/redirect?to=${encodeURIComponent(`http://other.example:${port}/ziel`)}`), {}, deps(), { maxBytes: 1000 });
  assert.equal(page.url, `http://other.example:${port}/ziel`);
  assert.ok(page.text.includes('/ziel'));
});

test('redirect loops end', async () => {
  hits.length = 0;
  await assert.rejects(fetchChecked(at('public.example', '/loop'), {}, deps(), { maxBytes: 1000, maxRedirects: 2 }), /Too many redirects/);
  assert.equal(hits.length, 3);
});

test('the guarded lookup refuses a host if any of its addresses is private', async () => {
  const lookup = guardedLookup({
    lookup: (_host, _options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }]),
  });
  const error = await new Promise<unknown>((resolve) => lookup('mixed.example', {}, (err) => resolve(err)));
  assert.ok(error instanceof BlockedTargetError);
  const fine = guardedLookup({ lookup: (_host, _options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }]) });
  const single = await new Promise<unknown[]>((resolve) => fine('public.example', {}, (err, address, family) => resolve([err, address, family])));
  assert.deepEqual(single, [null, '93.184.216.34', 4]);
  const all = await new Promise<unknown>((resolve) => fine('public.example', { all: true }, (_err, address) => resolve(address)));
  assert.deepEqual(all, [{ address: '93.184.216.34', family: 4 }]);
});
