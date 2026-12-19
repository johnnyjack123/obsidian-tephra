import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTurnContext, describeNow, languageName, type TurnEnvironment } from '../src/agent/context';
import { createSession } from '../src/core/session';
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
