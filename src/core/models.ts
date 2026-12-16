/**
 * Model lists of endpoints (OpenRouter, OpenAI-compatible servers, the
 * Anthropic API), the user's recently used models, and prices. Pure: no
 * Obsidian dependency, so it runs in tests.
 */
import type { CallStats } from '../types';

/** One model an endpoint offers. */
export interface ModelInfo {
  /** Id sent to the API, e.g. `anthropic/claude-sonnet-5-5`. */
  id: string;
  /** Short display name without the vendor prefix, e.g. `Claude Sonnet 5.5`. */
  name: string;
  /** Vendor, from the display name (`Anthropic: …`) or the id (`anthropic/…`). */
  vendor: string | null;
  /** Context window in tokens, if listed. */
  context: number | null;
  /** List prices in US dollars per million tokens, if listed. */
  prices: ModelPrices | null;
  /** Whether the model can call tools; `null` when the list does not say. */
  tools: boolean | null;
  /** Release or listing date (epoch milliseconds), if known. */
  created: number | null;
}

/** List prices in US dollars per million tokens. */
export interface ModelPrices {
  /** Prompt tokens. */
  input: number;
  /** Generated tokens. */
  output: number;
  /** Prompt tokens read from the cache, if priced separately. */
  cacheRead: number | null;
  /** Prompt tokens written to the cache, if priced separately. */
  cacheWrite: number | null;
}

/** A model the user picked or chatted with, newest first in {@link rememberModel}. */
export interface RecentModel {
  /** Provider profile the model belongs to. */
  profileId: string;
  /** Model id; empty for servers that serve a single model. */
  model: string;
  /** Display name at the time it was used. */
  name: string;
  /** Epoch milliseconds of the last use. */
  usedAt: number;
}

/** How many recently used models are remembered. */
export const MAX_RECENT_MODELS = 8;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

/** OpenRouter lists prices per token as strings; `-1` means "varies" (routers). */
function perMillion(value: unknown): number | null {
  const number = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  return Number.isFinite(number) && number >= 0 ? Math.round(number * 1e6 * 1e6) / 1e6 : null;
}

/**
 * Splits a model's display name into vendor and short name, e.g.
 * `Anthropic: Claude Sonnet 5.5` into `Anthropic` and `Claude Sonnet 5.5`.
 * Without a usable name, the id is shortened instead: its last path segment
 * without a `.gguf` extension.
 *
 * @param id - Model id.
 * @param name - Display name from the model list, if any.
 * @returns Vendor (or `null`) and short name.
 */
export function splitModelName(id: string, name?: string | null): { vendor: string | null; name: string } {
  const label = (name ?? '').trim();
  const slash = id.indexOf('/');
  const idVendor = slash > 0 && !id.startsWith('/') ? id.slice(0, slash) : null;
  if (label && label !== id) {
    const colon = label.indexOf(': ');
    if (colon > 0 && colon < 40) {
      return { vendor: label.slice(0, colon), name: label.slice(colon + 2) };
    }
    return { vendor: idVendor, name: label };
  }
  const tail = id.split(/[\\/]/).filter(Boolean).pop() ?? id;
  return { vendor: idVendor, name: tail.replace(/\.gguf$/i, '') || id };
}

/**
 * Reads the answer of an OpenAI-compatible `GET /models`: OpenRouter's rich
 * entries (name, context length, prices, supported parameters) as well as
 * the bare ids llama.cpp, LM Studio or Ollama return.
 *
 * @param raw - Parsed response body.
 * @returns The models; malformed entries are skipped.
 */
export function parseOpenAiModels(raw: unknown): ModelInfo[] {
  const list = isRecord(raw) && Array.isArray(raw.data) ? raw.data : Array.isArray(raw) ? raw : [];
  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id.trim() || seen.has(entry.id)) {
      continue;
    }
    seen.add(entry.id);
    const { vendor, name } = splitModelName(entry.id, typeof entry.name === 'string' ? entry.name : null);
    const pricing = isRecord(entry.pricing) ? entry.pricing : null;
    const input = perMillion(pricing?.prompt);
    const output = perMillion(pricing?.completion);
    const params = Array.isArray(entry.supported_parameters) ? entry.supported_parameters.filter((p): p is string => typeof p === 'string') : null;
    const topProvider = isRecord(entry.top_provider) ? entry.top_provider : null;
    const meta = isRecord(entry.meta) ? entry.meta : null;
    const created = positive(entry.created);
    models.push({
      id: entry.id,
      name,
      vendor,
      context: positive(entry.context_length) ?? positive(topProvider?.context_length) ?? positive(entry.max_model_len) ?? positive(meta?.n_ctx_train) ?? null,
      prices: input !== null && output !== null ? { input, output, cacheRead: perMillion(pricing?.input_cache_read), cacheWrite: perMillion(pricing?.input_cache_write) } : null,
      tools: params ? params.includes('tools') : null,
      // OpenAI-style lists give seconds; anything larger is already milliseconds.
      created: created === null ? null : created < 1e11 ? created * 1000 : created,
    });
  }
  return models;
}

/**
 * Reads the Anthropic Models API entries.
 *
 * @param items - Entries with `id`, `display_name`, `created_at` and `max_input_tokens`.
 * @returns The models. Anthropic does not list prices; every model can call tools.
 */
