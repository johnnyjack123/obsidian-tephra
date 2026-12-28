import type { GuardSettings } from './core/editValidator';
import { MAX_RECENT_MODELS, type RecentModel } from './core/models';
import { noteKindOf } from './core/noteFiles';
import type { EffortSetting, SessionMode } from './types';

export type { EffortSetting };

/** API family a provider profile speaks. */
export type ProviderKind = 'openai-compatible' | 'anthropic';

/** How tools are offered to the model. */
export type ToolMode = 'native' | 'json';


/** Search backend used by the plugin's own web tools. */
export type SearchProvider = 'none' | 'duckduckgo' | 'searxng' | 'brave' | 'tavily';

/**
 * A configured model endpoint. API keys are not stored here but in
 * Obsidian's secret storage; the profile only keeps the secret's name.
 */
export interface ProviderProfile {
  /** Unique id. */
  id: string;
  /** Display name. */
  name: string;
  /** API family. */
  kind: ProviderKind;
  /** Base URL, e.g. `http://127.0.0.1:8080/v1` or `https://api.anthropic.com`. */
  baseUrl: string;
  /** Model id; may be empty for servers that serve a single model (llama.cpp, Strata). */
  model: string;
  /** Name of the secret in Obsidian's secret storage holding the API key ('' = none). */
  apiKeySecret: string;
  /** Maximum output tokens per request. */
  maxTokens: number;
  /** Sampling temperature for OpenAI-compatible servers (`null` = server default). */
  temperature: number | null;
  /** Native tool calling or the JSON-in-text fallback for models without tool support. */
  toolMode: ToolMode;
  /**
   * Default reasoning effort of chats using this profile: Anthropic's
   * `output_config.effort`, `reasoning_effort` for llama.cpp and Strata, or
   * `reasoning.effort` for OpenRouter.
   */
  effort: EffortSetting;
  /** Anthropic only: let the API retry a refused request on a fallback model. */
  refusalFallback: boolean;
  /** Context window in tokens; 0 = ask the server. */
  contextWindow: number;
  /**
   * Replace older copies of a note in the history with a placeholder once a
   * newer copy follows. Saves context but changes earlier messages, which
   * defeats prompt caching from that point on.
   */
  pruneOldNotes: boolean;
  /** Anthropic only: use Anthropic's server-side web search and fetch instead of the plugin's search backend. */
  nativeWebSearch: boolean;
}

/** Settings of the plugin's own web research tools. */
export interface WebSettings {
  /** Search backend. */
  provider: SearchProvider;
  /** Base URL of a SearXNG instance (JSON output must be enabled there). */
  searxngUrl: string;
  /** Secret name of the API key for Brave or Tavily. */
  apiKeySecret: string;
  /** Results returned per search. */
  maxResults: number;
  /** Characters of a web page handed to the model per fetch. */
  maxPageChars: number;
  /** Turn web research on for new sessions. */
  enabledByDefault: boolean;
}

/** All plugin settings. */
export interface TephraSettings {
  /** Configured endpoints. */
  profiles: ProviderProfile[];
  /** Profile used for new sessions. */
  defaultProfileId: string;
  /** Edit mode for new sessions. */
  defaultMode: SessionMode;
  /** Confirmation thresholds for edits. */
  guard: GuardSettings;
  /** Maximum model round trips per user message. */
  maxSteps: number;
  /** Maximum characters of a note returned per read_note call. */
  maxNoteChars: number;
  /** Send the origin note with the first message and whenever it changed. */
  autoAttachOrigin: boolean;
  /**
   * Notes longer than this many characters (and with at least two headings)
   * are read section by section: the agent gets their outline first and
   * reads only the sections it needs. 0 always sends whole notes.
   */
  outlineThreshold: number;
  /** Summarize the conversation automatically when the context window fills up. */
  autoCompact: boolean;
  /** Context usage in percent of the window at which the conversation is summarized. */
  compactAt: number;
  /** Look up context windows on models.dev when the server does not report them. */
  modelsDev: boolean;
  /** Stream answers token by token where the server allows it. */
  streaming: boolean;
  /** Show token speed, prefill time and cache hits under answers. */
  showStats: boolean;
  /** Highlight text the agent changed. */
  showChanges: boolean;
  /** Show comments expanded instead of as a compact marker. */
  commentsExpanded: boolean;
  /** How long pings stay visible, in seconds. */
  pingSeconds: number;
  /** Name shown on the agent's cursor. */
  agentName: string;
  /** Scroll open notes to follow the agent's cursor. */
  followAgent: boolean;
  /** Show the "Ask" button next to text selections in notes that belong to a chat. */
  selectionButton: boolean;
  /** Web research. */
  web: WebSettings;
  /** Models the user chatted with recently, newest first, offered first in the model picker. */
  recentModels: RecentModel[];
  /**
   * Instructions the user wrote for every chat (tone, answer length, facts
   * about themselves). Appended to the system prompt, so editing them costs
   * the prompt cache once; at most {@link MAX_PERSONAL_INSTRUCTIONS} characters.
   */
  personalInstructions: string;
  /**
   * Notes shared with every chat without asking (vault paths of Markdown
   * notes, canvases and bases), at most {@link MAX_ALWAYS_SHARED}. Each chat
   * lists them under its access like any other shared note.
   */
  alwaysShared: string[];
}

