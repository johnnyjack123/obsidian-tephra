/**
 * Integration test harness: the real tool executor, note access, annotation
 * service, session manager and URL registry on an in-memory vault. Only the
 * web and the cursor are stubbed; flashcards are kept in memory.
 */
// The mock itself, so the constructors type-check; at runtime "obsidian" resolves to the same module.
import { TFile, TFolder, type TAbstractFile } from './obsidian-mock';
import { ToolExecutor } from '../../src/agent/tools';
import type { BaseReading } from '../../src/services/BaseReader';
import { grantAccess } from '../../src/core/session';
import { AgentUrlRegistry } from '../../src/services/AgentUrlRegistry';
import { AnnotationService } from '../../src/services/AnnotationService';
import { FlashcardService } from '../../src/services/FlashcardService';
import { NoteAccess } from '../../src/services/NoteAccess';
import { PluginFolder } from '../../src/security/FileGuard';
import { SessionManager } from '../../src/services/SessionManager';
import { DEFAULT_SETTINGS, type TephraSettings } from '../../src/settings';
import { SessionStore } from '../../src/store/SessionStore';
import type { ConsentMessage, ConsentStatus, Session, SessionMode, ToolCall } from '../../src/types';

/** Vault path of the plugin folder in tests. */
export const PLUGIN_DIR = '.obsidian/plugins/tephra';

/** In-memory data adapter (plugin folder files). */
export class MemoryAdapter {
  /** File contents by path. */
  readonly files = new Map<string, string>();
  private readonly folders = new Set<string>();

  /**
   * @param path - Path.
   * @returns Whether a file or folder exists.
   */
  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.folders.has(path);
  }

  /**
   * @param path - Folder path.
   */
  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
  }

  /**
   * @param path - Folder path.
   * @returns Files and folders directly inside.
   */
  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    return { files: [...this.files.keys()].filter((file) => file.startsWith(`${path}/`) && !file.slice(path.length + 1).includes('/')), folders: [] };
  }

  /**
   * @param path - File path.
   * @returns File content.
   */
  async read(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) {
      throw new Error(`missing ${path}`);
    }
    return content;
  }

  /**
   * @param path - File path.
   * @param data - New content.
   */
  async write(path: string, data: string): Promise<void> {
    this.files.set(path, data);
  }

  /**
   * @param path - File path.
   */
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
}

/** In-memory vault with Markdown notes and the folders they imply. */
export class MemoryVault {
  /** Note text by path. */
  readonly docs = new Map<string, string>();
  /** Plugin folder storage. */
  readonly adapter = new MemoryAdapter();
  /** The vault's config folder. */
  readonly configDir = '.obsidian';
  /** Number of completed writes through `process`. */
  writes = 0;

  /**
   * @param path - Vault path.
   * @returns The file or folder, or `null`.
   */
  getAbstractFileByPath(path: string): TAbstractFile | null {
    if (this.docs.has(path)) {
      return new TFile(path);
    }
    const prefix = `${path}/`;
    if ([...this.docs.keys()].some((doc) => doc.startsWith(prefix))) {
      return this.folder(path);
    }
    return null;
  }

  /**
   * Builds a folder object with its current contents.
   *
   * @param path - Folder path ('' or '/' for the root).
   * @returns The folder.
   */
  folder(path: string): TFolder {
    const root = path === '' || path === '/';
    const folder = new TFolder(root ? '/' : path);
    const prefix = root ? '' : `${path}/`;
    const children = new Map<string, TAbstractFile>();
    for (const doc of this.docs.keys()) {
      if (!doc.startsWith(prefix)) {
        continue;
      }
      const rest = doc.slice(prefix.length);
      const slash = rest.indexOf('/');
      if (slash === -1) {
        const file = new TFile(doc);
        file.parent = folder;
        children.set(doc, file);
      } else {
        const sub = prefix + rest.slice(0, slash);
        if (!children.has(sub)) {
          const child = this.folder(sub);
          child.parent = folder;
          children.set(sub, child);
        }
      }
    }
    folder.children = [...children.values()];
    return folder;
  }

  /**
   * @returns All Markdown files.
   */
  getMarkdownFiles(): TFile[] {
    return [...this.docs.keys()].filter((path) => path.endsWith('.md')).map((path) => new TFile(path));
  }

  /**
   * @param file - A file.
   * @returns Its text.
   */
  async read(file: TFile): Promise<string> {
    return this.docs.get(file.path) ?? '';
  }

  /**
   * @param file - A file.
   * @returns Its text.
   */
  async cachedRead(file: TFile): Promise<string> {
    return this.read(file);
  }

