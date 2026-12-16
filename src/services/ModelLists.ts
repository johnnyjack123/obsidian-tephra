import { Events, type EventRef } from 'obsidian';
import type { ModelInfo } from '../core/models';
import type { LlmProvider } from '../llm/types';
import type { ProviderProfile } from '../settings';

/** How long a loaded model list is used before it is fetched again. */
const MAX_AGE_MS = 30 * 60 * 1000;

interface Entry {
  models: ModelInfo[];
  at: number;
}

/**
 * Model lists of the configured endpoints, loaded on demand (when the model
 * picker opens) and kept in memory for half an hour. Only the endpoint
 * itself is asked; nothing about the user's notes is sent.
 *
 * Events: `changed` (profileId) after a list was loaded.
 */
export class ModelLists extends Events {
  private readonly lists = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<ModelInfo[]>>();

  /**
   * @param providerFor - Creates a client for a profile.
   */
  constructor(private readonly providerFor: (profile: ProviderProfile) => LlmProvider) {
    super();
  }

  /**
   * Subscribes to newly loaded lists.
   *
   * @param callback - Receives the profile id.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onChanged(callback: (profileId: string) => void): EventRef {
    return this.on('changed', (...data: unknown[]) => callback(data[0] as string));
  }

  /**
   * Returns the list loaded last for a profile, however old.
   *
   * @param profile - Provider profile.
   * @returns The models, or `null` if the list was never loaded.
   */
  cached(profile: ProviderProfile): ModelInfo[] | null {
    return this.lists.get(keyOf(profile))?.models ?? null;
  }

  /**
   * Finds a model in the loaded list of a profile.
   *
   * @param profile - Provider profile.
   * @param id - Model id.
   * @returns The entry, or `undefined` if the list is not loaded or lacks the model.
   */
  find(profile: ProviderProfile, id: string): ModelInfo | undefined {
    const wanted = id.trim();
    return wanted ? this.cached(profile)?.find((model) => model.id === wanted) : undefined;
  }

  /**
   * Loads the model list of a profile, or returns the one loaded within the
   * last half hour. Concurrent calls share one request.
   *
   * @param profile - Provider profile.
   * @param force - Load again even if a recent list exists.
   * @returns The models.
   * @throws {LlmError} When the endpoint cannot be reached or has no model list.
   */
  async load(profile: ProviderProfile, force = false): Promise<ModelInfo[]> {
    const key = keyOf(profile);
    const entry = this.lists.get(key);
    if (entry && !force && Date.now() - entry.at < MAX_AGE_MS) {
      return entry.models;
    }
    const running = this.pending.get(key);
    if (running) {
      return running;
    }
    const request = this.providerFor(profile)
      .listModels()
      .then((models) => {
        this.lists.set(key, { models, at: Date.now() });
        this.trigger('changed', profile.id);
        return models;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, request);
    return request;
  }

  /** Forgets all lists, e.g. after the profiles changed. */
  clear(): void {
    this.lists.clear();
  }
}

/** Lists depend on where the profile points, not only on its id. */
function keyOf(profile: ProviderProfile): string {
  return `${profile.id}|${profile.kind}|${profile.baseUrl.trim()}`;
}
