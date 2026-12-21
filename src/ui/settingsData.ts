import { formatNumber, t } from '../i18n';
import { SETTING_RANGES, type ProviderProfile, type SearchProvider, type SettingRange, type TephraSettings } from '../settings';
import type { SessionMode } from '../types';

/** Reads and writes one value of the settings for a declarative setting control. */
export interface ControlBinding {
  /**
   * Reads the value the control shows.
   *
   * @param settings - The plugin settings.
   * @returns The current value.
   */
  read(settings: TephraSettings): unknown;
  /**
   * Stores a value the user chose.
   *
   * @param settings - The plugin settings, changed in place.
   * @param value - The value from the control.
   * @returns `false` if the value has the wrong type or lies out of range; the settings are then unchanged.
   */
  write(settings: TephraSettings, value: unknown): boolean;
}

/** Edit modes offered for new chats, in the order of the dropdown. */
export const SESSION_MODES: readonly SessionMode[] = ['feedback', 'propose', 'edit'];

/** Search backends, in the order of the dropdown. */
export const SEARCH_PROVIDERS: readonly SearchProvider[] = ['duckduckgo', 'searxng', 'brave', 'tavily', 'none'];

/** Longest agent name shown on its cursor. */
export const MAX_AGENT_NAME = 30;

function toggle(read: (settings: TephraSettings) => boolean, store: (settings: TephraSettings, value: boolean) => void): ControlBinding {
  return {
    read,
    write: (settings, value) => {
      if (typeof value !== 'boolean') {
        return false;
      }
      store(settings, value);
      return true;
    },
  };
}

function whole(range: SettingRange, read: (settings: TephraSettings) => number, store: (settings: TephraSettings, value: number) => void, allowZero = false): ControlBinding {
  return {
    read,
    write: (settings, value) => {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return false;
      }
      const rounded = Math.round(value);
      if (!(allowZero && rounded === 0) && (rounded < range.min || rounded > range.max)) {
        return false;
      }
      store(settings, rounded);
      return true;
    },
  };
}

function oneOf<T extends string>(values: readonly T[], read: (settings: TephraSettings) => T, store: (settings: TephraSettings, value: T) => void): ControlBinding {
  return {
    read,
    write: (settings, value) => {
      const match = values.find((candidate) => candidate === value);
      if (match === undefined) {
        return false;
      }
      store(settings, match);
      return true;
    },
  };
}

function text(read: (settings: TephraSettings) => string, store: (settings: TephraSettings, value: string) => void): ControlBinding {
  return {
    read,
    write: (settings, value) => {
      if (typeof value !== 'string') {
        return false;
      }
      store(settings, value);
      return true;
    },
  };
}

/**
 * Every value the settings tab binds to a declarative control, by control
 * key. A key with a dot reads a nested object (`web.provider`), and
 * `guard.deletionPercent` shows the stored fraction in percent.
 */
