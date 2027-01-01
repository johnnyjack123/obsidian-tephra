/**
 * Minimal stand-in for the "obsidian" module, so services that import it can
 * run under Node in integration tests. The test runner aliases "obsidian" to
 * this file. Only what the tested services use is implemented.
 */

import { StateField } from '@codemirror/state';

// Services schedule saves with window.setTimeout.
(globalThis as { window?: unknown }).window ??= globalThis;

type Handler = (...data: unknown[]) => unknown;

/** Event emitter with Obsidian's `on`/`trigger` API. */
export class Events {
  private readonly handlers = new Map<string, Handler[]>();

  /**
   * Subscribes to an event.
   *
   * @param name - Event name.
   * @param callback - Handler.
   * @returns A reference for `offref`.
   */
  on(name: string, callback: Handler): { name: string; callback: Handler } {
    const list = this.handlers.get(name) ?? [];
    list.push(callback);
    this.handlers.set(name, list);
    return { name, callback };
  }

  /**
   * Removes a handler.
   *
   * @param ref - Reference returned by `on`.
   */
  offref(ref: { name: string; callback: Handler }): void {
    const list = this.handlers.get(ref.name) ?? [];
    this.handlers.set(
      ref.name,
      list.filter((handler) => handler !== ref.callback),
    );
  }

  /**
   * Calls all handlers of an event.
   *
   * @param name - Event name.
   * @param data - Arguments for the handlers.
   */
  trigger(name: string, ...data: unknown[]): void {
    for (const handler of this.handlers.get(name) ?? []) {
      handler(...data);
    }
  }
}

/** Records notices instead of showing them. */
export class Notice {
  /** Every notice shown since the last reset. */
  static log: string[] = [];

  /**
   * @param message - Notice text.
   */
  constructor(message: string) {
    Notice.log.push(String(message));
  }
}

/** Platform flags. */
export const Platform = { isDesktop: true, isDesktopApp: true, isMobile: false };

/** Base class of files and folders. */
export class TAbstractFile {
  /** Name including extension. */
  name: string;
  /** Parent folder. */
  parent: TFolder | null = null;

  /**
   * @param path - Vault path.
   */
  constructor(public path: string) {
    this.name = path.split('/').pop() ?? path;
  }
}

/** A file. */
export class TFile extends TAbstractFile {
  /** Extension without dot. */
  extension: string;
  /** Name without extension. */
  basename: string;
  /** File statistics. */
  stat = { ctime: 0, mtime: 0, size: 0 };

  /**
   * @param path - Vault path.
   */
  constructor(path: string) {
    super(path);
    const dot = this.name.lastIndexOf('.');
    this.extension = dot >= 0 ? this.name.slice(dot + 1) : '';
    this.basename = dot >= 0 ? this.name.slice(0, dot) : this.name;
  }
}

/** A folder. */
export class TFolder extends TAbstractFile {
  /** Files and folders directly inside. */
  children: TAbstractFile[] = [];

  /** Whether this is the vault root. */
  isRoot(): boolean {
    return this.path === '/' || this.path === '';
  }
}

/** Placeholder; tests never have open Markdown views. */
export class MarkdownView {}

/** Placeholder; tests never have open file views. */
export class FileView {}

/** Placeholder; tests never have open canvas or base views. */
export class TextFileView {}

/** Placeholder for the Bases view class the base reader extends. */
export class BasesView {
  /**
   * @param _controller - Ignored.
   */
  constructor(_controller?: unknown) {}
}

/** Placeholder for Obsidian's component lifecycle. */
export class Component {
  /** No-op. */
  load(): void {}
  /** No-op. */
  unload(): void {}
}

/** Placeholder; the plugin class is never instantiated in tests. */
export class Plugin extends Component {}

/**
 * A small YAML stand-in for the checks Tephra runs on bases: it refuses tab
 * indentation and lines that are neither keys, list items nor comments, and
 * returns a list for a top-level sequence, otherwise an object.
 *
 * @param text - YAML text.
 * @returns A rough parse result.
 * @throws {Error} For text the stand-in considers invalid.
 */
