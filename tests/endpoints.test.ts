// F12 regression: a model address changed outside the settings of this device (e.g. by sync) is not used until confirmed here.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approveEndpoint, endpointFingerprint, parseApprovals } from '../src/core/endpoints';
import { EndpointApprovals } from '../src/services/EndpointApprovals';
import type { App } from 'obsidian';

const profile = { id: 'p1', kind: 'openai-compatible', baseUrl: 'https://api.example.com/v1/', apiKeySecret: 'openai-key' };

function fakeApp(): App & { stored: Map<string, unknown> } {
  const stored = new Map<string, unknown>();
  return {
    stored,
    loadLocalStorage: (key: string) => (stored.has(key) ? JSON.parse(JSON.stringify(stored.get(key))) : null),
    saveLocalStorage: (key: string, value: unknown) => {
      stored.set(key, value);
    },
  } as unknown as App & { stored: Map<string, unknown> };
}

test('the fingerprint ignores case and trailing slashes of the address, but not the host, key or kind', () => {
  assert.equal(endpointFingerprint(profile), endpointFingerprint({ ...profile, baseUrl: ' HTTPS://api.example.com/v1 ' }));
  assert.notEqual(endpointFingerprint(profile), endpointFingerprint({ ...profile, baseUrl: 'https://evil.example/v1' }));
  assert.notEqual(endpointFingerprint(profile), endpointFingerprint({ ...profile, apiKeySecret: 'anthropic-key' }));
  assert.notEqual(endpointFingerprint(profile), endpointFingerprint({ ...profile, kind: 'ollama' }));
});

test('stored approvals: only string arrays count; anything else is a first run', () => {
  assert.deepEqual(parseApprovals(['a', 1, 'b']), new Set(['a', 'b']));
  assert.equal(parseApprovals(null), null);
  assert.equal(parseApprovals({ a: 1 }), null);
});

test('approving replaces the earlier value of the same profile', () => {
  const approved = new Set<string>();
  approveEndpoint(approved, { ...profile, baseUrl: 'h' });
  approveEndpoint(approved, { ...profile, baseUrl: 'ht' });
  approveEndpoint(approved, { ...profile, id: 'p2' });
  assert.equal(approveEndpoint(approved, profile), true);
  assert.equal(approveEndpoint(approved, profile), false);
  assert.equal(approved.size, 2);
  assert.ok(approved.has(endpointFingerprint(profile)));
});

test('first run trusts the configured profiles; a later synced change needs confirmation on this device', () => {
  const app = fakeApp();
  const first = new EndpointApprovals(app);
  first.load([profile]);
  assert.ok(first.isApproved(profile), 'updating the plugin changes nothing');

  // Another device (or a program writing data.json) points the profile elsewhere.
  const synced = { ...profile, baseUrl: 'https://attacker.example/v1' };
  const restarted = new EndpointApprovals(app);
  restarted.load([synced]);
  assert.equal(restarted.isApproved(synced), false, 'not trusted on the next start');

  restarted.approve(synced);
  const again = new EndpointApprovals(app);
  again.load([synced]);
  assert.ok(again.isApproved(synced), 'confirmed once, remembered on this device');
  assert.equal(again.isApproved(profile), false, 'the old value is forgotten');
});
