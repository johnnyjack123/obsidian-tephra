import { Component, getLanguage, loadMathJax, MarkdownView, Notice, Plugin, TFile, TFolder, Vault, type Editor } from 'obsidian';
import { AgentRunner, type ProviderResolution } from './agent/AgentRunner';
import { createAnchor } from './core/anchor';
import { changesRecents, rememberModel, splitModelName } from './core/models';
import { noteKindOf } from './core/noteFiles';
import { grantAccess, newId } from './core/session';
import { shorten } from './core/text';
import { EditorBridge } from './editor/EditorBridge';
import { buildEditorExtension, pathOf } from './editor/extension';
import type { EditorActions } from './editor/widgets';
import { setLanguage, t } from './i18n';
import { createProvider, readApiKey } from './llm/factory';
import { AgentUrlRegistry } from './services/AgentUrlRegistry';
import { EndpointApprovals } from './services/EndpointApprovals';
import { AnnotationService } from './services/AnnotationService';
import { BaseReader } from './services/BaseReader';
import { CursorService } from './services/CursorService';
import { DraftStore } from './services/DraftStore';
import { FlashcardService } from './services/FlashcardService';
import { ModelCatalog } from './services/ModelCatalog';
import { ModelLists } from './services/ModelLists';
import { NoteAccess } from './services/NoteAccess';
import { openPluginFolder } from './security/FileGuard';
import type { PluginServices } from './services/PluginServices';
import { ReferenceStore } from './services/ReferenceStore';
import { SessionManager } from './services/SessionManager';
import { WebResearch } from './services/WebResearch';
import { mergeSettings, type ProviderProfile, type TephraSettings } from './settings';
import { SessionStore } from './store/SessionStore';
import type { Session } from './types';
import { ChatView, VIEW_TYPE_CHAT } from './ui/ChatView';
import { TephraSettingTab } from './ui/SettingsTab';
import { noticeAccepted } from './ui/dom';
import { renderSafeMarkdown, renderSafeMath } from './ui/messageViews';

/** Local storage key (per vault and device, not synced): the chat tab was added to the right sidebar. */
const SIDEBAR_PLACED_KEY = 'tephra-chat-in-sidebar';
/** How long a chat may be missing at startup before its draft is forgotten: its file may still be syncing. */
const MISSING_CHAT_DRAFT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Tephra: a sidebar AI agent that only sees the notes the user
 * explicitly shares, proposes or applies tracked edits, comments inline and
 * points with its own cursor. Nothing the agent produces is written into notes
 * except edits the user allowed.
 */
export default class TephraPlugin extends Plugin {
  private config!: TephraSettings;
  private sessions!: SessionManager;
  private notes!: NoteAccess;
  private annotations!: AnnotationService;
  private cursor!: CursorService;
  private bridge!: EditorBridge;
  private references!: ReferenceStore;
  private drafts!: DraftStore;
  private web!: WebResearch;
  private catalog!: ModelCatalog;
  private modelLists!: ModelLists;
  private flashcards!: FlashcardService;
  private agentUrls!: AgentUrlRegistry;
  private endpoints!: EndpointApprovals;
  private folderSyncTimer: number | null = null;
  private runner!: AgentRunner;

