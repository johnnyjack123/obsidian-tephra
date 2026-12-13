import type { App } from 'obsidian';
import type { ProviderProfile } from '../settings';
import { AnthropicProvider } from './anthropic';
import { OpenAICompatibleProvider } from './openaiCompatible';
import type { LlmProvider } from './types';

/**
 * Reads the API key of a profile from Obsidian's secret storage.
 *
 * @param app - The Obsidian app.
 * @param profile - Profile whose secret should be read.
 * @returns The key, or `null` if none is configured.
 */
export function readApiKey(app: App, profile: ProviderProfile): string | null {
  if (!profile.apiKeySecret) {
    return null;
  }
  return app.secretStorage.getSecret(profile.apiKeySecret);
}

/**
 * Creates a provider client for a profile.
 *
 * @param app - The Obsidian app (for secret storage).
 * @param profile - Endpoint configuration.
 * @param streaming - Whether answers may be streamed.
 * @returns A ready-to-use provider.
 */
export function createProvider(app: App, profile: ProviderProfile, streaming: boolean): LlmProvider {
  const apiKey = readApiKey(app, profile);
  if (profile.kind === 'anthropic') {
    return new AnthropicProvider(profile, apiKey, streaming);
  }
  return new OpenAICompatibleProvider(profile, apiKey, streaming);
}
