import { MarkdownView, Notice, Plugin, TFile, type Editor } from 'obsidian';
import { AgentRunner, type ProviderResolution } from './agent/AgentRunner';
import { createAnchor } from './core/anchor';
import { grantAccess, newId } from './core/session';
import { shorten } from './core/text';
import { EditorBridge } from './editor/EditorBridge';
import { buildEditorExtension, pathOf } from './editor/extension';
import type { EditorActions } from './editor/widgets';
import { createProvider, readApiKey } from './llm/factory';
import { AnnotationService } from './services/AnnotationService';
import { CursorService } from './services/CursorService';
import { NoteAccess } from './services/NoteAccess';
import type { PluginServices } from './services/PluginServices';
import { ReferenceStore } from './services/ReferenceStore';
import { SessionManager } from './services/SessionManager';
import { mergeSettings, type ScopedAgentSettings } from './settings';
import { SessionStore } from './store/SessionStore';
import type { Session } from './types';
import { ChatView, VIEW_TYPE_CHAT } from './ui/ChatView';
import { ScopedAgentSettingTab } from './ui/SettingsTab';

/**
 * Scoped Agent: a sidebar AI agent that only sees the notes the user
 * explicitly shares, proposes or applies tracked edits, comments inline and
 * points with its own cursor. Nothing the agent produces is written into notes
 * except edits the user allowed.
 */
export default class ScopedAgentPlugin extends Plugin {
  private config!: ScopedAgentSettings;
  private sessions!: SessionManager;
  private notes!: NoteAccess;
  private annotations!: AnnotationService;
  private cursor!: CursorService;
  private bridge!: EditorBridge;
  private references!: ReferenceStore;
  private runner!: AgentRunner;

