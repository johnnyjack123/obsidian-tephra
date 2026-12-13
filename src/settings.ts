import type { GuardSettings } from './core/editValidator';
import type { SessionMode } from './types';

/** API family a provider profile speaks. */
export type ProviderKind = 'openai-compatible' | 'anthropic';

/** How tools are offered to the model. */
export type ToolMode = 'native' | 'json';

/** Effort setting for Anthropic models; `default` sends nothing. */
export type EffortSetting = 'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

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
  /** Model id; may be empty for servers that serve a single model (llama.cpp). */
  model: string;
  /** Name of the secret in Obsidian's secret storage holding the API key ('' = none). */
  apiKeySecret: string;
  /** Maximum output tokens per request. */
  maxTokens: number;
  /** Sampling temperature for OpenAI-compatible servers (`null` = server default). */
  temperature: number | null;
  /** Native tool calling or the JSON-in-text fallback for models without tool support. */
  toolMode: ToolMode;
  /** Anthropic only: reasoning effort. */
  effort: EffortSetting;
  /** Anthropic only: let the API retry a refused request on a fallback model. */
  refusalFallback: boolean;
}

/** All plugin settings. */
export interface ScopedAgentSettings {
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
  /** Show the "Fragen" button next to text selections in the editor. */
  selectionButton: boolean;
}

/** Built-in profiles; the user can edit or delete them. */
export const DEFAULT_PROFILES: ProviderProfile[] = [
  {
    id: 'llamacpp-local',
    name: 'llama.cpp (lokal)',
    kind: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:8080/v1',
    model: '',
    apiKeySecret: '',
    maxTokens: 4096,
    temperature: 0.3,
    toolMode: 'native',
    effort: 'default',
    refusalFallback: false,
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
  },
];

/** Default settings for a fresh install. */
export const DEFAULT_SETTINGS: ScopedAgentSettings = {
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
  showChanges: true,
  commentsExpanded: false,
  pingSeconds: 60,
  agentName: 'Agent',
  followAgent: false,
  selectionButton: true,
};

/**
 * Merges stored settings with defaults so new options get sensible values
 * after an update and malformed values are replaced.
 *
 * @param stored - Whatever `loadData()` returned.
 * @returns Complete, sanitized settings.
 */
export function mergeSettings(stored: unknown): ScopedAgentSettings {
  const data = (typeof stored === 'object' && stored !== null ? stored : {}) as Partial<ScopedAgentSettings>;
  const profiles = Array.isArray(data.profiles) && data.profiles.length > 0 ? data.profiles.map(sanitizeProfile) : structuredClone(DEFAULT_PROFILES);
  const defaultProfileId = profiles.some((p) => p.id === data.defaultProfileId) ? (data.defaultProfileId as string) : profiles[0].id;
  return {
    ...structuredClone(DEFAULT_SETTINGS),
    ...data,
    profiles,
    defaultProfileId,
    defaultMode: isMode(data.defaultMode) ? data.defaultMode : DEFAULT_SETTINGS.defaultMode,
    guard: { ...DEFAULT_SETTINGS.guard, ...(data.guard ?? {}) },
    maxSteps: clampNumber(data.maxSteps, 1, 40, DEFAULT_SETTINGS.maxSteps),
    maxNoteChars: clampNumber(data.maxNoteChars, 2000, 500000, DEFAULT_SETTINGS.maxNoteChars),
    pingSeconds: clampNumber(data.pingSeconds, 5, 3600, DEFAULT_SETTINGS.pingSeconds),
    selectionButton: typeof data.selectionButton === 'boolean' ? data.selectionButton : DEFAULT_SETTINGS.selectionButton,
  };
}

function sanitizeProfile(raw: Partial<ProviderProfile>): ProviderProfile {
  const base = DEFAULT_PROFILES[0];
  return {
    ...base,
    ...raw,
    id: typeof raw.id === 'string' && raw.id ? raw.id : `profile-${Math.random().toString(16).slice(2, 10)}`,
    kind: raw.kind === 'anthropic' ? 'anthropic' : 'openai-compatible',
    toolMode: raw.toolMode === 'json' ? 'json' : 'native',
    maxTokens: clampNumber(raw.maxTokens, 256, 128000, base.maxTokens),
  };
}

function isMode(value: unknown): value is SessionMode {
  return value === 'feedback' || value === 'propose' || value === 'permissive';
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, value));
}
