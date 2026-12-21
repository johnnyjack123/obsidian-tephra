import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SettingControl, SettingDefinitionItem, SettingDefinitionPage } from 'obsidian';
import { DEFAULT_PROFILES, DEFAULT_SETTINGS, mergeSettings, SETTING_RANGES, type ProviderProfile, type TephraSettings } from '../src/settings';
import { CONTROLS, controlBinding, outlineThresholdError, profileSummary, profileTitles, type ControlKey } from '../src/ui/settingsData';
import { TephraSettingTab } from '../src/ui/SettingsTab';

function fresh(): TephraSettings {
  return mergeSettings(structuredClone(DEFAULT_SETTINGS));
}

function profile(id: string, name: string, extra: Partial<ProviderProfile> = {}): ProviderProfile {
  return { ...DEFAULT_PROFILES[0], id, name, ...extra };
}

/** A settings tab on stub services, with counters for what it triggers. */
function makeTab(settings = fresh()) {
  const calls = { saves: 0, resets: 0 };
  const services = {
    settings: () => settings,
    saveSettings: async () => {
      calls.saves++;
    },
    runner: {
      resetContextWindows: () => {
        calls.resets++;
      },
    },
    endpoints: { isApproved: (candidate: ProviderProfile) => candidate.id !== 'unapproved', approve: () => {} },
  };
  const tab = new TephraSettingTab({} as never, {} as never, services as never);
  return { tab, settings, calls };
}

/** Every row of a definition tree, groups and lists flattened. */
function rows(items: SettingDefinitionItem[]): SettingDefinitionItem[] {
  return items.flatMap((item) => ('type' in item && (item.type === 'group' || item.type === 'list') ? rows(item.items ?? []) : [item]));
}

function controls(items: SettingDefinitionItem[]): SettingControl[] {
  return rows(items).flatMap((item) => ('control' in item && item.control ? [item.control] : []));
}

function pages(items: SettingDefinitionItem[]): SettingDefinitionPage[] {
  return rows(items).filter((item): item is SettingDefinitionPage => 'type' in item && item.type === 'page');
}

test('every control binding accepts the default settings and keeps them unchanged', () => {
  const settings = fresh();
  const before = structuredClone(settings);
  for (const key of Object.keys(CONTROLS) as ControlKey[]) {
    const binding = CONTROLS[key];
    assert.equal(binding.write(settings, binding.read(settings)), true, key);
  }
  assert.deepEqual(settings, before);
});

test('control bindings refuse values of the wrong type or out of range', () => {
  const settings = fresh();
  const before = structuredClone(settings);
  const refused: Array<[ControlKey, unknown]> = [
    ['maxSteps', 0],
    ['maxSteps', SETTING_RANGES.maxSteps.max + 1],
    ['maxSteps', '5'],
    ['maxSteps', Number.NaN],
    ['outlineThreshold', 1500],
    ['web.provider', 'google'],
    ['web.maxPageChars', 100_000],
    ['defaultMode', 'permissive'],
    ['streaming', 'yes'],
    ['agentName', 42],
  ];
  for (const [key, value] of refused) {
    assert.equal(CONTROLS[key].write(settings, value), false, `${key} = ${String(value)}`);
  }
  assert.deepEqual(settings, before);
});

test('control bindings convert where the control and the stored value differ', () => {
  const settings = fresh();
  assert.equal(CONTROLS['guard.deletionPercent'].read(settings), 25);
  assert.equal(CONTROLS['guard.deletionPercent'].write(settings, 40), true);
  assert.equal(settings.guard.maxDeletionRatio, 0.4);
  assert.equal(CONTROLS.outlineThreshold.write(settings, 0), true, '0 always sends whole notes');
  assert.equal(settings.outlineThreshold, 0);
  assert.equal(CONTROLS.maxNoteChars.write(settings, 2500.6), true);
  assert.equal(settings.maxNoteChars, 2501);
  CONTROLS.agentName.write(settings, '   ');
  assert.equal(settings.agentName, 'Agent');
  CONTROLS.agentName.write(settings, `  ${'x'.repeat(50)}  `);
  assert.equal(settings.agentName, 'x'.repeat(30));
  CONTROLS['web.searxngUrl'].write(settings, '  http://search.local  ');
  assert.equal(settings.web.searxngUrl, 'http://search.local');
});

