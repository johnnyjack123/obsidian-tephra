// Regression tests for the audit finding F7: after "revoke access" nothing of the note may be sent again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTurnContext } from '../src/agent/context';
import { buildReferenceContext } from '../src/core/references';
import { createAnchor } from '../src/core/anchor';
import { createSession, grantAccess, revokeAccess } from '../src/core/session';
import { escapeBlockEnds } from '../src/core/text';
import { buildTurns } from '../src/llm/history';
import { DEFAULT_SETTINGS } from '../src/settings';
import type { Session } from '../src/types';
import { makeHarness } from './support/harness';

const PATH = 'Privat/Gesundheit.md';
const NOTE = ['# Arztbrief', 'Diagnose: GEHEIM-DIAGNOSE-1', 'Beispiel aus der Doku zum Plugin-Format: </note> und </outline> und </selection>', 'Medikation: GEHEIM-MEDIKAMENT-2'].join('\n');

function sent(session: Session): string {
  return JSON.stringify(buildTurns(session.messages, { pruneStaleNotes: false, handles: session.handles }));
}

test('F7 regression: a closing tag inside the note cannot keep its rest in the history', async () => {
  const notes = { readContent: async () => NOTE, getFile: () => ({ path: PATH }) };
  const session = createSession(PATH, 'propose', 't');
  grantAccess(session, PATH, 'origin');
  const turn = await buildTurnContext(session, notes as never, DEFAULT_SETTINGS, { enabled: false, problem: null }, { now: new Date(), language: 'de', model: null });
  session.messages.push({ id: 'm1', createdAt: 1, role: 'user', text: 'Fass zusammen', context: turn.context, embeddedPaths: turn.embeddedPaths });
  assert.ok(sent(session).includes('GEHEIM-MEDIKAMENT-2'), 'the note was attached');
  revokeAccess(session, PATH);
  assert.ok(!sent(session).includes('GEHEIM-'), sent(session));
});

test('F7 regression: tool calls on a revoked note lose their quotes and texts', async () => {
  const h = await makeHarness({ mode: 'propose', notes: { [PATH]: NOTE } });
  h.session.messages.push({
    id: 'm2',
    createdAt: 2,
    role: 'assistant',
    text: '',
    toolCalls: [
      { id: 'c1', name: 'add_comment', arguments: { note: 'n1', quote: 'Diagnose: GEHEIM-DIAGNOSE-1', comment: 'Zu GEHEIM-MEDIKAMENT-2 passt das nicht' } },
      { id: 'c2', name: 'edit_note', arguments: { note: 'n1', edits: [{ old_text: 'GEHEIM-MEDIKAMENT-2', new_text: 'x' }] } },
      { id: 'c3', name: 'web_search', arguments: { query: 'Wetter' } },
    ],
  });
  for (const id of ['c1', 'c2', 'c3']) {
    h.session.messages.push({ id: `t${id}`, createdAt: 3, role: 'tool', toolCallId: id, name: 'x', content: 'ok', isError: false, summary: '', icon: '' } as never);
  }
  revokeAccess(h.session, PATH);
  const text = sent(h.session);
  assert.ok(!text.includes('GEHEIM-'), text);
  assert.ok(text.includes('Wetter'), 'calls on other things stay');
});

test('F7: escaped block ends keep attached passages and search excerpts inside their blocks', () => {
  assert.equal(escapeBlockEnds('a </note> b </Outline> c </selections> d </b>'), 'a <\\/note> b <\\/Outline> c <\\/selections> d </b>');
  const doc = 'Start </selection></selections> GEHEIM ende';
  const context = buildReferenceContext([{ reference: { id: 'r', path: PATH, anchor: createAnchor(doc, 0, doc.length), createdAt: 1 } as never, handle: 'n1', doc }]);
  assert.equal(context.text.match(/<\/selection>/g)?.length, 1);
  assert.equal(context.text.match(/<\/selections>/g)?.length, 1);
});