/** Most notes the settings can share with every chat. */
export const MAX_ALWAYS_SHARED = 20;

/** Maximum length of {@link TephraSettings.personalInstructions} in characters. */
export const MAX_PERSONAL_INSTRUCTIONS = 4000;

/** Smallest and largest value of a numeric setting. */
export interface SettingRange {
  /** Smallest allowed value. */
  min: number;
  /** Largest allowed value. */
  max: number;
}

/**
 * Ranges of the numeric settings. Stored values outside are clamped on load,
 * and the settings tab refuses them.
 */
export const SETTING_RANGES = {
  maxSteps: { min: 1, max: 40 },
  maxNoteChars: { min: 2000, max: 500_000 },
  /** 0 is allowed as well: it always sends whole notes. */
  outlineThreshold: { min: 2000, max: 1_000_000 },
  compactAt: { min: 50, max: 95 },
  pingSeconds: { min: 5, max: 3600 },
  /** In percent of a note; stored as a fraction in {@link GuardSettings.maxDeletionRatio}. */
  deletionPercent: { min: 5, max: 100 },
  maxDeletedChars: { min: 0, max: 1_000_000 },
  webMaxResults: { min: 1, max: 10 },
  webMaxPageChars: { min: 2000, max: 60_000 },
} as const satisfies Record<string, SettingRange>;

/**
 * Lists the effort levels a profile kind supports, lowest first (without `default`).
 *
 * @param kind - API family.
 * @returns Selectable levels.
 */
export function effortLevels(kind: ProviderKind): EffortSetting[] {
  // Current Claude models cannot turn thinking off; local servers rarely know levels above "high".
  return kind === 'anthropic' ? ['low', 'medium', 'high', 'xhigh', 'max'] : ['none', 'low', 'medium', 'high'];
}

/**
 * Maps an effort level to the closest one the profile kind supports.
 *
 * @param kind - API family.
 * @param effort - Requested level.
 * @returns A level from {@link effortLevels}, or `default`.
 */
export function effectiveEffort(kind: ProviderKind, effort: EffortSetting): EffortSetting {
  if (effort === 'default') {
    return effort;
  }
  if (kind === 'anthropic') {
    return effort === 'none' ? 'low' : effort;
  }
  return effort === 'xhigh' || effort === 'max' ? 'high' : effort;
}

/**
 * Tells whether a value is a known effort level.
 *
 * @param value - Any value.
 * @returns `true` for an {@link EffortSetting}.
 */
export function isEffort(value: unknown): value is EffortSetting {
  return typeof value === 'string' && ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value);
}