  /**
   * Atomically transforms a file's text.
   *
   * @param file - A file.
   * @param fn - Transformation.
   * @returns The new text.
   */
  async process(file: TFile, fn: (data: string) => string): Promise<string> {
    const next = fn(this.docs.get(file.path) ?? '');
    this.docs.set(file.path, next);
    this.writes++;
    return next;
  }
}

/** A consent card as recorded by the harness. */
export type RecordedConsent = Omit<ConsentMessage, 'id' | 'createdAt' | 'role' | 'status'>;

/** Everything a test needs. */
export interface Harness {
  vault: MemoryVault;
  /** The plugin's own folder, confined by the guard. */
  folder: PluginFolder;
  notes: NoteAccess;
  sessions: SessionManager;
  annotations: AnnotationService;
  agentUrls: AgentUrlRegistry;
  flashcards: FlashcardService;
  executor: ToolExecutor;
  session: Session;
  settings: TephraSettings;
  /** Consent cards shown, in order. */
  consents: RecordedConsent[];
  /** URLs passed to the web fetcher. */
  fetched: string[];
  /** Answer to the next consent cards. */
  answer: ConsentStatus;
  /** Runs while a consent card is open, e.g. to change a note as the user might. */
  onConsent: ((card: RecordedConsent) => void) | null;
  /** What every base shows, as the base reader returns it. */
  baseReading: BaseReading;
  /** Calls a tool as the model would. */
  call: (name: string, args: Record<string, unknown>) => ReturnType<ToolExecutor['execute']>;
  /** Text of a note. */
  doc: (path: string) => string;
}

/**
 * Creates a harness with one session whose origin note is the first given note.
 *
 * @param options - Mode, web access and initial notes.
 * @returns The harness.
 */
export async function makeHarness(options: { mode: SessionMode; web?: boolean; notes: Record<string, string>; share?: string[] }): Promise<Harness> {
  const vault = new MemoryVault();
  for (const [path, text] of Object.entries(options.notes)) {
    vault.docs.set(path, text);
  }
  const app = {
    vault,
    workspace: { getLeavesOfType: () => [] },
    metadataCache: {
      getFileCache: () => null,
      // Resolves a link by exact path or by the path without ".md", like Obsidian for unique names.
      getFirstLinkpathDest: (link: string) => {
        const found = [link, `${link}.md`].find((candidate) => vault.docs.has(candidate)) ?? [...vault.docs.keys()].find((doc) => doc.split('/').pop() === `${link}.md`);
        return found ? new TFile(found) : null;
      },
    },
  };
  const settings: TephraSettings = structuredClone(DEFAULT_SETTINGS);
  const notes = new NoteAccess(app as never);
  const folder = PluginFolder.open(vault.adapter as never, PLUGIN_DIR);
  const sessions = new SessionManager(new SessionStore(folder));
  await sessions.load();
  const agentUrls = new AgentUrlRegistry(folder, (link) => app.metadataCache.getFirstLinkpathDest(link)?.path ?? null);
  notes.onWrite((write) => agentUrls.recordWrite(write));
  const annotations = new AnnotationService(sessions, notes, () => settings);
  const flashcards = new FlashcardService(folder, () => ({ ok: false, message: 'none' }) as never);
  const origin = Object.keys(options.notes)[0];
  const session = sessions.create(origin, options.mode, null, options.web ?? false);
  grantAccess(session, origin, 'origin');
  for (const path of options.share ?? []) {
    grantAccess(session, path, 'user');
  }
  const consents: RecordedConsent[] = [];
  const fetched: string[] = [];
  const harness: Harness = {
    vault,
    folder,
    notes,
    sessions,
    annotations,
    agentUrls,
    flashcards,
    session,
    settings,
    consents,
    fetched,
    answer: 'denied',
    onConsent: null,
    baseReading: { ok: true, views: [] },
    executor: null as never,
    call: null as never,
    doc: (path) => vault.docs.get(path) ?? '',
  };
  harness.executor = new ToolExecutor({
    app: app as never,
    notes,
    annotations,
    cursor: { moveTo() {}, setRunning() {} } as never,
    sessions,
    web: {
      problem: () => null,
      search: async () => [],
      fetchPage: async (url: string) => {
        fetched.push(url);
        return { url, title: 'page', text: 'ok', totalChars: 2 };
      },
    } as never,
    flashcards,
    bases: { read: async () => harness.baseReading },
    settings: () => settings,
    agentUrls,
    askConsent: async (_session, card) => {
      consents.push(card);
      harness.onConsent?.(card);
      return harness.answer;
    },
  });
  let n = 0;
  harness.call = (name, args) => harness.executor.execute(session, { id: `call-${++n}`, name, arguments: args } as ToolCall);
  return harness;
}
