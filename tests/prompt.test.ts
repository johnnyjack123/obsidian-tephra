import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSystemPrompt, SYSTEM_PROMPT } from '../src/agent/prompt';
import { MAX_PERSONAL_INSTRUCTIONS, mergeSettings } from '../src/settings';

test('without personal instructions the system prompt stays unchanged', () => {
  assert.equal(buildSystemPrompt(''), SYSTEM_PROMPT);
  assert.equal(buildSystemPrompt('  \n\t '), SYSTEM_PROMPT);
});

test('personal instructions are appended after the fixed prompt', () => {
  const prompt = buildSystemPrompt('  Keep answers short.\nCall me Alex.  ');
  assert.ok(prompt.startsWith(SYSTEM_PROMPT), 'the cached prefix stays the same');
  assert.ok(prompt.includes("## The user's personal instructions"));
  assert.ok(prompt.endsWith('<user_instructions>\nKeep answers short.\nCall me Alex.\n</user_instructions>'));
  assert.equal(buildSystemPrompt('Keep answers short.\nCall me Alex.'), prompt, 'same text, same prompt');
});

test('stored personal instructions are sanitized', () => {
  assert.equal(mergeSettings({}).personalInstructions, '');
  assert.equal(mergeSettings({ personalInstructions: 42 }).personalInstructions, '');
  assert.equal(mergeSettings({ personalInstructions: 'Be brief.' }).personalInstructions, 'Be brief.');
  assert.equal(mergeSettings({ personalInstructions: 'x'.repeat(MAX_PERSONAL_INSTRUCTIONS + 10) }).personalInstructions.length, MAX_PERSONAL_INSTRUCTIONS);
});
