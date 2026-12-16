import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSession, grantAccess, migrateSession, nextLabel, renamePath, resolveHandle, revokeAccess } from '../src/core/session';

test('handles are stable and reused after revoking and re-granting', () => {
  const session = createSession('a.md', 'propose', 'Test');
  const first = grantAccess(session, 'a.md', 'origin');
  const second = grantAccess(session, 'b.md', 'link-request');
  assert.equal(first.handle, 'n1');
  assert.equal(second.handle, 'n2');
  revokeAccess(session, 'b.md');
  assert.equal(resolveHandle(session, 'n2'), null, 'revoked notes are unreachable');
  const again = grantAccess(session, 'b.md', 'user');
  assert.equal(again.handle, 'n2');
});

test('resolveHandle accepts tolerant spellings but nothing outside the scope', () => {
  const session = createSession('a.md', 'propose', 'Test');
  grantAccess(session, 'a.md', 'origin');
  assert.equal(resolveHandle(session, '[N1]')?.path, 'a.md');
  assert.equal(resolveHandle(session, 'a.md'), null, 'paths are not accepted as handles');
  assert.equal(resolveHandle(session, 'n9'), null);
  assert.equal(resolveHandle(session, 42), null);
});

test('revoking redacts embedded content and bumps the epoch', () => {
  const session = createSession('a.md', 'propose', 'Test');
  grantAccess(session, 'a.md', 'origin');
  grantAccess(session, 'b.md', 'user');
  session.messages.push({ id: 'm1', createdAt: 0, role: 'user', text: 'x', context: '<note handle="n2" title="B">GEHEIM</note>', embeddedPaths: ['b.md'] });
  session.messages.push({ id: 'm2', createdAt: 0, role: 'tool', toolCallId: 'c1', name: 'read_note', content: 'GEHEIM', isError: false, embeddedPath: 'b.md', summary: '', icon: '' });
  const epoch = session.historyEpoch;
  revokeAccess(session, 'b.md');
  assert.equal(session.historyEpoch, epoch + 1);
  assert.ok(!JSON.stringify(session.messages).includes('GEHEIM'));
});

test('labels count up per kind', () => {
  const session = createSession('a.md', 'propose', 'Test');
  assert.equal(nextLabel(session, 'c'), 'c1');
  assert.equal(nextLabel(session, 'c'), 'c2');
  assert.equal(nextLabel(session, 's'), 's1');
});

test('renamePath updates the scope and handles', () => {
  const session = createSession('a.md', 'propose', 'Test');
  grantAccess(session, 'a.md', 'origin');
  assert.equal(renamePath(session, 'a.md', 'ordner/a.md'), true);
  assert.equal(session.originPath, 'ordner/a.md');
  assert.equal(resolveHandle(session, 'n1')?.path, 'ordner/a.md');
});

test('migrateSession upgrades old sessions', () => {
  const session = createSession('a.md', 'propose', 'Test') as ReturnType<typeof createSession> & Record<string, unknown>;
  (session as { mode: string }).mode = 'permissive';
  (session.scope as unknown[]).push({ path: 'a.md', handle: 'n1', source: 'origin', grantedAt: 0, access: 'write' });
  session.messages.push({ id: 'c', createdAt: 0, role: 'consent', kind: 'origin', status: 'granted-write', path: 'a.md', requestedAccess: 'write' } as never);
  delete (session as { web?: boolean }).web;
  (session as { effort?: string }).effort = 'turbo';
  migrateSession(session);
  assert.equal(session.mode, 'edit');
  assert.equal('access' in session.scope[0], false);
  assert.equal((session.messages[0] as { status: string }).status, 'granted');
  assert.equal(session.web, false);
  assert.equal('effort' in session, false);
});

test('migrateSession keeps a chosen model id and drops anything else', () => {
  const chosen = createSession('a.md', 'propose', 'Test');
  chosen.model = 'openai/gpt-5.5';
  assert.equal(migrateSession(chosen).model, 'openai/gpt-5.5');
  for (const value of [null, '  ', 42]) {
    const session = createSession('a.md', 'propose', 'Test');
    (session as { model?: unknown }).model = value;
    assert.equal('model' in migrateSession(session), false);
  }
});
