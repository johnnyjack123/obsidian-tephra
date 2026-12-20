import { requestUrl } from 'obsidian';
import { CATALOG_VERSION, compactCatalog, lookupModel, MODELS_DEV_URL, type CatalogMatch, type CompactCatalog } from '../core/modelCatalog';
import { isLocalUrl } from '../core/web';
import type { PluginFolder } from '../security/FileGuard';
import type { ProviderProfile } from '../settings';

/** How long the downloaded catalog is used before it is fetched again. */
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** After a failed download, wait this long before trying again. */
const RETRY_AFTER_MS = 10 * 60 * 1000;

interface CacheFile extends CompactCatalog {
  fetchedAt: number;
  version?: number;
}

/**
 * Model limits and list prices from models.dev, for profiles whose server
 * does not report its context window and for estimating what calls cost. The catalog is downloaded as a whole (no model name
 * leaves the device), reduced and cached in the plugin folder for a week.
 * Local servers are never looked up: their window is whatever they were
 * started with, not the model's maximum.
 */
export class ModelCatalog {
  private catalog: CompactCatalog | null = null;
  private loading: Promise<CompactCatalog | null> | null = null;
  private failedAt = 0;

  /**
   * @param folder - The plugin's own folder, as the guard confines it.
   * @param cachePath - Path of the cache file inside the plugin folder.
   * @param enabled - Whether lookups are allowed (setting).
   */
  constructor(
    private readonly folder: PluginFolder,
    private readonly cachePath: string,
    private readonly enabled: () => boolean,
  ) {}

  /**
   * Looks up the profile's model.
   *
   * @param profile - Provider profile.
   * @returns The model's limits, or `null` if lookups are off, the server is local, or the model is unknown.
   */
  async lookup(profile: ProviderProfile): Promise<CatalogMatch | null> {
    if (!this.enabled() || !profile.model.trim() || isLocalEndpoint(profile.baseUrl)) {
      return null;
    }
    const catalog = await this.load();
    return catalog ? lookupModel(catalog, profile.baseUrl, profile.model) : null;
  }

  private load(): Promise<CompactCatalog | null> {
    if (this.catalog) {
      return Promise.resolve(this.catalog);
    }
    if (!this.loading) {
      this.loading = this.read().then((catalog) => {
        this.catalog = catalog;
        this.loading = null;
        return catalog;
      });
    }
    return this.loading;
  }

  private async read(): Promise<CompactCatalog | null> {
    let stale: CompactCatalog | null = null;
    try {
      if (await this.folder.exists(this.cachePath)) {
        const cached = JSON.parse(await this.folder.read(this.cachePath)) as Partial<CacheFile>;
        if (typeof cached.fetchedAt === 'number' && typeof cached.providers === 'object' && cached.providers !== null) {
          const catalog: CompactCatalog = { providers: cached.providers };
          // Caches written before prices were kept are replaced right away.
          if (cached.version === CATALOG_VERSION && Date.now() - cached.fetchedAt < MAX_AGE_MS) {
            return catalog;
          }
          stale = catalog;
        }
      }
    } catch (error) {
      console.warn('[tephra] Could not read the models.dev cache', error);
    }
    if (Date.now() - this.failedAt < RETRY_AFTER_MS) {
      return stale;
    }
    try {
      const response = await requestUrl({ url: MODELS_DEV_URL, method: 'GET', throw: false });
      if (response.status === 200) {
        const catalog = compactCatalog(response.json);
        const file: CacheFile = { fetchedAt: Date.now(), version: CATALOG_VERSION, ...catalog };
        await this.folder.write(this.cachePath, JSON.stringify(file)).catch((error: unknown) => console.warn('[tephra] Could not cache the models.dev catalog', error));
        return catalog;
      }
      console.warn(`[tephra] models.dev answered ${response.status}`);
    } catch (error) {
      console.warn('[tephra] Could not download the models.dev catalog', error);
    }
    this.failedAt = Date.now();
    return stale;
  }
}

function isLocalEndpoint(baseUrl: string): boolean {
  try {
    return isLocalUrl(new URL(baseUrl));
  } catch {
    return true;
  }
}