export function parseAnthropicModels(items: readonly unknown[]): ModelInfo[] {
  const models: ModelInfo[] = [];
  for (const entry of items) {
    if (!isRecord(entry) || typeof entry.id !== 'string' || !entry.id) {
      continue;
    }
    if (entry.lifecycle === 'retired') {
      continue;
    }
    const created = typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : NaN;
    models.push({
      id: entry.id,
      name: typeof entry.display_name === 'string' && entry.display_name ? entry.display_name : entry.id,
      vendor: 'Anthropic',
      context: positive(entry.max_input_tokens),
      prices: null,
      tools: true,
      created: Number.isFinite(created) && created > 0 ? created : null,
    });
  }
  return models;
}

/**
 * Puts a model at the top of the recently used list.
 *
 * @param list - Current list, newest first.
 * @param entry - The model that was used.
 * @param max - How many entries to keep.
 * @returns A new list, newest first, without duplicates.
 */
export function rememberModel(list: readonly RecentModel[], entry: RecentModel, max = MAX_RECENT_MODELS): RecentModel[] {
  const rest = list.filter((item) => !(item.profileId === entry.profileId && item.model === entry.model));
  return [entry, ...rest].slice(0, max);
}

/**
 * Tells whether remembering a model would change the order or names of the
 * list (a new use of the newest entry only updates its time).
 *
 * @param list - Current list, newest first.
 * @param entry - The model that was used.
 * @returns `true` if the list would look different.
 */
export function changesRecents(list: readonly RecentModel[], entry: RecentModel): boolean {
  const first = list[0];
  return !first || first.profileId !== entry.profileId || first.model !== entry.model || first.name !== entry.name;
}

/**
 * Filters and orders a model list for the picker. Without a query, models
 * used recently come first, then the newest. With a query, every word must
 * occur in the name, id or vendor; exact and prefix matches rank first.
 *
 * @param models - All models of the endpoint.
 * @param query - What the user typed.
 * @param recent - Ids of recently used models of this endpoint, newest first.
 * @returns The matching models in display order.
 */
export function searchModels(models: readonly ModelInfo[], query: string, recent: readonly string[] = []): ModelInfo[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const recentRank = new Map(recent.map((id, index) => [id, index]));
  const newestFirst = (a: ModelInfo, b: ModelInfo): number => (b.created ?? 0) - (a.created ?? 0) || a.name.localeCompare(b.name);
  if (words.length === 0) {
    return [...models].sort((a, b) => {
      const ra = recentRank.get(a.id) ?? Infinity;
      const rb = recentRank.get(b.id) ?? Infinity;
      return ra !== rb ? ra - rb : newestFirst(a, b);
    });
  }
  const whole = words.join(' ');
  const scored: Array<{ model: ModelInfo; score: number }> = [];
  for (const model of models) {
    const id = model.id.toLowerCase();
    const name = model.name.toLowerCase();
    const haystack = `${name} ${id} ${(model.vendor ?? '').toLowerCase()}`;
    if (!words.every((word) => haystack.includes(word))) {
      continue;
    }
    let score = 0;
    if (id === whole || name === whole) {
      score += 100;
    }
    if (name.startsWith(whole) || id.startsWith(whole) || id.includes(`/${whole}`)) {
      score += 20;
    }
    if (recentRank.has(model.id)) {
      score += 5;
    }
    scored.push({ model, score });
  }
  return scored.sort((a, b) => b.score - a.score || newestFirst(a.model, b.model)).map((entry) => entry.model);
}

/**
 * Estimates the price of a model call from list prices.
 *
 * @param stats - Token counts of the call.
 * @param prices - List prices per million tokens.
 * @returns US dollars, or `null` when the call reported no token counts.
 */
export function estimateCost(stats: Pick<CallStats, 'inputTokens' | 'cachedTokens' | 'cacheWriteTokens' | 'outputTokens'>, prices: ModelPrices): number | null {
  if (stats.inputTokens === null && stats.outputTokens === null) {
    return null;
  }
  const input = stats.inputTokens ?? 0;
  const cached = Math.min(input, stats.cachedTokens ?? 0);
  const written = Math.min(input - cached, stats.cacheWriteTokens ?? 0);
  const fresh = input - cached - written;
  const total = fresh * prices.input + cached * (prices.cacheRead ?? prices.input) + written * (prices.cacheWrite ?? prices.input) + (stats.outputTokens ?? 0) * prices.output;
  return total / 1e6;
}

/** What a chat cost so far. */
export interface CostSummary {
  /** US dollars of all calls with a known price. */
  total: number;
  /** Calls with a known price. */
  priced: number;
  /** Whether part of the total is estimated from list prices. */
  estimated: boolean;
  /** Upstream provider of the latest call that reported one. */
  lastProvider: string | null;
}

/**
 * Adds up the prices of all model calls in a chat.
 *
 * @param calls - Statistics of every call, oldest first.
 * @returns The total and where it comes from.
 */
export function summarizeCost(calls: readonly CallStats[]): CostSummary {
  const summary: CostSummary = { total: 0, priced: 0, estimated: false, lastProvider: null };
  for (const stats of calls) {
    if (typeof stats.cost === 'number' && Number.isFinite(stats.cost)) {
      summary.total += stats.cost;
      summary.priced++;
      summary.estimated ||= stats.costEstimated === true;
    }
    if (stats.provider) {
      summary.lastProvider = stats.provider;
    }
  }
  return summary;
}
