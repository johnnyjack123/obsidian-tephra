import { TFile, type App, type DataAdapter, type PluginManifest } from 'obsidian';
import { noteKindOf } from '../core/noteFiles';
import type { Session } from '../types';

/*
 * The only module that reads or writes files.
 *
 * - The plugin's own folder (`<config folder>/plugins/<id>`) is reachable
 *   through a {@link PluginFolder} only, which refuses every path that could
 *   leave it.
 * - Note content is reachable through a {@link NoteGate} only, and only for
 *   notes the user shared with the chat that asks. Notes are Markdown files,
 *   canvases and bases; no other file type can be shared.
 *
 * Nothing here takes a path from outside the vault, and no module of the
 * plugin may use Node's file system, the vault adapter or the vault's file
 * methods directly: tests/fileGuard.test.ts fails the build if one does.
 * Every other check in the plugin (handles, scope lookups in the tools) stays
 * in place; the guard is the last line behind them.
 */

/**
 * Thrown when code asks for a file the guard does not allow. In normal use it
 * never happens: it means a bug or an attempt to reach files that were not
 * shared.
 */
export class GuardError extends Error {
  /**
   * @param message - What was refused.
   */
  constructor(message: string) {
    super(message);
    this.name = 'GuardError';
  }
}

/**
 * Tells whether a relative path could step outside the folder it is meant
 * for, or is written in a way that hides where it goes: `..`, `.`, empty
 * segments, absolute paths, drive letters, backslashes or NUL characters.
 *
 * @param path - A vault-relative or folder-relative path.
 * @returns `true` if the path must be refused.
 */
export function isUnsafePath(path: string): boolean {
  return (
    path.length === 0 ||
    path.includes('\0') ||
    path.includes('\\') ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path) ||
    path.split('/').some((segment) => segment === '' || segment === '.' || segment === '..')
  );
}

/**
 * Tells whether a path names an ordinary note: a clean vault path of a
 * Markdown note (`.md`), a canvas (`.canvas`) or a base (`.base`), outside
 * the config folder and outside any hidden folder (`.obsidian`, `.trash`,
 * `.git`, ...).
 *
 * @param path - Vault path.
 * @param configDir - The vault's config folder, usually `.obsidian`.
 * @returns `true` if the path may name a shareable note.
 */
export function isPlainNotePath(path: unknown, configDir: string): path is string {
  if (typeof path !== 'string' || isUnsafePath(path) || noteKindOf(path) === null) {
    return false;
  }
  if (path === configDir || path.startsWith(`${configDir}/`)) {
    return false;
  }
  return !path.split('/').some((segment) => segment.startsWith('.'));
}

/** Who asks for a note, on behalf of which chat. */
export interface NoteRequester {
  /**
   * `agent`: content for the model, or a change the agent makes.
   * `user`: the user accepts or undoes something the agent left in a note.
   */
  by: 'agent' | 'user';
  /** The chat whose shares decide. */
  session: Session;
}

/**
 * Builds the requester for anything the agent reads or writes.
 *
 * @param session - The agent's chat.
 * @returns The requester.
 */
export function asAgent(session: Session): NoteRequester {
  return { by: 'agent', session };
}

/**
 * Builds the requester for the user accepting or undoing the agent's work.
 *
 * @param session - The chat the suggestion or change belongs to.
 * @returns The requester.
 */
export function asUser(session: Session): NoteRequester {
  return { by: 'user', session };
}

/**
 * Opt-in access to note content. A note is readable and writable only while
 * it is shared with the asking chat. The user may additionally accept or undo
 * what the agent left in a note after unsharing it, because those marks were
 * made while the note was shared; the agent itself never may.
 */
export class NoteGate {
  /**
   * @param app - The Obsidian app.
   */
  constructor(private readonly app: App) {}

  /**
   * Tells whether a chat may access a note.
   *
   * @param path - Vault path of the note.
   * @param requester - Who asks, for which chat.
   * @returns `true` if access is allowed.
   */
  allows(path: string, requester: NoteRequester): boolean {
    if (!isPlainNotePath(path, this.app.vault.configDir)) {
      return false;
    }
    const { session } = requester;
    if (session.scope.some((entry) => entry.path === path)) {
      return true;
    }
    return requester.by === 'user' && session.annotations.some((annotation) => annotation.path === path);
  }

  /**
   * Refuses access to a note the chat may not see.
   *
   * @param path - Vault path of the note.
   * @param requester - Who asks, for which chat.
   * @throws {GuardError} If the note is not shared with the chat.
   */
  check(path: string, requester: NoteRequester): void {
    if (!this.allows(path, requester)) {
      throw new GuardError(`The note "${path}" is not shared with this chat.`);
    }
  }

  /**
   * Returns a shared note's file.
   *
   * @param path - Vault path of the note.
   * @param requester - Who asks, for which chat.
   * @returns The file, or `null` if the note does not exist.
   * @throws {GuardError} If the note is not shared with the chat.
   */
  file(path: string, requester: NoteRequester): TFile | null {
    this.check(path, requester);
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile && noteKindOf(file.path) !== null ? file : null;
  }