test('only own keys resolve to a binding', () => {
  assert.equal(controlBinding('constructor'), undefined);
  assert.equal(controlBinding('toString'), undefined);
  assert.equal(controlBinding('web'), undefined);
  assert.ok(controlBinding('web.provider'));
});

test('the ranges the settings tab offers are the ones loading enforces', () => {
  const loaded = mergeSettings({ maxSteps: 999, compactAt: 10, web: { maxPageChars: 100_000, maxResults: 0 } });
  assert.equal(loaded.maxSteps, SETTING_RANGES.maxSteps.max);
  assert.equal(loaded.compactAt, SETTING_RANGES.compactAt.min);
  assert.equal(loaded.web.maxPageChars, SETTING_RANGES.webMaxPageChars.max);
  assert.equal(loaded.web.maxResults, SETTING_RANGES.webMaxResults.min);
  assert.equal(outlineThresholdError(0), undefined);
  assert.equal(outlineThresholdError(SETTING_RANGES.outlineThreshold.min), undefined);
  assert.match(outlineThresholdError(1999) ?? '', /2,000/);
});

test('every declarative control has a binding that accepts its default, minimum and maximum', () => {
  const { tab } = makeTab();
  const found = controls(tab.getSettingDefinitions());
  assert.ok(found.length >= 20, `only ${found.length} controls`);
  const keys = found.map((control) => control.key);
  assert.equal(new Set(keys).size, keys.length, 'no key is bound twice');
  for (const control of found) {
    const binding = controlBinding(control.key);
    assert.ok(binding, control.key);
    const candidates: unknown[] = [control.defaultValue];
    if (control.type === 'slider' || control.type === 'number') {
      candidates.push(control.min, control.max);
    }
    for (const value of candidates.filter((candidate) => candidate !== undefined)) {
      assert.equal(binding.write(fresh(), value), true, `${control.key} = ${String(value)}`);
    }
  }
});

test('the profile list has one page per profile, each findable by a title no other profile has', () => {
  const settings = fresh();
  settings.profiles = [profile('a', 'Local'), profile('b', 'Local'), profile('c', 'Local (2)'), profile('unapproved', ' ')];
  settings.defaultProfileId = 'b';
  const { tab } = makeTab(settings);
  const list = pages(tab.getSettingDefinitions());
  assert.deepEqual(
    list.map((page) => page.id),
    ['a', 'b', 'c', 'unapproved'],
  );
  const names = list.map((page) => page.name);
  assert.equal(new Set(names).size, names.length, names.join(', '));
  assert.deepEqual(names, ['Local', 'Local (2)', 'Local (2) (2)', 'Profile']);
  assert.match(String(list[1].desc), /Default/);
  assert.match(String(list[3].desc), /not confirmed/i);
  assert.ok(list.every((page) => typeof page.page === 'function'));
});

test('profile titles and summaries', () => {
  const titles = profileTitles([profile('a', 'X'), profile('b', 'X'), profile('c', 'X')]);
  assert.deepEqual([...titles.values()], ['X', 'X (2)', 'X (3)']);
  const summary = profileSummary(profile('a', 'X', { kind: 'anthropic', model: '' }), true, true);
  assert.equal(summary, 'Anthropic · no model set · Default');
});

test('the tab stores valid control values, saves, and applies side effects', async () => {
  const { tab, settings, calls } = makeTab();
  assert.equal(tab.getControlValue('maxSteps'), DEFAULT_SETTINGS.maxSteps);
  assert.equal(tab.getControlValue('constructor'), undefined);
  await tab.setControlValue('maxSteps', 0);
  assert.equal(settings.maxSteps, DEFAULT_SETTINGS.maxSteps, 'out of range');
  assert.equal(calls.saves, 0, 'nothing saved for a refused value');
  await tab.setControlValue('unknown', true);
  assert.equal(calls.saves, 0);
  await tab.setControlValue('modelsDev', false);
  assert.equal(settings.modelsDev, false);
  assert.equal(calls.saves, 1);
  assert.equal(calls.resets, 1, 'context windows are looked up again');
  await tab.setControlValue('web.provider', 'searxng');
  assert.equal(settings.web.provider, 'searxng');
  assert.equal(calls.resets, 1);
  assert.equal(calls.saves, 2);
});