/** Built-in profiles; the user can edit or delete them. */
export const DEFAULT_PROFILES: ProviderProfile[] = [
  {
    id: 'llamacpp-local',
    name: 'llama.cpp',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: '',
    apiKeySecret: '',
    maxTokens: 4096,
    temperature: 0.3,
    toolMode: 'native',
    effort: 'default',
    refusalFallback: false,
    contextWindow: 0,
    pruneOldNotes: false,
    nativeWebSearch: false,
  },
  {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    kind: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-opus-5-5',
    apiKeySecret: '',
    maxTokens: 16000,
    temperature: null,
    toolMode: 'native',
    effort: 'medium',
    refusalFallback: true,
    contextWindow: 0,
    pruneOldNotes: false,
    nativeWebSearch: true,
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: '',
    apiKeySecret: '',
    maxTokens: 8192,
    temperature: 0.3,
    toolMode: 'native',
    effort: 'default',
    refusalFallback: false,
    contextWindow: 0,
    pruneOldNotes: false,
    nativeWebSearch: false,
  },
];

/** Profile template for a local Strata server. */
export const STRATA_PROFILE: Omit<ProviderProfile, 'id'> = {
  ...DEFAULT_PROFILES[0],
  name: 'Strata',
  baseUrl: 'http://127.0.0.1:8080/v1',
};

/** Default web research settings. */
export const DEFAULT_WEB: WebSettings = {
  provider: 'duckduckgo',
  searxngUrl: 'http://127.0.0.1:8888',
  apiKeySecret: '',
  maxResults: 5,
  maxPageChars: 12000,
  enabledByDefault: false,
};

/** Default settings for a fresh install. */
export const DEFAULT_SETTINGS: TephraSettings = {
  profiles: DEFAULT_PROFILES,
  defaultProfileId: 'llamacpp-local',
  defaultMode: 'propose',
  guard: {
    maxDeletionRatio: 0.25,
    maxDeletedChars: 1500,
    confirmFrontmatter: true,
    confirmLinkRemoval: true,
  },
  maxSteps: 12,
  maxNoteChars: 60000,
  autoAttachOrigin: true,
  outlineThreshold: 16000,
  autoCompact: true,
  compactAt: 80,
  modelsDev: true,
  streaming: true,
  showStats: true,
  showChanges: true,
  commentsExpanded: false,
  pingSeconds: 60,
  agentName: 'Agent',
  followAgent: false,
  selectionButton: true,
  web: DEFAULT_WEB,
  recentModels: [],
  personalInstructions: '',
  alwaysShared: [],
};

/**
 * Merges stored settings with defaults so new options get sensible values
 * after an update and malformed values are replaced.
 *
 * @param stored - Whatever `loadData()` returned.
 * @returns Complete, sanitized settings.
 */
export function mergeSettings(stored: unknown): TephraSettings {
  const data = (typeof stored === 'object' && stored !== null ? stored : {}) as Partial<TephraSettings>;
  const profiles = Array.isArray(data.profiles) && data.profiles.length > 0 ? data.profiles.map(sanitizeProfile) : structuredClone(DEFAULT_PROFILES);
  const defaultProfileId = profiles.some((p) => p.id === data.defaultProfileId) ? (data.defaultProfileId as string) : profiles[0].id;
  const storedMode = (data.defaultMode as string | undefined) === 'permissive' ? 'edit' : data.defaultMode;
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    ...data,
    profiles,
    defaultProfileId,
    defaultMode: isMode(storedMode) ? storedMode : DEFAULT_SETTINGS.defaultMode,
    guard: { ...DEFAULT_SETTINGS.guard, ...(data.guard ?? {}) },
    maxSteps: clampToRange(data.maxSteps, SETTING_RANGES.maxSteps, DEFAULT_SETTINGS.maxSteps),
    maxNoteChars: clampToRange(data.maxNoteChars, SETTING_RANGES.maxNoteChars, DEFAULT_SETTINGS.maxNoteChars),
    outlineThreshold: data.outlineThreshold === 0 ? 0 : clampToRange(data.outlineThreshold, SETTING_RANGES.outlineThreshold, DEFAULT_SETTINGS.outlineThreshold),
    autoCompact: typeof data.autoCompact === 'boolean' ? data.autoCompact : DEFAULT_SETTINGS.autoCompact,
    compactAt: clampToRange(data.compactAt, SETTING_RANGES.compactAt, DEFAULT_SETTINGS.compactAt),
    modelsDev: typeof data.modelsDev === 'boolean' ? data.modelsDev : DEFAULT_SETTINGS.modelsDev,
    pingSeconds: clampToRange(data.pingSeconds, SETTING_RANGES.pingSeconds, DEFAULT_SETTINGS.pingSeconds),
    selectionButton: typeof data.selectionButton === 'boolean' ? data.selectionButton : DEFAULT_SETTINGS.selectionButton,
    streaming: typeof data.streaming === 'boolean' ? data.streaming : DEFAULT_SETTINGS.streaming,
    showStats: typeof data.showStats === 'boolean' ? data.showStats : DEFAULT_SETTINGS.showStats,
    web: sanitizeWeb(data.web),
    recentModels: sanitizeRecents(data.recentModels, profiles),
    personalInstructions: typeof data.personalInstructions === 'string' ? data.personalInstructions.slice(0, MAX_PERSONAL_INSTRUCTIONS) : '',
    alwaysShared: sanitizeAlwaysShared(data.alwaysShared),
  };
}

