import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTurnContext, describeNow, languageName, type TurnEnvironment } from '../src/agent/context';
import { noteCreated, shareFolder } from '../src/core/folders';
import { createSession, grantAccess } from '../src/core/session';
import type { NoteAccess } from '../src/services/NoteAccess';
import { DEFAULT_SETTINGS } from '../src/settings';

const notes = { readContent: async () => 'Some text.' } as unknown as NoteAccess;
const web = { enabled: true, problem: null };

test('the current moment is described with weekday, ISO date, time zone and offset', () => {
  const moment = new Date('2026-12-16T19:41:00Z');
  assert.equal(describeNow(moment, 'Europe/Berlin'), 'Wednesday, 2026-12-16, 20:41 (time zone Europe/Berlin, UTC+01:00)');
  assert.equal(describeNow(moment, 'UTC'), 'Wednesday, 2026-12-16, 19:41 (time zone UTC, UTC+00:00)');
  // Across midnight the date follows the time zone, not UTC.
  assert.equal(describeNow(new Date('2026-12-16T23:30:00Z'), 'Asia/Tokyo'), 'Thursday, 2026-12-17, 08:30 (time zone Asia/Tokyo, UTC+09:00)');
  assert.match(describeNow(moment, 'Not/A_Zone'), /^2026-12-16, 19:41 \(UTC\)$/);
});

test('language tags become English language names', () => {
  assert.equal(languageName('de-DE'), 'German');
  assert.equal(languageName('en-US'), 'English');
});

test('every turn carries the time; the model is announced at the start and on a switch', async () => {
  const session = createSession('a.md', 'propose', 'Test');
  const env = (model: string, iso: string): TurnEnvironment => ({ now: new Date(iso), timeZone: 'Europe/Berlin', language: 'de-DE', model });

  const first = await buildTurnContext(session, notes, DEFAULT_SETTINGS, web, env('openai/gpt-5.5 via OpenRouter', '2026-12-16T19:41:00Z'));
  assert.match(first.context, /^<context>\nNow: Wednesday, 2026-12-16, 20:41 \(time zone Europe\/Berlin, UTC\+01:00\)\. User interface language: German\./);
  assert.match(first.context, /Model answering this chat: openai\/gpt-5\.5 via OpenRouter\n/);

  const second = await buildTurnContext(session, notes, DEFAULT_SETTINGS, web, env('openai/gpt-5.5 via OpenRouter', '2026-12-18T08:00:00Z'));
  assert.match(second.context, /Now: Friday, 2026-12-18, 09:00/);
  assert.doesNotMatch(second.context, /Model answering/);

  const third = await buildTurnContext(session, notes, DEFAULT_SETTINGS, web, env('anthropic/claude-sonnet-5-5 via OpenRouter', '2026-12-18T08:05:00Z'));
  assert.match(third.context, /Model answering this chat: anthropic\/claude-sonnet-5-5 via OpenRouter - changed from openai\/gpt-5\.5 via OpenRouter since your last turn/);
});

test('shared folders: small ones list every note, large ones list handles only when they change', async () => {
  const session = createSession('Start.md', 'propose', 'Test');
  grantAccess(session, 'Start.md', 'origin');
  shareFolder(session, 'Klein', ['Klein/a.md', 'Klein/b.md']);
  shareFolder(session, 'Gross', Array.from({ length: 30 }, (_, i) => `Gross/n${i}.md`));
  const read: string[] = [];
  const counting = { readContent: async (path: string) => (read.push(path), 'Some text.') } as unknown as NoteAccess;
  const env: TurnEnvironment = { now: new Date('2026-12-16T19:41:00Z'), timeZone: 'UTC', language: 'en', model: null };

  const first = await buildTurnContext(session, counting, DEFAULT_SETTINGS, web, env);
  assert.match(first.context, /Shared folder "Klein" \(2 notes; notes added to it later are shared with you automatically\):\n {2}- n\d+ "a", 10 chars - not read yet\n/);
  assert.match(first.context, /Shared folder "Gross" \(30 notes/);
  assert.equal((first.context.match(/\(Gross\/n\d+\.md\) - not read yet/g) ?? []).length, 30);
  assert.ok(!read.some((path) => path.startsWith('Gross/')), 'notes of a large folder are not read for the list');

  const second = await buildTurnContext(session, counting, DEFAULT_SETTINGS, web, env);
  assert.doesNotMatch(second.context, /\(Gross\/n\d+\.md\)/);
  assert.match(second.context, /\(30 more notes not read yet, unchanged since they were listed in an earlier context\)/);

  noteCreated(session, 'Gross/neu.md');
  const third = await buildTurnContext(session, counting, DEFAULT_SETTINGS, web, env);
  assert.equal((third.context.match(/\(Gross\/[^)]+\.md\) - not read yet/g) ?? []).length, 31, 'listed again after a change');

  session.announcedFolders = undefined;
  const afterSummary = await buildTurnContext(session, counting, DEFAULT_SETTINGS, web, env);
  assert.match(afterSummary.context, /\(Gross\/n0\.md\) - not read yet/);
});