export const CONTROLS = {
  defaultMode: oneOf(SESSION_MODES, (s) => s.defaultMode, (s, v) => (s.defaultMode = v)),
  streaming: toggle((s) => s.streaming, (s, v) => (s.streaming = v)),
  showStats: toggle((s) => s.showStats, (s, v) => (s.showStats = v)),
  maxSteps: whole(SETTING_RANGES.maxSteps, (s) => s.maxSteps, (s, v) => (s.maxSteps = v)),
  autoAttachOrigin: toggle((s) => s.autoAttachOrigin, (s, v) => (s.autoAttachOrigin = v)),
  maxNoteChars: whole(SETTING_RANGES.maxNoteChars, (s) => s.maxNoteChars, (s, v) => (s.maxNoteChars = v)),
  outlineThreshold: whole(SETTING_RANGES.outlineThreshold, (s) => s.outlineThreshold, (s, v) => (s.outlineThreshold = v), true),
  modelsDev: toggle((s) => s.modelsDev, (s, v) => (s.modelsDev = v)),
  autoCompact: toggle((s) => s.autoCompact, (s, v) => (s.autoCompact = v)),
  compactAt: whole(SETTING_RANGES.compactAt, (s) => s.compactAt, (s, v) => (s.compactAt = v)),
  'web.provider': oneOf(SEARCH_PROVIDERS, (s) => s.web.provider, (s, v) => (s.web.provider = v)),
  'web.searxngUrl': text((s) => s.web.searxngUrl, (s, v) => (s.web.searxngUrl = v.trim())),
  'web.maxResults': whole(SETTING_RANGES.webMaxResults, (s) => s.web.maxResults, (s, v) => (s.web.maxResults = v)),
  'web.maxPageChars': whole(SETTING_RANGES.webMaxPageChars, (s) => s.web.maxPageChars, (s, v) => (s.web.maxPageChars = v)),
  'web.enabledByDefault': toggle((s) => s.web.enabledByDefault, (s, v) => (s.web.enabledByDefault = v)),
  'guard.deletionPercent': whole(SETTING_RANGES.deletionPercent, (s) => Math.round(s.guard.maxDeletionRatio * 100), (s, v) => (s.guard.maxDeletionRatio = v / 100)),
  'guard.maxDeletedChars': whole(SETTING_RANGES.maxDeletedChars, (s) => s.guard.maxDeletedChars, (s, v) => (s.guard.maxDeletedChars = v)),
  'guard.confirmFrontmatter': toggle((s) => s.guard.confirmFrontmatter, (s, v) => (s.guard.confirmFrontmatter = v)),
  'guard.confirmLinkRemoval': toggle((s) => s.guard.confirmLinkRemoval, (s, v) => (s.guard.confirmLinkRemoval = v)),
  showChanges: toggle((s) => s.showChanges, (s, v) => (s.showChanges = v)),
  commentsExpanded: toggle((s) => s.commentsExpanded, (s, v) => (s.commentsExpanded = v)),
  pingSeconds: whole(SETTING_RANGES.pingSeconds, (s) => s.pingSeconds, (s, v) => (s.pingSeconds = v)),
  agentName: text((s) => s.agentName, (s, v) => (s.agentName = v.trim().slice(0, MAX_AGENT_NAME) || t('common.agent'))),
  followAgent: toggle((s) => s.followAgent, (s, v) => (s.followAgent = v)),
  selectionButton: toggle((s) => s.selectionButton, (s, v) => (s.selectionButton = v)),
} satisfies Record<string, ControlBinding>;

/** A key of {@link CONTROLS}. */
export type ControlKey = keyof typeof CONTROLS;

/**
 * Looks up the binding of a control key.
 *
 * @param key - Key from a setting definition.
 * @returns The binding, or `undefined` for an unknown key.
 */
export function controlBinding(key: string): ControlBinding | undefined {
  return Object.hasOwn(CONTROLS, key) ? CONTROLS[key as ControlKey] : undefined;
}

/**
 * Says whether a value is a valid "long notes" threshold: 0 (always whole
 * notes) or a length within {@link SETTING_RANGES.outlineThreshold}.
 *
 * @param value - Number from the control.
 * @returns An error message, or `undefined` if the value is valid.
 */
export function outlineThresholdError(value: number): string | undefined {
  const { min, max } = SETTING_RANGES.outlineThreshold;
  return value === 0 || (value >= min && value <= max) ? undefined : t('settings.outlineThreshold.invalid', { min: formatNumber(min) });
}

/**
 * Gives every profile a title for the profile list that no other profile
 * shares: Obsidian finds a profile's page by its title on versions before
 * 1.14, so two profiles named alike would open the same page.
 *
 * @param profiles - All profiles, in list order.
 * @returns The title of each profile, by profile id; later duplicates get " (2)", " (3)", …
 */
export function profileTitles(profiles: readonly ProviderProfile[]): Map<string, string> {
  const titles = new Map<string, string>();
  const used = new Set<string>();
  for (const profile of profiles) {
    const base = profile.name.trim() || t('settings.profile.fallbackName');
    let title = base;
    for (let n = 2; used.has(title); n++) {
      title = `${base} (${n})`;
    }
    used.add(title);
    titles.set(profile.id, title);
  }
  return titles;
}

/**
 * Describes a profile in one line for its entry in the profile list.
 *
 * @param profile - The profile.
 * @param isDefault - Whether new chats use it.
 * @param approved - Whether its address was confirmed on this device.
 * @returns For example "Anthropic · claude-sonnet-4-5 · Default".
 */
export function profileSummary(profile: ProviderProfile, isDefault: boolean, approved: boolean): string {
  const parts: string[] = [];
  if (!approved) {
    parts.push(t('settings.profile.unapproved.title'));
  }
  parts.push(profile.kind === 'anthropic' ? 'Anthropic' : t('settings.profile.openai'));
  parts.push(profile.model.trim() || t('settings.profile.noModel'));
  if (isDefault) {
    parts.push(t('settings.profile.default'));
  }
  return parts.join(' · ');
}
