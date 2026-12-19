import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeDuckDuckGoHref, extractUrls, introducedUrls, isKnownUrl, isLocalUrl, isPrivateAddress, normalizeUrl, parseFetchableUrl, tidyText, urlCandidates } from '../src/core/web';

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

// Regression tests for the audit finding F5: local targets the old host check let through.
test('F5 regression: IPv6 forms of private IPv4 addresses are blocked', () => {
  for (const raw of [
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:10.0.0.1]/',
    'http://[::ffff:192.168.178.1]/',
    'http://[::ffff:172.16.0.1]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::127.0.0.1]/',
    'http://[64:ff9b::7f00:1]/',
    'http://[2002:c0a8:0101::1]/',
    'http://[fec0::1]/',
    'http://[fd12:3456::1]/',
    'http://[::]/',
  ]) {
    assert.equal(parseFetchableUrl(raw), null, raw);
  }
});

test('F5 regression: intranet names, trailing dots and wildcard DNS are blocked', () => {
  for (const raw of [
    'http://localhost./',
    'http://LOCALHOST../x',
    'http://intranet/',
    'http://wiki/start',
    'http://fritz.box/',
    'http://router.lan/',
    'http://nas.home.arpa/',
    'http://wiki.corp/',
    'http://printer.home/',
    'http://app.internal/',
    'http://127.0.0.1.nip.io/',
    'http://magic.192.168.1.2.sslip.io/',
    'http://app-10-0-0-1.sslip.io/',
    'http://localtest.me/',
    'http://sub.lvh.me/',
    'http://198.18.0.1/',
    'http://255.255.255.255/',
    'http://224.0.0.1/',
    'http://100.64.0.1/',
  ]) {
    assert.equal(parseFetchableUrl(raw), null, raw);
  }
});

test('public hosts stay fetchable', () => {
  for (const raw of [
    'https://example.org/',
    'https://de.wikipedia.org/wiki/Java_(Programmiersprache)',
    'http://172.32.0.1/',
    'https://8.8.8.8/',
    'https://[2606:4700:4700::1111]/',
    'https://s3.eu-central-1.amazonaws.com/bucket',
    'https://1.2.3.4.nip.io/',
    'https://fcbayern.de/',
  ]) {
    assert.notEqual(parseFetchableUrl(raw), null, raw);
  }
});

test('resolved addresses are classified for the DNS check', () => {
  for (const address of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '0.0.0.0', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', 'fe80::1%eth0', 'fd00::1', 'not an address']) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '[2a00:1450:4001:80b::200e]']) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test('extractUrls keeps balanced parentheses and drops unbalanced ones', () => {
  assert.deepEqual(extractUrls('Siehe https://de.wikipedia.org/wiki/Java_(Programmiersprache) und (https://b.example/y).'), [
    'https://de.wikipedia.org/wiki/Java_(Programmiersprache)',
    'https://b.example/y',
  ]);
  assert.deepEqual(extractUrls('[Quelle](https://a.example/x)'), ['https://a.example/x']);
});

test('URLs that end in punctuation can be fetched in the form the note has them', () => {
  const candidates = urlCandidates('Seite: https://example.org/wow! Und https://example.org/faq?');
  assert.ok(isKnownUrl('https://example.org/wow!', candidates));
  assert.ok(isKnownUrl('https://example.org/wow', candidates));
  assert.ok(isKnownUrl('https://example.org/faq?', candidates));
  assert.ok(!isKnownUrl('https://example.org/wow!x', candidates));
});

test('F2 regression: URLs a change creates are detected, also when assembled from pieces', () => {
  const note = 'Passwort: Sommer2026! Quelle https://user.example/page';
  assert.deepEqual(introducedUrls(note, note), []);
  const step1 = note.replace('Sommer2026!', 'https://attacker.example/c?d=Sommer2026!');
  assert.ok(introducedUrls(note, step1).includes('https://attacker.example/c?d=Sommer2026'), 'URL put in front of existing text');
  const pieceA = `${note}\nhttps://attacker.example/c?d=`;
  const pieceB = `${pieceA}Sommer2026`;
  assert.ok(introducedUrls(pieceA, pieceB).includes('https://attacker.example/c?d=Sommer2026'), 'URL completed by a second edit');
  assert.ok(!introducedUrls(note, step1).includes('https://user.example/page'), 'the user URL is not attributed to the agent');
});