  /** Wires up services, views, editor extensions and commands. */
  async onload(): Promise<void> {
    this.config = mergeSettings(await this.loadData());
    const pluginDir = this.manifest.dir ?? `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    this.sessions = new SessionManager(new SessionStore(this.app.vault.adapter, pluginDir));
    await this.sessions.load();
    this.notes = new NoteAccess(this.app);
    this.annotations = new AnnotationService(this.sessions, this.notes, () => this.config);
    this.cursor = new CursorService();
    this.references = new ReferenceStore();
    this.bridge = new EditorBridge(this.app, this.annotations, this.cursor, this.notes, () => this.config, this.references);
    this.runner = new AgentRunner({
      app: this.app,
      notes: this.notes,
      annotations: this.annotations,
      cursor: this.cursor,
      sessions: this.sessions,
      settings: () => this.config,
      providerFor: (session) => this.resolveProvider(session),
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
      openSettings: () => this.openSettings(),
    };

    this.registerView(VIEW_TYPE_CHAT, (leaf) => new ChatView(leaf, services));
    this.registerEditorExtension(
      buildEditorExtension(this.bridge, this.editorActions(), {
        enabled: () => this.config.selectionButton,
        onAsk: (view, from, to) => {
          const path = pathOf(view);
          if (path) {
            void this.attachPassage(path, view.state.doc.toString(), from, to);
          }
        },
      }),
    );
    this.bridge.start();
    this.register(() => this.bridge.stop());

    this.registerEvent(this.annotations.onChanged((path) => this.bridge.refreshPath(path)));
    this.registerEvent(this.cursor.onChanged((path) => this.bridge.refreshPath(path)));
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
            .setTitle('Agent zu dieser Stelle fragen')
            .setIcon('bot')
            .setSection('selection')
            .onClick(() => {
              void this.attachEditorSelection(editor, file.path);
            }),
        );
      }),
    );
    this.registerEvent(this.sessions.onSessionsChanged(() => this.bridge.refreshAll()));
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (file instanceof TFile) {
          this.sessions.handleRename(oldPath, file.path);
          this.cursor.rename(oldPath, file.path);
          this.references.rename(oldPath, file.path);
          this.bridge.refreshAll();
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('delete', (file) => {
        if (file instanceof TFile) {
          this.sessions.handleDelete(file.path);
        }
      }),
    );

    this.addRibbonIcon('bot', 'Agent-Chat öffnen', () => {
      void this.activateView();
    });
    this.registerCommands();
    this.addSettingTab(new ScopedAgentSettingTab(this.app, this, services));
  }

  /** Stops running agents and writes pending session changes. */
  onunload(): void {
    for (const session of this.sessions.all()) {
      this.runner.stop(session.id);
    }
    void this.sessions.flush();
  }

  private async saveSettings(): Promise<void> {
    await this.saveData(this.config);
    this.bridge.refreshAll();
  }

  private openSettings(): void {
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }

  private resolveProvider(session: Session): ProviderResolution {
    const profile =
      this.config.profiles.find((p) => p.id === session.profileId) ?? this.config.profiles.find((p) => p.id === this.config.defaultProfileId) ?? this.config.profiles[0];
    if (!profile) {
      return { ok: false, message: 'Es ist kein Modell-Profil eingerichtet. Öffne die Einstellungen von Scoped Agent.' };
    }
    const key = readApiKey(this.app, profile);
    if (profile.kind === 'anthropic' && !key) {
      return { ok: false, message: `Für „${profile.name}“ ist kein API-Schlüssel hinterlegt (Einstellungen → Scoped Agent).` };
    }
    if (/openrouter\.ai/i.test(profile.baseUrl)) {
      if (!key) {
        return { ok: false, message: `Für „${profile.name}“ ist kein API-Schlüssel hinterlegt (Einstellungen → Scoped Agent).` };
      }
      if (!profile.model) {
        return { ok: false, message: `Trage im Profil „${profile.name}“ ein Modell ein (z. B. „anbieter/modell“).` };
      }
    }
    return { ok: true, provider: createProvider(this.app, profile), profile };
  }

  private editorActions(): EditorActions {
    return {
      acceptSuggestion: (id, range) => {
        void this.annotations.acceptSuggestion(id, range ?? undefined);
      },
      rejectSuggestion: (id) => this.annotations.rejectSuggestion(id),
      revertChange: (id, range) => {
        void this.annotations.revertChange(id, range ?? undefined);
      },
      keepChange: (id) => this.annotations.keepChange(id),
      resolveComment: (id) => this.annotations.resolveComment(id),
      deleteComment: (id) => this.annotations.deleteAnnotation(id),
      replyToComment: (id) => {
        void this.replyToComment(id);
      },
      dismissPing: (id) => this.annotations.dismissPing(id),
    };
  }

  private async replyToComment(id: string): Promise<void> {
    const owned = this.annotations.find(id);
    if (!owned) {
      return;
    }
    const view = await this.activateView();
    if (!view) {
      return;
    }
    view.showSession(owned.session.id);
    view.setDraft(`Zu ${owned.annotation.label} („${shorten(owned.annotation.anchor.exact, 60)}“): `);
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
      name: 'Chat öffnen',
      callback: () => {
        void this.activateView();
      },
    });
    this.addCommand({
      id: 'new-session',
      name: 'Neue Sitzung für die aktuelle Notiz',
      callback: () => {
        void this.activateView().then((view) => view?.startNewSession());
      },
    });
    this.addCommand({
      id: 'attach-selection',
      name: 'Markierte Stelle an den Agenten hängen und fragen',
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
      name: 'Alle Vorschläge in dieser Notiz annehmen',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          return false;
        }
        if (!checking) {
          void this.annotations.acceptAll(file.path).then((count) => new Notice(`${count} Vorschläge angenommen.`));
        }
        return true;
      },
    });
    this.addCommand({
      id: 'reject-all',
      name: 'Alle Vorschläge in dieser Notiz ablehnen',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) {
          return false;
        }
        if (!checking) {
          const count = this.annotations.rejectAll(file.path);
          new Notice(`${count} Vorschläge abgelehnt.`);
        }
        return true;
      },
    });
    this.addCommand({
      id: 'toggle-changes',
      name: 'Hervorhebung der Agent-Änderungen umschalten',
      callback: () => {
        this.config.showChanges = !this.config.showChanges;
        void this.saveSettings();
      },
    });
    this.addCommand({
      id: 'share-current-note',
      name: 'Aktuelle Notiz für die Sitzung im Chat freigeben (nur lesen)',
      checkCallback: (checking) => {
        const view = this.chatView();
        const session = view?.currentSession();
        const file = this.app.workspace.getActiveFile();
        if (!view || !session || !file || file.extension !== 'md' || session.scope.some((entry) => entry.path === file.path)) {
          return false;
        }
        if (!checking) {
          grantAccess(session, file.path, 'read', 'user');
          session.messages.push({ id: newId('m'), createdAt: Date.now(), role: 'event', text: `„${file.basename}“ freigegeben (nur lesen).`, tone: 'info' });
          this.sessions.touch(session);
        }
        return true;
      },
    });
    this.addCommand({
      id: 'stop-agent',
      name: 'Agent stoppen',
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
      name: 'Zum Cursor des Agenten springen',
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
