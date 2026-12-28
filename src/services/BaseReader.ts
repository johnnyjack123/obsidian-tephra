import { BasesView, Component, MarkdownRenderer, parseYaml, Plugin, stringifyYaml, type App, type BasesPropertyId, type QueryController } from 'obsidian';
import { MAX_BASE_ROWS, MAX_BASE_VIEWS, type BaseViewResult } from '../core/baseResults';
import { codeFence } from '../core/text';

/** How long one view may take to deliver its entries. */
const VIEW_TIMEOUT_MS = 4000;

/** The result of reading a base: what each view shows, or why nothing could be read. */
export type BaseReading = { ok: true; views: BaseViewResult[] } | { ok: false; reason: 'unavailable' | 'invalid' | 'timeout' };

/** Receives the entries of the one query it was created for. */
class ReaderView extends BasesView {
  readonly type: string;

  constructor(
    controller: QueryController,
    type: string,
    private readonly deliver: (view: ReaderView) => void,
  ) {
    super(controller);
    this.type = type;
  }

  onDataUpdated(): void {
    this.deliver(this);
  }
}

/** Holds a view type while one base is read; unloading it removes the type again. */
class ReaderRegistration extends Component {
  constructor(readonly app: App) {
    super();
  }
}

/**
 * Reads what a base shows, through Obsidian's own Bases engine: filters,
 * formulas, sorting and limits work exactly as in the base's view. Only the
 * base's definition is needed, which the caller has read through the note
 * gate; nothing here reads a file.
 *
 * Obsidian evaluates a base only for a view it renders, so each view is
 * rendered once, hidden, with a view type of Tephra's that just takes the
 * entries. The type is registered only while that happens, so it never shows
 * up in the layouts a user can pick for a base.
 */
export class BaseReader {
  private queue: Promise<unknown> = Promise.resolve();
  private counter = 0;

  /**
   * @param app - The Obsidian app.
   */
  constructor(private readonly app: App) {}

  /**
   * Evaluates every view of a base (up to {@link MAX_BASE_VIEWS}).
   *
   * @param path - Vault path of the base; formulas use it as `this`.
   * @param definition - The base's YAML, as read through the note gate.
   * @returns The entries of each view, or why they could not be read.
   */
  read(path: string, definition: string): Promise<BaseReading> {
    // One at a time: each read registers and removes its own view type.
    const next = this.queue.then(() => this.readNow(path, definition));
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async readNow(path: string, definition: string): Promise<BaseReading> {
    let config: Record<string, unknown>;
    try {
      const parsed: unknown = definition.trim() ? parseYaml(definition) : {};
      if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
        return { ok: false, reason: 'invalid' };
      }
      config = (parsed ?? {}) as Record<string, unknown>;
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    const declared = Array.isArray(config.views) ? (config.views as unknown[]).filter((view): view is Record<string, unknown> => typeof view === 'object' && view !== null) : [];
    // A base without views shows one table in Obsidian.
    const views = declared.length > 0 ? declared.slice(0, MAX_BASE_VIEWS) : [{ type: 'table', name: 'Table' }];
    const results: BaseViewResult[] = [];
    for (const view of views) {
      const result = await this.readView(path, config, view);
      if (!result.ok) {
        return result;
      }
      results.push(result.view);
    }
    return { ok: true, views: results };
  }

  private async readView(path: string, config: Record<string, unknown>, view: Record<string, unknown>): Promise<{ ok: true; view: BaseViewResult } | { ok: false; reason: 'unavailable' | 'timeout' }> {
    const type = `tephra-reader-${++this.counter}`;
    const registration = new ReaderRegistration(this.app);
    const rendered = new Component();
    const host = activeDocument.body.createDiv({ cls: 'tephra-base-reader', attr: { 'aria-hidden': 'true' } });
    registration.load();
    rendered.load();
    try {
      let deliver: (reader: ReaderView) => void = () => undefined;
      const delivered = new Promise<ReaderView>((resolve) => {
        deliver = resolve;
      });
      // Plugin.registerBasesView ties the type to the component it is called on; this one lives only for this read.
      const registered = Plugin.prototype.registerBasesView.call(registration, type, {
        name: 'Tephra',
        icon: 'bot',
        factory: (controller: QueryController) => new ReaderView(controller, type, (reader) => deliver(reader)),
      });
      if (!registered) {
        return { ok: false, reason: 'unavailable' };
      }
      const query = stringifyYaml({ ...config, views: [{ ...view, type }] });
      // A multi-line value can hold a line of backticks; a longer fence keeps it inside the code block.
      const fence = codeFence(query);
      let timer = 0;
      const timeout = new Promise<null>((resolve) => {
        timer = window.setTimeout(() => resolve(null), VIEW_TIMEOUT_MS);
      });
      // The time limit also covers rendering, so a render that never finishes cannot block later reads.
      const rendering = MarkdownRenderer.render(this.app, `${fence}base\n${query}\n${fence}`, host, path, rendered);
      const reader = await Promise.race([rendering.then(() => delivered), timeout]).finally(() => window.clearTimeout(timer));
      if (!reader) {
        return { ok: false, reason: 'timeout' };
      }
      return { ok: true, view: snapshot(reader, view) };
    } catch (error) {
      console.warn('[tephra] Base could not be read', error);
      return { ok: false, reason: 'unavailable' };
    } finally {
      rendered.unload();
      registration.unload();
      host.remove();
    }
  }
}

/** Copies what a view shows, before Obsidian replaces its result. */
function snapshot(reader: ReaderView, view: Record<string, unknown>): BaseViewResult {
  const properties: BasesPropertyId[] = reader.data.properties;
  const columns = properties.map((property) => displayName(reader, property));
  const rows = reader.data.data.slice(0, MAX_BASE_ROWS).map((entry) => ({
    path: entry.file.path,
    values: properties.map((property) => {
      const value = entry.getValue(property);
      return value === null ? '' : value.toString();
    }),
  }));
  return {
    name: typeof view.name === 'string' ? view.name : '',
    layout: typeof view.type === 'string' ? view.type : 'table',
    columns,
    rows,
    total: reader.data.data.length,
  };
}

function displayName(reader: ReaderView, property: BasesPropertyId): string {
  try {
    return reader.config.getDisplayName(property);
  } catch {
    return property;
  }
}