/** Keeps distinct path strings of shareable files; the note gate checks each path again on every access. */
function sanitizeAlwaysShared(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const paths = (raw as unknown[]).filter((path): path is string => typeof path === 'string' && noteKindOf(path) !== null);
  return [...new Set(paths)].slice(0, MAX_ALWAYS_SHARED);
}

function sanitizeRecents(raw: unknown, profiles: ProviderProfile[]): RecentModel[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const known = new Set(profiles.map((profile) => profile.id));
  return (raw as unknown[])
    .filter((entry): entry is RecentModel => {
      if (typeof entry !== 'object' || entry === null) {
        return false;
      }
      const candidate = entry as Record<string, unknown>;
      return typeof candidate.profileId === 'string' && typeof candidate.model === 'string' && known.has(candidate.profileId);
    })
    .map((entry) => ({ profileId: entry.profileId, model: entry.model, name: typeof entry.name === 'string' ? entry.name : entry.model, usedAt: typeof entry.usedAt === 'number' ? entry.usedAt : 0 }))
    .slice(0, MAX_RECENT_MODELS);
}

function sanitizeProfile(raw: Partial<ProviderProfile>): ProviderProfile {
  const base = raw.kind === 'anthropic' ? DEFAULT_PROFILES[1] : DEFAULT_PROFILES[0];
  return {
    ...base,
    ...raw,
    id: typeof raw.id === 'string' && raw.id ? raw.id : `profile-${Math.random().toString(16).slice(2, 10)}`,
    kind: raw.kind === 'anthropic' ? 'anthropic' : 'openai-compatible',
    toolMode: raw.toolMode === 'json' ? 'json' : 'native',
    maxTokens: clampNumber(raw.maxTokens, 256, 128000, base.maxTokens),
    contextWindow: clampNumber(raw.contextWindow, 0, 10_000_000, 0),
    pruneOldNotes: raw.pruneOldNotes === true,
    nativeWebSearch: typeof raw.nativeWebSearch === 'boolean' ? raw.nativeWebSearch : raw.kind === 'anthropic',
    effort: isEffort(raw.effort) ? raw.effort : base.effort,
  };
}

function sanitizeWeb(raw: Partial<WebSettings> | undefined): WebSettings {
  const value = raw ?? {};
  const providers: SearchProvider[] = ['none', 'duckduckgo', 'searxng', 'brave', 'tavily'];
  return {
    ...DEFAULT_WEB,
    ...value,
    provider: providers.includes(value.provider as SearchProvider) ? (value.provider as SearchProvider) : DEFAULT_WEB.provider,
    searxngUrl: typeof value.searxngUrl === 'string' ? value.searxngUrl : DEFAULT_WEB.searxngUrl,
    apiKeySecret: typeof value.apiKeySecret === 'string' ? value.apiKeySecret : '',
    maxResults: clampToRange(value.maxResults, SETTING_RANGES.webMaxResults, DEFAULT_WEB.maxResults),
    maxPageChars: clampToRange(value.maxPageChars, SETTING_RANGES.webMaxPageChars, DEFAULT_WEB.maxPageChars),
    enabledByDefault: value.enabledByDefault === true,
  };
}

function isMode(value: unknown): value is SessionMode {
  return value === 'feedback' || value === 'propose' || value === 'edit';
}

function clampToRange(value: unknown, range: SettingRange, fallback: number): number {
  return clampNumber(value, range.min, range.max, fallback);
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}