  /**
   * Reads a shared note from disk.
   *
   * @param path - Vault path of the note.
   * @param requester - Who asks, for which chat.
   * @returns The text, or `null` if the note does not exist.
   * @throws {GuardError} If the note is not shared with the chat.
   */
  async read(path: string, requester: NoteRequester): Promise<string | null> {
    const file = this.file(path, requester);
    return file ? this.app.vault.read(file) : null;
  }

  /**
   * Changes a shared note on disk atomically.
   *
   * @param path - Vault path of the note.
   * @param requester - Who asks, for which chat.
   * @param change - Receives the current text and returns the new text.
   * @returns `false` if the note does not exist.
   * @throws {GuardError} If the note is not shared with the chat.
   */
  async process(path: string, requester: NoteRequester, change: (data: string) => string): Promise<boolean> {
    const file = this.file(path, requester);
    if (!file) {
      return false;
    }
    await this.app.vault.process(file, change);
    return true;
  }
}

/** Matches `<config folder>/plugins/<folder>`, one segment each. */
const PLUGIN_ROOT = /^[^/]+\/plugins\/[^/]+$/;

/**
 * The plugin's own folder and nothing else. Paths are relative to it; any
 * path that could leave it is refused before the adapter sees it.
 */
export class PluginFolder {
  private constructor(
    private readonly adapter: DataAdapter,
    /** Vault path of the folder, e.g. `.obsidian/plugins/tephra`. */
    readonly root: string,
  ) {}

  /**
   * Opens a plugin folder.
   *
   * @param adapter - The vault's data adapter.
   * @param root - Vault path of the folder, `<config folder>/plugins/<folder>`.
   * @returns The confined folder.
   * @throws {GuardError} If `root` is not a plugin folder.
   */
  static open(adapter: DataAdapter, root: string): PluginFolder {
    if (isUnsafePath(root) || !PLUGIN_ROOT.test(root)) {
      throw new GuardError(`"${root}" is not a plugin folder.`);
    }
    return new PluginFolder(adapter, root);
  }

  private resolve(relative: string): string {
    if (typeof relative !== 'string' || isUnsafePath(relative)) {
      throw new GuardError(`"${String(relative)}" is not a path inside the plugin folder.`);
    }
    return `${this.root}/${relative}`;
  }

  private relativeOf(path: string): string[] {
    const prefix = `${this.root}/`;
    if (!path.startsWith(prefix)) {
      return [];
    }
    const relative = path.slice(prefix.length);
    return isUnsafePath(relative) ? [] : [relative];
  }

  /**
   * @param relative - Path inside the plugin folder.
   * @returns Whether a file or folder exists there.
   * @throws {GuardError} If the path could leave the folder.
   */
  exists(relative: string): Promise<boolean> {
    return this.adapter.exists(this.resolve(relative));
  }

  /**
   * @param relative - Path of a file inside the plugin folder.
   * @returns Its text.
   * @throws {GuardError} If the path could leave the folder.
   */
  read(relative: string): Promise<string> {
    return this.adapter.read(this.resolve(relative));
  }

  /**
   * @param relative - Path of a file inside the plugin folder.
   * @param data - New text.
   * @throws {GuardError} If the path could leave the folder.
   */
  write(relative: string, data: string): Promise<void> {
    return this.adapter.write(this.resolve(relative), data);
  }

  /**
   * @param relative - Path of a folder inside the plugin folder.
   * @throws {GuardError} If the path could leave the folder.
   */
  mkdir(relative: string): Promise<void> {
    return this.adapter.mkdir(this.resolve(relative));
  }

  /**
   * @param relative - Path of a file inside the plugin folder.
   * @throws {GuardError} If the path could leave the folder.
   */
  remove(relative: string): Promise<void> {
    return this.adapter.remove(this.resolve(relative));
  }

  /**
   * Lists a folder inside the plugin folder.
   *
   * @param relative - Path of the folder.
   * @returns Files and folders directly inside, as paths relative to the plugin folder.
   * @throws {GuardError} If the path could leave the folder.
   */
  async list(relative: string): Promise<{ files: string[]; folders: string[] }> {
    const listing = await this.adapter.list(this.resolve(relative));
    return {
      files: listing.files.flatMap((path) => this.relativeOf(path)),
      folders: listing.folders.flatMap((path) => this.relativeOf(path)),
    };
  }
}

/**
 * Opens the plugin's own folder as Obsidian reports it, which must lie inside
 * the vault's config folder.
 *
 * @param app - The Obsidian app.
 * @param manifest - The plugin's manifest.
 * @returns The confined folder.
 * @throws {GuardError} If the folder is not in `<config folder>/plugins/`.
 */
export function openPluginFolder(app: App, manifest: PluginManifest): PluginFolder {
  const configDir = app.vault.configDir;
  const root = manifest.dir ?? `${configDir}/plugins/${manifest.id}`;
  if (!root.startsWith(`${configDir}/plugins/`)) {
    throw new GuardError(`"${root}" is not inside ${configDir}/plugins.`);
  }
  return PluginFolder.open(app.vault.adapter, root);
}
