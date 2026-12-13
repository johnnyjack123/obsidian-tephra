import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeDuckDuckGoHref, extractUrls, isKnownUrl, isLocalUrl, normalizeUrl, parseFetchableUrl, tidyText } from '../src/core/web';

test('local and private hosts are never fetchable', () => {
  for (const raw of [
    'http://localhost:8080/x',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://10.1.2.3/',
    'http://192.168.0.10/',
    'http://172.20.0.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/',
    'http://[fe80::1]/',
    'http://nas.local/',
  ]) {
    assert.equal(parseFetchableUrl(raw), null, raw);
  }
  assert.equal(isLocalUrl(new URL('http://172.32.0.1/')), false);
  assert.equal(isLocalUrl(new URL('https://fcbayern.de/')), false);
});

test('only plain public http(s) URLs pass', () => {
  assert.equal(parseFetchableUrl('https://example.org/a?b=c')?.hostname, 'example.org');
  assert.equal(parseFetchableUrl('ftp://example.org/'), null);
  assert.equal(parseFetchableUrl('file:///etc/passwd'), null);
  assert.equal(parseFetchableUrl('https://user:pw@example.org/'), null);
  assert.equal(parseFetchableUrl(`https://example.org/${'a'.repeat(2100)}`), null);
  assert.equal(parseFetchableUrl('not a url'), null);
});

test('URL provenance ignores fragments, host case and trailing slashes', () => {
  const known = ['https://Example.org/page/', 'https://other.net/'];
  assert.equal(isKnownUrl('https://example.org/page#section', known), true);
  assert.equal(isKnownUrl('https://other.net', known), true);
  assert.equal(isKnownUrl('https://example.org/page?secret=note-content', known), false);
  assert.equal(normalizeUrl('https://A.example/x/'), 'https://a.example/x');
});

test('extractUrls strips trailing punctuation and brackets', () => {
  assert.deepEqual(extractUrls('See https://a.example/x. And (https://b.example/y), "https://c.example/z"!'), [
    'https://a.example/x',
    'https://b.example/y',
    'https://c.example/z',
  ]);
});

test('DuckDuckGo redirect links are decoded, ads and internal links dropped', () => {
  assert.equal(decodeDuckDuckGoHref('//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fa&rut=x'), 'https://example.org/a');
  assert.equal(decodeDuckDuckGoHref('https://duckduckgo.com/y.js?ad_provider=x'), null);
  assert.equal(decodeDuckDuckGoHref('//duckduckgo.com/l/?uddg=javascript%3Aalert(1)'), null);
  assert.equal(decodeDuckDuckGoHref('https://example.org/direct'), 'https://example.org/direct');
});

test('tidyText collapses whitespace', () => {
  assert.equal(tidyText('  a \t b \r\n\r\n\r\n\r\n c  \n'), 'a b\n\nc');
});
