/**
 * Lookup of model limits and list prices in the public models.dev catalog,
 * for servers that do not report their context window themselves (OpenAI,
 * Mistral, Groq, ...) and for estimating what a call cost.
 * The whole catalog is downloaded and searched locally, so the request never
 * reveals which model is used. No Obsidian dependency.
 */

import type { ModelPrices } from './models';

/** Where the catalog is downloaded from. */
export const MODELS_DEV_URL = 'https://models.dev/api.json';

/** Version of the compact format; caches of another version are fetched again. */
export const CATALOG_VERSION = 2;

/** Limits of one model, in tokens. */
export interface CatalogLimits {
  /** Maximum prompt size: the input limit where the catalog has one, otherwise the context window. */
  window: number;
  /** Maximum output tokens, if listed. */
  output: number | null;
  /** List prices per million tokens, if listed. */
  prices?: ModelPrices | null;
}

/** The catalog reduced to what the plugin needs. Model keys are lower case. */
export interface CompactCatalog {
  /** Providers by models.dev id. */
  providers: Record<string, { api: string | null; models: Record<string, CatalogLimits & { id: string }> }>;
}

/** A model found in the catalog. */
export interface CatalogMatch extends CatalogLimits {
  /** models.dev provider id. */
  provider: string;
  /** Model id as listed in the catalog. */
  model: string;
}

/** API hosts of providers whose catalog entry has no `api` field. */
const KNOWN_HOSTS: Record<string, string> = {
  'api.openai.com': 'openai',
  'api.anthropic.com': 'anthropic',
  'generativelanguage.googleapis.com': 'google',
  'api.groq.com': 'groq',
  'api.mistral.ai': 'mistral',
  'api.x.ai': 'xai',
  'api.together.xyz': 'togetherai',
  'api.together.ai': 'togetherai',
  'api.cerebras.ai': 'cerebras',
  'api.perplexity.ai': 'perplexity',
  'api.cohere.ai': 'cohere',
  'api.cohere.com': 'cohere',
  'api.deepinfra.com': 'deepinfra',
};

function positive(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : null;
}

function price(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Reads a models.dev `cost` object (US dollars per million tokens). */
function pricesOf(cost: unknown): ModelPrices | null {
  if (typeof cost !== 'object' || cost === null) {
    return null;
  }
  const record = cost as Record<string, unknown>;
  const input = price(record.input);
  const output = price(record.output);
  return input !== null && output !== null ? { input, output, cacheRead: price(record.cache_read), cacheWrite: price(record.cache_write) } : null;
}

/**
 * Reduces the raw models.dev `api.json` to providers, API hosts, limits and prices.
 * Malformed entries are skipped.
 *
 * @param raw - Parsed `api.json`.
 * @returns The compact catalog.
 */
export function compactCatalog(raw: unknown): CompactCatalog {
  const providers: CompactCatalog['providers'] = {};
  if (typeof raw !== 'object' || raw === null) {
    return { providers };
  }
  for (const [providerId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    const provider = value as { api?: unknown; models?: unknown };
    const models: CompactCatalog['providers'][string]['models'] = {};
    if (typeof provider.models === 'object' && provider.models !== null) {
      for (const [modelId, entry] of Object.entries(provider.models as Record<string, unknown>)) {
        const record = entry as { limit?: Record<string, unknown>; cost?: unknown } | null;
        const limit = record?.limit;
        const window = positive(limit?.input) ?? positive(limit?.context);
        if (window) {
          models[modelId.toLowerCase()] = { id: modelId, window, output: positive(limit?.output), prices: pricesOf(record?.cost) };
        }
      }
    }
    if (Object.keys(models).length > 0) {
      providers[providerId] = { api: typeof provider.api === 'string' ? provider.api : null, models };
    }
  }
  return { providers };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** Spellings of a model id worth trying: as typed, without an OpenRouter variant (`:free`) and without a `models/` prefix. */
function idVariants(model: string): string[] {
  const id = model.trim().toLowerCase();
  const variants = [id, id.replace(/:[a-z0-9-]+$/, ''), id.replace(/^models\//, '')];
  return [...new Set(variants.filter((v) => v.length > 0))];
}

function mostCommon(matches: CatalogMatch[]): CatalogMatch {
  const counts = new Map<number, number>();
  for (const match of matches) {
    counts.set(match.window, (counts.get(match.window) ?? 0) + 1);
  }
  return [...matches].sort((a, b) => (counts.get(b.window) ?? 0) - (counts.get(a.window) ?? 0) || a.window - b.window)[0];
}

/**
 * Finds a model's limits. First among the providers that serve the
 * profile's base URL, then at the vendor named in a `vendor/model` id;
 * otherwise the same id at any provider, taking the window most providers
 * agree on (the smaller one on a tie). Without an exact id, the part after
 * the last slash is tried the same way.
 *
 * @param catalog - The compact catalog.
 * @param baseUrl - The profile's base URL.
 * @param model - The profile's model id.
 * @returns The limits, or `null` if the model is not in the catalog.
 */
export function lookupModel(catalog: CompactCatalog, baseUrl: string, model: string): CatalogMatch | null {
  const variants = idVariants(model);
  if (variants.length === 0) {
    return null;
  }
  const host = hostOf(baseUrl);
  const entries = Object.entries(catalog.providers);
  const serving = entries.filter(([id, provider]) => (host && KNOWN_HOSTS[host] === id) || (provider.api !== null && host !== '' && hostOf(provider.api) === host));
  for (const [providerId, provider] of serving) {
    for (const variant of variants) {
      const found = provider.models[variant];
      if (found) {
        return { provider: providerId, model: found.id, window: found.window, output: found.output, prices: found.prices ?? null };
      }
    }
  }

  const vendor = model.includes('/') ? model.trim().split('/')[0].toLowerCase() : null;
  const bare = [...new Set(variants.map((v) => v.slice(v.lastIndexOf('/') + 1)))].filter((v) => !variants.includes(v));
  // "vendor/model" names its original provider: its own listing is the most reliable one.
  const original = vendor ? catalog.providers[vendor] : undefined;
  const fromVendor = original ? bare.map((c) => original.models[c]).find((entry) => entry !== undefined) : undefined;
  if (vendor && fromVendor) {
    return { provider: vendor, model: fromVendor.id, window: fromVendor.window, output: fromVendor.output, prices: fromVendor.prices ?? null };
  }
  for (const candidates of [variants, bare]) {
    const matches: CatalogMatch[] = [];
    for (const [providerId, provider] of entries) {
      const found = candidates.map((c) => provider.models[c]).find((entry) => entry !== undefined);
      if (found) {
        matches.push({ provider: providerId, model: found.id, window: found.window, output: found.output, prices: found.prices ?? null });
      }
    }
    if (matches.length > 0) {
      return (vendor ? matches.find((match) => match.provider === vendor) : undefined) ?? mostCommon(matches);
    }
  }
  return null;
}
