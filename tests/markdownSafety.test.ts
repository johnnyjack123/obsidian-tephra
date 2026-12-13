import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sanitizeChatMarkdown } from '../src/core/markdownSafety';

test('turns remote images into plain links (no automatic fetch)', () => {
  const out = sanitizeChatMarkdown('Siehe ![x](https://evil.example/?q=geheim)');
  assert.ok(!out.includes('!['), out);
  assert.ok(out.includes('https://evil.example/?q=geheim'));
});

test('neutralizes raw HTML outside code', () => {
  const out = sanitizeChatMarkdown('Hallo <img src=x onerror=alert(1)> Welt');
  assert.ok(!/<img/i.test(out), out);
});

test('turns embeds into links so unshared notes are not rendered', () => {
  const out = sanitizeChatMarkdown('Hier: ![[Geheime Notiz]]');
  assert.ok(!out.includes('![['), out);
  assert.ok(out.includes('[[Geheime Notiz]]'));
});

test('rewrites code block languages that trigger plugins', () => {
  const out = sanitizeChatMarkdown('```dataviewjs\ndv.pages()\n```');
  assert.ok(!out.includes('dataviewjs'), out);
  assert.ok(out.includes('dv.pages()'));
});

test('keeps allowed code blocks and HTML inside code untouched', () => {
  const input = '```html\n<div>ok</div>\n```';
  assert.equal(sanitizeChatMarkdown(input), input);
});

test('closes an unterminated fence', () => {
  const out = sanitizeChatMarkdown('```js\nconst a = 1;');
  assert.equal(out.trim().split('\n').pop(), '```');
});