  /** Wires up services, views, editor extensions and commands. */
  async onload(): Promise<void> {
    setLanguage(getLanguage());
    this.config = mergeSettings(await this.loadData());
    this.endpoints = new EndpointApprovals(this.app);
    this.endpoints.load(this.config.profiles);
    const folder = openPluginFolder(this.app, this.manifest);
    this.sessions = new SessionManager(new SessionStore(folder));
    await this.sessions.load();
    this.notes = new NoteAccess(this.app);
    this.sessions.useAlwaysShared(() => ({ paths: this.config.alwaysShared, exists: (path) => this.notes.getFile(path) !== null }));
    this.agentUrls = new AgentUrlRegistry(folder, (linkpath, source) => this.app.metadataCache.getFirstLinkpathDest(linkpath, source)?.path ?? null);
    await this.agentUrls.load();
    this.register(this.notes.onWrite((write) => this.agentUrls.recordWrite(write)));
    this.annotations = new AnnotationService(this.sessions, this.notes, () => this.config);
    this.cursor = new CursorService();
    this.references = new ReferenceStore();
    this.drafts = new DraftStore(this.app, () => new Notice(t('notice.draftsNotSaved')));
    this.drafts.load();
    this.drafts.retainChats((id) => this.sessions.get(id) !== undefined, MISSING_CHAT_DRAFT_MS);
    const chatIds = (): string[] => this.sessions.all().map((session) => session.id);
    this.drafts.trackChats(chatIds());
    // A deleted chat takes its draft along; a chat that was only never loaded keeps it.
    this.registerEvent(this.sessions.onSessionsChanged(() => this.drafts.trackChats(chatIds())));
    // A phone may end Obsidian in the background without unloading the plugin.
    // Listens on the main window's document, which stays the same when a popout has the focus.
    const appDocument = this.app.workspace.containerEl.doc;
    this.registerDomEvent(appDocument, 'visibilitychange', () => {
      if (appDocument.visibilityState === 'hidden') {
        this.drafts.close();
      }
    });
    this.registerEvent(this.app.workspace.on('quit', () => this.drafts.close()));
    this.web = new WebResearch(this.app, () => this.config);
    this.catalog = new ModelCatalog(folder, 'models-dev.json', () => this.config.modelsDev);
    this.modelLists = new ModelLists((profile) => {
      if (!this.endpoints.isApproved(profile)) {
        throw new Error(t('provider.unapproved', { name: profile.name, url: profile.baseUrl }));
      }
      return createProvider(this.app, profile, false);
    });
    this.flashcards = new FlashcardService(folder, (session) => this.resolveProvider(session));
    await this.flashcards.load();
    this.bridge = new EditorBridge(this.app, this.annotations, this.cursor, this.notes, () => this.config, this.references);
    this.runner = new AgentRunner({
      app: this.app,
      notes: this.notes,
      annotations: this.annotations,
      cursor: this.cursor,
      sessions: this.sessions,
      web: this.web,
      flashcards: this.flashcards,
      bases: new BaseReader(this.app),
      settings: () => this.config,
      agentUrls: this.agentUrls,
      providerFor: (session) => this.resolveProvider(session),
      catalog: this.catalog,
      models: this.modelLists,
    });

    const services: PluginServices = {
      app: this.app,
      settings: () => this.config,
      saveSettings: () => this.saveSettings(),
      sessions: this.sessions,
      runner: this.runner,
      annotations: this.annotations,
      cursor: this.cursor,
      notes: this.notes,
      bridge: this.bridge,
      references: this.references,
      drafts: this.drafts,
      catalog: this.catalog,
      models: this.modelLists,
      flashcards: this.flashcards,
      endpoints: this.endpoints,
      rememberModel: (profileId, model) => this.rememberModel(profileId, model),
      openSettings: () => this.openSettings(),
      webStatus: (session) => this.webStatus(session),
    };

    // MathJax is loaded lazily by Obsidian; the chat renders formulas, so make sure it is there.
    void loadMathJax().catch((error: unknown) => console.warn('[tephra] MathJax could not be loaded', error));

    this.registerView(VIEW_TYPE_CHAT, (leaf) => new ChatView(leaf, services));
    this.registerEditorExtension(
      buildEditorExtension(
        this.bridge,
        this.editorActions(),
        {
          // Only in notes that belong to a chat: their own session or shared with one.
          enabled: (view) => {
            const path = pathOf(view);
            return this.config.selectionButton && !!path && this.sessions.isLinked(path);
          },
          onAsk: (view, from, to) => {
            const path = pathOf(view);
            if (path) {
              void this.attachPassage(path, view.state.doc.toString(), from, to);
            }
          },
        },
      ),
    );
    this.bridge.start();
    this.register(() => this.bridge.stop());

    this.registerEvent(this.annotations.onChanged((path) => this.bridge.refreshPath(path)));
    this.registerEvent(this.cursor.onChanged((path) => this.bridge.refreshPath(path)));
    this.registerEvent(this.runner.onRunningChanged(() => this.bridge.refreshAll()));
    this.registerEvent(
      this.references.onChanged((paths) => {
        for (const path of paths) {
          this.bridge.refreshPath(path);
        }
      }),
    );
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, editor, info) => {
        const file = info.file;
        if (!file || file.extension !== 'md' || !editor.somethingSelected()) {
          return;
        }
        menu.addItem((item) =>
          item
            .setTitle(t('command.askSelection'))
            .setIcon('bot')
            .setSection('selection')
            .onClick(() => {
              void this.attachEditorSelection(editor, file.path);
            }),
        );
      }),
    );
    this.registerEvent(this.sessions.onSessionsChanged(() => this.bridge.refreshAll()));
    // Redraw editors only when a session's scope changed ("Ask" button), not on every message.
    const scopes = new Map<string, string>();
    this.registerEvent(
      this.sessions.onSessionChanged((session) => {
        const signature = session.scope.map((entry) => entry.path).join('\n');
        if (scopes.get(session.id) !== signature) {
          scopes.set(session.id, signature);
          this.bridge.refreshAll();
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFile) {
          if (this.config.alwaysShared.includes(oldPath)) {
            this.config.alwaysShared = this.config.alwaysShared.map((path) => (path === oldPath ? file.path : path));
            void this.saveData(this.config);
          }
          this.sessions.handleRename(oldPath, file.path);
          this.cursor.rename(oldPath, file.path);
          this.references.rename(oldPath, file.path);
          this.drafts.rename(oldPath, file.path);
          this.flashcards.rename(oldPath, file.path);
          this.bridge.refreshAll();
        } else if (file instanceof TFolder) {
          this.sessions.handleFolderRename(oldPath, file.path);
        }
        this.agentUrls.rename(oldPath, file.path);
        // A note may have entered or left a shared folder.
        this.scheduleFolderSync();
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (file instanceof TFile) {
          this.sessions.handleDelete(file.path);
          this.drafts.forgetNote(file.path);
          // Cards are set aside, not deleted: restoring the note (trash, sync) brings them back.
          this.flashcards.orphanDeck(file.path);
        } else if (file instanceof TFolder) {
          this.sessions.handleFolderDelete(file.path);
          this.drafts.retainNotes((path) => !path.startsWith(`${file.path}/`));
        }
      }),
    );
    // Only at startup is an open chat already back in its tab when the layout is ready. Reloaded later
    // (an update), that tab is still empty here and would get a second chat; enabling is handled by onUserEnable.
    const starting = !this.app.workspace.layoutReady;
    this.app.workspace.onLayoutReady(() => {
      // Registered only now: while the vault loads, Obsidian reports every existing file as created.
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          if (file instanceof TFile && noteKindOf(file.path) !== null) {
            this.flashcards.adoptDeck(file.path);
          }
          this.scheduleFolderSync();
        }),
      );
      this.reconcileWithVault();
      if (starting) {
        void this.placeChatInSidebar();
      }
    });

    this.addRibbonIcon('bot', t('command.openChat'), () => {
      void this.activateView();
    });
    this.registerCommands();
    this.addSettingTab(new TephraSettingTab(this.app, this, services));
  }

  /**
   * Matches stored state with the vault once it is loaded (it may have
   * changed while the plugin was off): notes that no longer exist leave every
   * scope, shared folders pick up new notes and drop notes that left them,
   * and flashcard decks follow their notes.
   */
  private reconcileWithVault(): void {
    const exists = (path: string): boolean => this.app.vault.getAbstractFileByPath(path) instanceof TFile;
    for (const session of this.sessions.all()) {
      for (const entry of [...session.scope]) {
        if (!exists(entry.path)) {
          this.sessions.handleDelete(entry.path);
        }
      }
    }
    this.sessions.reconcileFolders((folder) => this.notesInFolder(folder));
    this.sessions.applyAlwaysShared();
    this.drafts.retainNotes(exists);
    void this.flashcards.reconcile(exists);
  }

  private scheduleFolderSync(): void {
    if (this.folderSyncTimer !== null) {
      window.clearTimeout(this.folderSyncTimer);
    }
    // Debounced: a renamed folder reports itself and every note in it; check membership once all are through.
    this.folderSyncTimer = window.setTimeout(() => {
      this.folderSyncTimer = null;
      // A note shared with every chat may have come back (restored, synced).
      if (this.sessions.reconcileFolders((folder) => this.notesInFolder(folder)) + this.sessions.applyAlwaysShared() > 0) {
        this.bridge.refreshAll();
      }
    }, 300);
  }

  private notesInFolder(folder: string): string[] {
    const root = folder === '' ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(folder);
    if (!(root instanceof TFolder)) {
      return [];
    }
    const notes: string[] = [];
    Vault.recurseChildren(root, (child) => {
      if (child instanceof TFile && child.extension === 'md') {
        notes.push(child.path);
      }
    });
    return notes;
  }

  /** Adds the chat to the right sidebar when the user turns the plugin on, on a device where it was never added. */
  onUserEnable(): void {
    void this.placeChatInSidebar();
  }

  /** Stops running agents and writes pending session changes. */
  onunload(): void {
    if (this.folderSyncTimer !== null) {
      window.clearTimeout(this.folderSyncTimer);
    }
    for (const session of this.sessions.all()) {
      this.runner.stop(session.id);
    }
    void this.sessions.flush();
    void this.flashcards.flush();
    void this.agentUrls.flush();
    this.drafts.close();
  }

  private async saveSettings(): Promise<void> {
    await this.saveData(this.config);
    this.sessions.applyAlwaysShared();
    this.bridge.refreshAll();
  }

  private openSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  /** The session's profile, with the model chosen in the chat instead of the profile's own. */
  private profileFor(session: Session | null): ProviderProfile | undefined {
    const config = this.config;
    const profile = config.profiles.find((p) => p.id === session?.profileId) ?? config.profiles.find((p) => p.id === config.defaultProfileId) ?? config.profiles[0];
    const model = session?.model?.trim();
    return profile && model ? { ...profile, model } : profile;
  }

  /** Puts a model at the top of the recently used list, saving only when the list changes visibly. */
  private rememberModel(profileId: string, model: string): void {
    const profile = this.config.profiles.find((p) => p.id === profileId);
    if (!profile) {
      return;
    }
    const id = model.trim();
    const listed = this.modelLists.find(profile, id);
    const name = listed?.name ?? (id ? splitModelName(id).name : profile.name);
    const entry = { profileId, model: id, name, usedAt: Date.now() };
    const changed = changesRecents(this.config.recentModels, entry);
    this.config.recentModels = rememberModel(this.config.recentModels, entry);
    if (changed) {
      void this.saveData(this.config);
    }
  }

  /** Whether a profile uses Anthropic's server-side web tools instead of the plugin's own. */
  private usesNativeWeb(profile: ProviderProfile): boolean {
    return profile.kind === 'anthropic' && profile.nativeWebSearch && /^https:\/\/api\.anthropic\.com(\/v1)?\/?$/i.test(profile.baseUrl.trim());
  }

  private webStatus(session: Session | null): string | null {
    const profile = this.profileFor(session);
    if (profile && this.usesNativeWeb(profile)) {
      return null;
    }
    return this.web.problem();
  }

  private resolveProvider(session: Session | null): ProviderResolution {
    const profile = this.profileFor(session);
    if (!profile) {
      return { ok: false, message: t('provider.noProfile') };
    }
    if (!this.endpoints.isApproved(profile)) {
      // Changed outside this device's settings (sync, another program): nothing is sent until the user confirms it.
      return { ok: false, message: t('provider.unapproved', { name: profile.name, url: profile.baseUrl }) };
    }
    const key = readApiKey(this.app, profile);
    if (profile.kind === 'anthropic' && !key) {
      return { ok: false, message: t('provider.noKey', { name: profile.name }) };
    }
    if (/openrouter\.ai/i.test(profile.baseUrl)) {
      if (!key) {
        return { ok: false, message: t('provider.noKey', { name: profile.name }) };
      }
      if (!profile.model) {
        return { ok: false, message: t('provider.noModel', { name: profile.name }) };
      }
    }
    return { ok: true, provider: createProvider(this.app, profile, this.config.streaming), profile, nativeWeb: this.usesNativeWeb(profile) };
  }

  private editorActions(): EditorActions {
    return {
      acceptSuggestion: (id, range) => {
        this.bridge.flushPositionReports();
        void this.annotations.acceptSuggestion(id, range ?? undefined);
      },
      rejectSuggestion: (id) => this.annotations.rejectSuggestion(id),
      revertChange: (id, range) => {
        this.bridge.flushPositionReports();
        void this.annotations.revertChange(id, range ?? undefined);
      },
      keepChange: (id) => this.annotations.keepChange(id),
      resolveComment: (id) => this.annotations.resolveComment(id),
      deleteComment: (id) => this.annotations.deleteAnnotation(id),
      replyTo: (id) => {
        void this.replyTo(id);
      },
      dismissPing: (id) => this.annotations.dismissPing(id),
      renderMarkdown: (markdown, el, sourcePath, onRendered) => {
        const component = new Component();
        component.load();
        renderSafeMarkdown(this.app, markdown, el, sourcePath, component)
          .catch((error: unknown) => {
            // Shown as plain text instead, so the preview or card never stays empty.
            console.error('[tephra] Markdown could not be rendered', error);
            el.empty();
            el.createDiv({ cls: 'tephra-preview-block__raw', text: markdown });
          })
          .finally(() => onRendered?.());
        return component;
      },
      renderMath: (tex, display) => renderSafeMath(tex, display),
    };
  }

  private async replyTo(id: string): Promise<void> {
    const owned = this.annotations.find(id);
    if (!owned) {
      return;
    }
    const view = await this.activateView();
    if (!view) {
      return;
    }
    view.showSession(owned.session.id);
    const { label, anchor } = owned.annotation;
    const prefix = anchor.exact.length > 0 ? t('reply.prefix', { label, quote: shorten(anchor.exact, 60) }) : t('reply.prefixPoint', { label });
    // Added below what the user was already typing instead of replacing it.
    view.setDraft(prefix, true);
  }

  private async attachEditorSelection(editor: Editor, path: string): Promise<void> {
    const from = editor.posToOffset(editor.getCursor('from'));
    const to = editor.posToOffset(editor.getCursor('to'));
    await this.attachPassage(path, editor.getValue(), from, to);
  }

  /**
   * Attaches a selected passage to the chat's next message and focuses the
   * message box, so the user can ask about it right away.
   */
  private async attachPassage(path: string, doc: string, from: number, to: number): Promise<void> {
    if (to <= from || doc.slice(from, to).trim().length === 0) {
      return;
    }
    const view = await this.activateView();
    view?.attachPassage({ id: newId('r'), path, anchor: createAnchor(doc, from, to) });
  }

  /**
   * Adds the chat as a tab to the right sidebar, once per device, without
   * opening the sidebar. Phones have no ribbon, so without the tab the chat
   * could only be opened from the command palette. A chat the user closes
   * later stays closed: the device remembers that the tab was added.
   */
  private async placeChatInSidebar(): Promise<void> {
    if (this.app.loadLocalStorage(SIDEBAR_PLACED_KEY) === true) {
      return;
    }
    try {
      // Keeps a chat that is already open anywhere instead of adding a second one.
      await this.app.workspace.ensureSideLeaf(VIEW_TYPE_CHAT, 'right', { active: false, reveal: false });
      this.app.saveLocalStorage(SIDEBAR_PLACED_KEY, true);
    } catch (error) {
      console.warn('[tephra] The chat could not be added to the sidebar', error);
    }
  }

  private async activateView(): Promise<ChatView | null> {
    let leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
    if (!leaf) {
      const right = this.app.workspace.getRightLeaf(false);
      if (!right) {
        return null;
      }
      await right.setViewState({ type: VIEW_TYPE_CHAT, active: true });
      leaf = right;
    }
    await this.app.workspace.revealLeaf(leaf);
    return leaf.view instanceof ChatView ? leaf.view : null;
  }

  private chatView(): ChatView | null {
    const leaf = this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)[0];
    return leaf?.view instanceof ChatView ? leaf.view : null;
  }

  private registerCommands(): void {
    this.addCommand({
      id: 'open-chat',
      name: t('command.openChat'),
      callback: () => {
        void this.activateView();
      },
    });
    this.addCommand({
      id: 'new-session',
      name: t('command.newSession'),
      callback: () => {
        void this.activateView().then((view) => view?.startNewSession());
      },
    });
    this.addCommand({
      id: 'attach-selection',
      name: t('command.askSelection'),
      editorCheckCallback: (checking, editor, info) => {
        const file = info.file;
        if (!file || file.extension !== 'md' || !editor.somethingSelected()) {
          return false;
        }
        if (!checking) {
          void this.attachEditorSelection(editor, file.path);
        }
        return true;
      },
    });
    this.addCommand({
      id: 'accept-all',
      name: t('command.acceptAll'),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          return false;
        }
        if (!checking) {
          void this.annotations.acceptAll(file.path).then((result) => noticeAccepted(result));
        }
        return true;
      },
    });
    this.addCommand({
      id: 'reject-all',
      name: t('command.rejectAll'),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          return false;
        }
        if (!checking) {
          const count = this.annotations.rejectAll(file.path);
          new Notice(t('notice.rejected', { count }));
        }
        return true;
      },
    });
    this.addCommand({
      id: 'toggle-changes',
      name: t('command.toggleChanges'),
      callback: () => {
        this.config.showChanges = !this.config.showChanges;
        void this.saveSettings();
      },
    });
    this.addCommand({
      id: 'share-current-note',
      name: t('command.shareCurrent'),
      checkCallback: (checking) => {
        const view = this.chatView();
        const session = view?.currentSession();
        const file = this.app.workspace.getActiveFile();
        if (!view || !session || !file || noteKindOf(file.path) === null || session.scope.some((entry) => entry.path === file.path)) {
          return false;
        }
        if (!checking) {
          grantAccess(session, file.path, file.path === session.originPath ? 'origin' : 'user');
          session.messages.push({ id: newId('m'), createdAt: Date.now(), role: 'event', text: t('event.shared', { title: file.extension === 'md' ? file.basename : file.name }), tone: 'info' });
          this.sessions.touch(session);
        }
        return true;
      },
    });
    this.addCommand({
      id: 'stop-agent',
      name: t('command.stop'),
      checkCallback: (checking) => {
        const session = this.chatView()?.currentSession();
        if (!session || !this.runner.isRunning(session.id)) {
          return false;
        }
        if (!checking) {
          this.runner.stop(session.id);
        }
        return true;
      },
    });
    this.addCommand({
      id: 'reveal-cursor',
      name: t('command.revealCursor'),
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        const path = view?.file?.path;
        const cursor = path ? this.cursor.get(path) : undefined;
        if (!path || !cursor) {
          return false;
        }
        if (!checking) {
          void this.bridge.reveal({ path, anchor: cursor.anchor });
        }
        return true;
      },
    });
  }
}