export function parseYaml(text: string): unknown {
  const lines = text.split('\n').filter((line) => line.trim() && !line.trim().startsWith('#'));
  for (const line of lines) {
    if (/^\t/.test(line) || !/^\s*(-\s|-$|[^\s:][^:]*:(\s|$))/.test(line)) {
      throw new Error(`cannot parse: ${line}`);
    }
  }
  if (lines.length > 0 && lines[0].startsWith('-')) {
    return [];
  }
  return lines.some((line) => /^views:\s*\S/.test(line)) ? { views: 'scalar' } : {};
}

/**
 * Not used in tests.
 *
 * @returns An empty string.
 */
export function stringifyYaml(): string {
  return '';
}

/** Placeholder for UI classes some modules extend. */
export class Modal {}

/** Placeholder for UI classes some modules extend. */
export class ItemView {}

/** An element stand-in that records the classes added to it. */
class StubElement {
  /** Classes added so far. */
  readonly classes = new Set<string>();

  /**
   * Adds classes.
   *
   * @param names - Class names.
   */
  addClass(...names: string[]): void {
    for (const name of names) {
      this.classes.add(name);
    }
  }
}

/** Settings tab base: counts `update()` calls; Obsidian's rendering is not run in tests. */
export class PluginSettingTab {
  /** The tab's element. */
  readonly containerEl = new StubElement();
  /** How often `update()` was called. */
  updates = 0;

  /**
   * @param app - The app.
   * @param plugin - The plugin.
   */
  constructor(
    readonly app: unknown,
    readonly plugin: unknown,
  ) {}

  /** Counts the call. */
  update(): void {
    this.updates++;
  }
}

/** Settings sub-page base. */
export class SettingPage {
  /** The page's content element. */
  readonly containerEl = new StubElement();
}

/** Placeholder for UI classes some modules use. */
export class SettingGroup {}

/** Placeholder for UI classes some modules extend. */
export class FuzzySuggestModal {}

/** Placeholder for UI classes some modules use. */
export class Menu {}

/** Placeholder for UI classes some modules use. */
export class SecretComponent {}

/**
 * Calls through at once instead of waiting.
 *
 * @param callback - The function to debounce.
 * @returns A function that calls `callback` immediately.
 */
export function debounce<T extends unknown[]>(callback: (...args: T) => unknown): (...args: T) => void {
  return (...args) => {
    callback(...args);
  };
}

/**
 * Strips heading and block parts from a link.
 *
 * @param link - Link text.
 * @returns The path part.
 */
export function getLinkpath(link: string): string {
  const cut = link.search(/[#^]/);
  return cut >= 0 ? link.slice(0, cut) : link;
}

/**
 * Normalizes slashes like Obsidian.
 *
 * @param path - Any path.
 * @returns The normalized path.
 */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
}

/**
 * Delegates to `globalThis.__requestUrl`, which a test may set.
 *
 * @param params - Request parameters.
 * @returns What the test's implementation returns.
 */
export async function requestUrl(params: unknown): Promise<unknown> {
  const impl = (globalThis as { __requestUrl?: (p: unknown) => Promise<unknown> }).__requestUrl;
  if (!impl) {
    throw new Error('requestUrl is not mocked in this test');
  }
  return impl(params);
}

/** No-op. */
export function setIcon(): void {}

/**
 * Fixed UI language for tests.
 *
 * @returns `en`.
 */
export function getLanguage(): string {
  return 'en';
}

/** Renderer stub. */
export const MarkdownRenderer = { render: async (): Promise<void> => undefined };

/** Whether the editor is in live preview; off unless a test turns it on with `editorLivePreviewField.init(() => true)`. */
export const editorLivePreviewField = StateField.define<boolean>({ create: () => false, update: (value) => value });

/**
 * MathJax loader stub: there is nothing to load in tests.
 *
 * @returns A promise that resolves at once.
 */
export function loadMathJax(): Promise<void> {
  return Promise.resolve();
}

/**
 * MathJax stub: tests have no DOM to render into.
 *
 * @returns Never.
 */
export function renderMath(): HTMLElement {
  throw new Error('MathJax is not available in tests');
}

/** MathJax style stub. */
export async function finishRenderMath(): Promise<void> {}
