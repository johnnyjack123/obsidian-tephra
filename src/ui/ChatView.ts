import { ItemView, MarkdownView, Menu, Notice, TFile, type WorkspaceLeaf } from 'obsidian';
import { createAnchor } from '../core/anchor';
import { MAX_REFERENCES } from '../core/references';
import { grantAccess, newId, revokeAccess, scopeEntryFor } from '../core/session';
import { shorten } from '../core/text';
import type { PluginServices } from '../services/PluginServices';
import type { AccessLevel, Annotation, PassageReference, Session, SessionMode } from '../types';
import { badge, button, icon, noteTitle } from './dom';
import { messageKey, renderMessage, type MessageRenderContext } from './messageViews';
import { ConfirmModal, NotePickerModal } from './modals';

/** View type id of the chat sidebar. */
export const VIEW_TYPE_CHAT = 'scoped-agent-chat';

type Tab = 'chat' | 'scope' | 'annotations';

const MODES: Array<{ mode: SessionMode; label: string; icon: string; description: string }> = [
  { mode: 'feedback', label: 'Feedback', icon: 'eye', description: 'Nur lesen: Der Agent kommentiert, pingt und zeigt, ändert aber nichts.' },
  { mode: 'propose', label: 'Vorschläge', icon: 'git-pull-request-draft', description: 'Änderungen erscheinen als Vorschläge, die du einzeln annimmst oder ablehnst.' },
  { mode: 'permissive', label: 'Freizügig', icon: 'zap', description: 'Änderungen werden direkt übernommen und markiert; du kannst sie zurücknehmen.' },
];

const MODE_LABELS: Record<SessionMode, string> = { feedback: 'Feedback', propose: 'Vorschläge', permissive: 'Freizügig' };

/**
 * The chat sidebar. It always shows the session of the note that is
 * currently open (unless pinned), lets the user manage what the agent may
 * access, and lists all annotations of the session.
 */
export class ChatView extends ItemView {
  private notePath: string | null = null;
  private sessionId: string | null = null;
  private pinned = false;
  private tab: Tab = 'chat';
  private draftMode: SessionMode;
  private draftProfileId: string | null = null;

  private headerEl!: HTMLElement;
  private toolbarEl!: HTMLElement;
  private tabsEl!: HTMLElement;
  private chatPanel!: HTMLElement;
  private scopePanel!: HTMLElement;
  private annotationsPanel!: HTMLElement;
  private messagesEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private typingEl!: HTMLElement;
  private composerEl!: HTMLElement;
  private refsEl!: HTMLElement;
  private textarea!: HTMLTextAreaElement;
  private sendButton!: HTMLButtonElement;

  private readonly rendered = new Map<string, { el: HTMLElement | null; key: string }>();
  private renderedSessionId: string | null = null;

  /**
   * @param leaf - The workspace leaf hosting the view.
   * @param services - Plugin services.
   */
  constructor(leaf: WorkspaceLeaf, private readonly services: PluginServices) {
    super(leaf);
    this.draftMode = services.settings().defaultMode;
  }

  /** @returns The view type id. */
  getViewType(): string {
    return VIEW_TYPE_CHAT;
  }

  /** @returns The tab title. */
  getDisplayText(): string {
    return 'Agent';
  }

  /** @returns The tab icon. */
  getIcon(): string {
    return 'bot';
  }

  /** Builds the layout and subscribes to plugin events. */
  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass('sa-view');
    this.headerEl = root.createDiv({ cls: 'sa-header' });
    this.toolbarEl = root.createDiv({ cls: 'sa-toolbar' });
    this.tabsEl = root.createDiv({ cls: 'sa-tabs', attr: { role: 'tablist' } });

    this.chatPanel = root.createDiv({ cls: 'sa-panel sa-panel--chat', attr: { role: 'tabpanel' } });
    this.emptyEl = this.chatPanel.createDiv({ cls: 'sa-empty' });
    this.messagesEl = this.chatPanel.createDiv({ cls: 'sa-messages', attr: { 'aria-live': 'polite' } });
    this.typingEl = this.chatPanel.createDiv({ cls: 'sa-typing is-hidden', attr: { role: 'status' } });
    const dots = this.typingEl.createSpan({ cls: 'sa-typing__dots', attr: { 'aria-hidden': 'true' } });
    dots.createSpan();
    dots.createSpan();
    dots.createSpan();
    this.typingEl.createSpan({ cls: 'sa-typing__text', text: 'Agent arbeitet …' });

    this.scopePanel = root.createDiv({ cls: 'sa-panel sa-panel--scope is-hidden', attr: { role: 'tabpanel' } });
    this.annotationsPanel = root.createDiv({ cls: 'sa-panel sa-panel--annotations is-hidden', attr: { role: 'tabpanel' } });
    this.composerEl = root.createDiv({ cls: 'sa-composer' });
    this.buildComposer();

    this.registerEvent(
      this.app.workspace.on('active-leaf-change', (leaf) => {
        if (leaf?.view instanceof MarkdownView && leaf.view.file) {
          this.followNote(leaf.view.file.path);
        }
      }),
    );
    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        if (file instanceof TFile && file.extension === 'md') {
          this.followNote(file.path);
        }
      }),
    );
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (oldPath === this.notePath) {
          this.notePath = file.path;
          this.renderHeader();
        }
      }),
    );
    this.registerEvent(
      this.services.sessions.onSessionChanged((session) => {
        if (session.id === this.sessionId) {
          this.renderSessionParts();
        }
      }),
    );
    this.registerEvent(
      this.services.sessions.onSessionsChanged(() => {
        if (this.sessionId && !this.services.sessions.get(this.sessionId)) {
          this.sessionId = this.notePath ? this.services.sessions.forNote(this.notePath)[0]?.id ?? null : null;
          this.renderAll();
        } else {
          this.renderHeader();
        }
      }),
    );
    this.registerEvent(this.services.references.onChanged(() => this.renderReferences()));
    this.registerEvent(this.services.annotations.onChanged(() => this.renderAnnotationParts()));
    this.registerEvent(this.services.annotations.onMeta(() => this.renderAnnotationParts()));
    this.registerEvent(
      this.services.runner.onRunningChanged((sessionId) => {
        if (sessionId === this.sessionId) {
          this.renderComposerState();
          this.renderMessages();
        }
      }),
    );

    const active = this.app.workspace.getActiveFile();
    if (active && active.extension === 'md') {
      this.followNote(active.path);
    } else {
      this.renderAll();
    }
  }

  /** Clears the view. */
  async onClose(): Promise<void> {
    this.contentEl.empty();
  }

  /**
   * Returns the session currently shown.
   *
   * @returns The session or `null` if none was started for the note yet.
   */
  currentSession(): Session | null {
    return this.sessionId ? this.services.sessions.get(this.sessionId) ?? null : null;
  }

  /**
   * Returns the note the view is bound to.
   *
   * @returns Vault path or `null`.
   */
  currentNotePath(): string | null {
    return this.notePath;
  }

  /**
   * Shows a specific session (and its note).
   *
   * @param id - Session id.
   */
  showSession(id: string): void {
    const session = this.services.sessions.get(id);
    if (!session) {
      return;
    }
    this.notePath = session.originPath;
    this.sessionId = id;
    this.renderAll();
  }

  /** Starts a fresh session for the current note on the next message. */
  startNewSession(): void {
    if (!this.notePath) {
      new Notice('Öffne zuerst eine Notiz.');
      return;
    }
    const current = this.currentSession();
    this.draftMode = current?.mode ?? this.services.settings().defaultMode;
    this.draftProfileId = current?.profileId ?? null;
    this.sessionId = null;
    this.tab = 'chat';
    this.renderAll();
    this.focusComposer();
  }

  /**
   * Puts text into the message box.
   *
   * @param text - Text to insert.
   * @param append - Append to the existing draft instead of replacing it.
   */
  setDraft(text: string, append = false): void {
    this.tab = 'chat';
    this.renderTabs();
    this.showPanel();
    this.textarea.value = append && this.textarea.value ? `${this.textarea.value}\n${text}` : text;
    this.focusComposer();
  }

  /**
   * Attaches a passage the user selected to the next message and focuses the
   * message box, so the user can ask about it right away.
   *
   * @param reference - The selected passage.
   */
  attachPassage(reference: PassageReference): void {
    if (!this.notePath) {
      this.followNote(reference.path);
    }
    const key = this.notePath ?? reference.path;
    const result = this.services.references.add(key, reference);
    if (result === 'full') {
      new Notice(`Höchstens ${MAX_REFERENCES} Stellen pro Nachricht.`);
    }
    this.tab = 'chat';
    this.renderTabs();
    this.showPanel();
    this.renderReferences();
    this.focusComposer();
  }

  /** Focuses the message box and moves the caret to the end. */
  focusComposer(): void {
    this.textarea.focus();
    const end = this.textarea.value.length;
    this.textarea.setSelectionRange(end, end);
  }

  private followNote(path: string): void {
    if (this.pinned) {
      return;
    }
    const current = this.currentSession();
    if (path === this.notePath && (!current || current.originPath === path)) {
      return;
    }
    this.notePath = path;
    this.sessionId = this.services.sessions.forNote(path)[0]?.id ?? null;
    this.renderAll();
  }

  private renderAll(): void {
    this.renderReferences();
    this.renderHeader();
    this.renderToolbar();
    this.renderTabs();
    this.showPanel();
    this.renderMessages(true);
    this.renderPanelContent();
    this.renderComposerState();
  }

  private renderSessionParts(): void {
    this.renderReferences();
    this.renderHeader();
    this.renderToolbar();
    this.renderTabs();
    this.renderMessages();
    this.renderPanelContent();
    this.renderComposerState();
  }

  private renderAnnotationParts(): void {
    this.renderTabs();
    if (this.tab === 'annotations') {
      this.renderAnnotationsPanel();
    }
  }

  private renderHeader(): void {
    const header = this.headerEl;
    header.empty();
    const session = this.currentSession();
    const title = header.createDiv({ cls: 'sa-header__title' });
    icon(title, 'bot', 'sa-header__icon');
    const text = title.createDiv({ cls: 'sa-header__text' });
    text.createDiv({ cls: 'sa-header__note', text: this.notePath ? noteTitle(this.notePath) : 'Keine Notiz geöffnet' });
    text.createDiv({ cls: 'sa-header__session', text: session ? session.title : this.notePath ? 'Neue Sitzung' : '' });

    const actions = header.createDiv({ cls: 'sa-header__actions' });
    const pin = button(
      actions,
      { icon: this.pinned ? 'pin' : 'pin-off', ariaLabel: this.pinned ? 'Lösen: Chat folgt wieder der aktiven Notiz' : 'Anheften: Chat bleibt bei dieser Notiz', variant: 'ghost', cls: this.pinned ? 'is-active' : '' },
      () => {
        this.pinned = !this.pinned;
        if (!this.pinned) {
          const active = this.app.workspace.getActiveFile();
          if (active && active.extension === 'md') {
            this.followNote(active.path);
          }
        }
        this.renderHeader();
      },
    );
    pin.setAttr('aria-pressed', String(this.pinned));
    button(actions, { icon: 'history', ariaLabel: 'Sitzungen dieser Notiz', variant: 'ghost', disabled: !this.notePath }, (event) => this.openSessionMenu(event));
    button(actions, { icon: 'square-pen', ariaLabel: 'Neue Sitzung', variant: 'ghost', disabled: !this.notePath }, () => this.startNewSession());
  }

  private openSessionMenu(event: MouseEvent): void {
    if (!this.notePath) {
      return;
    }
    const menu = new Menu();
    const sessions = this.services.sessions.forNote(this.notePath);
    if (sessions.length === 0) {
      menu.addItem((item) => item.setTitle('Noch keine Sitzungen').setDisabled(true));
    }
    for (const session of sessions) {
      menu.addItem((item) =>
        item
          .setTitle(session.title)
          .setIcon(session.id === this.sessionId ? 'check' : 'message-circle')
          .onClick(() => this.showSession(session.id)),
      );
    }
    const current = this.currentSession();
    if (current) {
      menu.addSeparator();
      menu.addItem((item) =>
        item
          .setTitle('Diese Sitzung löschen …')
          .setIcon('trash-2')
          .onClick(() => {
            new ConfirmModal(this.app, 'Sitzung löschen?', 'Verlauf, Kommentare, Pings und offene Vorschläge dieser Sitzung werden gelöscht. Deine Notizen bleiben unverändert.', 'Löschen', () => {
              this.services.runner.stop(current.id);
              void this.services.sessions.delete(current.id).then(() => this.services.bridge.refreshAll());
            }).open();
          }),
      );
    }
    menu.showAtMouseEvent(event);
  }

  private renderToolbar(): void {
    const toolbar = this.toolbarEl;
    toolbar.empty();
    const session = this.currentSession();
    const mode = session?.mode ?? this.draftMode;
    const segmented = toolbar.createDiv({ cls: 'sa-segmented', attr: { role: 'radiogroup', 'aria-label': 'Bearbeitungsmodus' } });
    for (const option of MODES) {
      const selected = option.mode === mode;
      const el = segmented.createEl('button', {
        cls: `sa-segmented__option${selected ? ' is-selected' : ''}`,
        attr: { type: 'button', role: 'radio', 'aria-checked': String(selected), title: option.description, 'aria-label': `${option.label}: ${option.description}` },
      });
      icon(el, option.icon);
      el.createSpan({ cls: 'sa-segmented__label', text: option.label });
      el.disabled = !this.notePath;
      el.addEventListener('click', () => this.setMode(option.mode));
    }

    const row = toolbar.createDiv({ cls: 'sa-toolbar__row' });
    const settings = this.services.settings();
    const select = row.createEl('select', { cls: 'dropdown sa-select', attr: { 'aria-label': 'Modell-Profil' } });
    const selectedProfile = session?.profileId ?? this.draftProfileId ?? settings.defaultProfileId;
    for (const profile of settings.profiles) {
      const option = select.createEl('option', { text: profile.name, value: profile.id });
      option.selected = profile.id === selectedProfile;
    }
    select.addEventListener('change', () => {
      const current = this.currentSession();
      if (current) {
        current.profileId = select.value;
        this.services.sessions.touch(current);
      } else {
        this.draftProfileId = select.value;
      }
    });
    button(row, { icon: 'settings', ariaLabel: 'Einstellungen', variant: 'ghost' }, () => this.services.openSettings());
  }

  private setMode(mode: SessionMode): void {
    const session = this.currentSession();
    if (!session) {
      this.draftMode = mode;
      this.renderToolbar();
      return;
    }
    if (session.mode === mode) {
      return;
    }
    session.mode = mode;
    this.pushEvent(session, `Modus: ${MODE_LABELS[mode]}`, 'info');
  }

  private renderTabs(): void {
    const tabs = this.tabsEl;
    tabs.empty();
    const session = this.currentSession();
    const counts: Record<Tab, number> = {
      chat: 0,
      scope: session?.scope.length ?? 0,
      annotations: session ? session.annotations.filter((a) => this.needsAttention(a)).length : 0,
    };
    const entries: Array<{ tab: Tab; label: string; icon: string }> = [
      { tab: 'chat', label: 'Chat', icon: 'message-circle' },
      { tab: 'scope', label: 'Freigaben', icon: 'shield' },
      { tab: 'annotations', label: 'Anmerkungen', icon: 'list-checks' },
    ];
    for (const entry of entries) {
      const selected = entry.tab === this.tab;
      const el = tabs.createEl('button', { cls: `sa-tab${selected ? ' is-selected' : ''}`, attr: { type: 'button', role: 'tab', 'aria-selected': String(selected) } });
      icon(el, entry.icon);
      el.createSpan({ cls: 'sa-tab__label', text: entry.label });
      if (counts[entry.tab] > 0) {
        badge(el, String(counts[entry.tab]), entry.tab === 'annotations' ? 'agent' : 'neutral');
      }
      el.addEventListener('click', () => {
        this.tab = entry.tab;
        this.renderTabs();
        this.showPanel();
        this.renderPanelContent();
      });
    }
  }

  private needsAttention(annotation: Annotation): boolean {
    if (annotation.orphaned && this.services.annotations.isActive(annotation)) {
      return true;
    }
    switch (annotation.kind) {
      case 'comment':
        return annotation.status === 'open';
      case 'suggestion':
        return annotation.status === 'pending';
      case 'change':
        return annotation.status === 'open';
      case 'ping':
        return false;
    }
  }

  private showPanel(): void {
    this.chatPanel.toggleClass('is-hidden', this.tab !== 'chat');
    this.scopePanel.toggleClass('is-hidden', this.tab !== 'scope');
    this.annotationsPanel.toggleClass('is-hidden', this.tab !== 'annotations');
    this.composerEl.toggleClass('is-hidden', this.tab !== 'chat');
  }

  private renderPanelContent(): void {
    if (this.tab === 'scope') {
      this.renderScopePanel();
    } else if (this.tab === 'annotations') {
      this.renderAnnotationsPanel();
    }
  }

  private renderMessages(forceScroll = false): void {
    const session = this.currentSession();
    if (this.renderedSessionId !== (session?.id ?? null)) {
      this.messagesEl.empty();
      this.rendered.clear();
      this.renderedSessionId = session?.id ?? null;
      forceScroll = true;
    }
    const running = session ? this.services.runner.isRunning(session.id) : false;
    this.typingEl.toggleClass('is-hidden', !running);

    const hasMessages = !!session && session.messages.length > 0;
    this.emptyEl.toggleClass('is-hidden', hasMessages);
    if (!hasMessages) {
      this.renderEmptyState();
      this.messagesEl.empty();
      this.rendered.clear();
      return;
    }

    const scroller = this.chatPanel;
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
    const ctx: MessageRenderContext = { services: this.services, session, component: this };
    const seen = new Set<string>();
    let previous: HTMLElement | null = null;

    for (const message of session.messages) {
      seen.add(message.id);
      const key = messageKey(message);
      let entry = this.rendered.get(message.id);
      if (!entry || entry.key !== key) {
        const el = renderMessage(ctx, message);
        if (entry?.el) {
          if (el) {
            entry.el.replaceWith(el);
          } else {
            entry.el.remove();
          }
        }
        entry = { el, key };
        this.rendered.set(message.id, entry);
      }
      if (entry.el) {
        const expectedNext: ChildNode | null = previous ? previous.nextSibling : this.messagesEl.firstChild;
        if (expectedNext !== entry.el) {
          if (previous) {
            previous.after(entry.el);
          } else {
            this.messagesEl.prepend(entry.el);
          }
        }
        previous = entry.el;
      }
    }
    for (const [id, entry] of this.rendered) {
      if (!seen.has(id)) {
        entry.el?.remove();
        this.rendered.delete(id);
      }
    }
    if (nearBottom || forceScroll) {
      window.requestAnimationFrame(() => {
        scroller.scrollTop = scroller.scrollHeight;
      });
    }
  }

  private renderEmptyState(): void {
    const el = this.emptyEl;
    el.empty();
    icon(el, 'shield-check', 'sa-empty__icon');
    if (!this.notePath) {
      el.createDiv({ cls: 'sa-empty__title', text: 'Keine Notiz geöffnet' });
      el.createDiv({ cls: 'sa-empty__text', text: 'Öffne eine Notiz, um mit dem Agenten darüber zu sprechen.' });
      return;
    }
    el.createDiv({ cls: 'sa-empty__title', text: `Über „${noteTitle(this.notePath)}“ sprechen` });
    el.createDiv({
      cls: 'sa-empty__text',
      text: 'Der Agent sieht nichts aus deinem Vault, bis du es freigibst. Beim ersten Senden wirst du gefragt, ob er diese Notiz lesen (und bearbeiten) darf.',
    });
  }

  private buildComposer(): void {
    const composer = this.composerEl;
    this.refsEl = composer.createDiv({ cls: 'sa-composer__refs is-hidden', attr: { role: 'list', 'aria-label': 'Angehängte Stellen' } });
    const field = composer.createDiv({ cls: 'sa-composer__field' });
    this.textarea = field.createEl('textarea', { cls: 'sa-composer__input', attr: { rows: '1', 'aria-label': 'Nachricht an den Agenten' } });
    this.textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        void this.send();
      }
    });
    this.sendButton = button(field, { icon: 'arrow-up', ariaLabel: 'Senden', variant: 'primary', cls: 'sa-composer__send' }, () => {
      const session = this.currentSession();
      if (session && this.services.runner.isRunning(session.id)) {
        this.services.runner.stop(session.id);
      } else {
        void this.send();
      }
    });
    composer.createDiv({ cls: 'sa-composer__hint', text: 'Enter senden · Shift+Enter neue Zeile' });
  }

  private renderComposerState(): void {
    const session = this.currentSession();
    const running = session ? this.services.runner.isRunning(session.id) : false;
    this.textarea.disabled = !this.notePath;
    this.updatePlaceholder();
    this.sendButton.empty();
    icon(this.sendButton, running ? 'square' : 'arrow-up', 'sa-btn__icon');
    this.sendButton.setAttr('aria-label', running ? 'Agent stoppen' : 'Senden');
    this.sendButton.toggleClass('is-stop', running);
    this.sendButton.disabled = !this.notePath;
  }

  private updatePlaceholder(): void {
    const hasReferences = !!this.notePath && this.services.references.list(this.notePath).length > 0;
    if (!this.notePath) {
      this.textarea.placeholder = 'Öffne eine Notiz …';
    } else if (hasReferences) {
      this.textarea.placeholder = 'Was möchtest du zur markierten Stelle wissen?';
    } else {
      this.textarea.placeholder = `Frag den Agenten zu „${noteTitle(this.notePath)}“ …`;
    }
  }

  private renderReferences(): void {
    if (!this.refsEl) {
      return;
    }
    const container = this.refsEl;
    container.empty();
    const key = this.notePath;
    const references = key ? this.services.references.list(key) : [];
    container.toggleClass('is-hidden', references.length === 0);
    this.updatePlaceholder();
    if (!key) {
      return;
    }
    const session = this.currentSession();
    for (const reference of references) {
      // The origin note is requested on send; other notes must already be shared.
      const shared = reference.path === key || (!!session && !!scopeEntryFor(session, reference.path));
      const chip = container.createDiv({ cls: `sa-chip${shared ? '' : ' is-unshared'}`, attr: { role: 'listitem' } });
      const main = chip.createEl('button', {
        cls: 'sa-chip__main',
        attr: {
          type: 'button',
          title: shared ? 'In der Notiz zeigen' : 'Diese Notiz ist nicht freigegeben: Der Agent erhält nur den markierten Text.',
        },
      });
      icon(main, shared ? 'text-quote' : 'eye-off', 'sa-chip__icon');
      main.createSpan({ cls: 'sa-chip__text', text: `„${shorten(reference.anchor.exact.replace(/\s+/g, ' ').trim(), 48)}“` });
      if (reference.path !== key) {
        main.createSpan({ cls: 'sa-chip__meta', text: shared ? noteTitle(reference.path) : `${noteTitle(reference.path)} · nur Ausschnitt` });
      }
      main.addEventListener('click', () => {
        void this.services.bridge.reveal({ path: reference.path, anchor: reference.anchor });
      });
      button(chip, { icon: 'x', ariaLabel: 'Stelle entfernen', variant: 'ghost', cls: 'sa-chip__remove' }, () => {
        this.services.references.remove(key, reference.id);
      });
    }
  }

  /** Updates attached passages to the text the user sees now (they may have typed inside them). */
  private async currentReferences(references: PassageReference[]): Promise<PassageReference[]> {
    const result: PassageReference[] = [];
    for (const reference of references) {
      const range = this.services.bridge.referenceRange(reference.path, reference.id);
      const doc = range ? await this.services.notes.readContent(reference.path) : null;
      if (range && doc !== null && range.to > range.from && range.to <= doc.length) {
        result.push({ ...reference, anchor: createAnchor(doc, range.from, range.to) });
      } else {
        result.push(reference);
      }
    }
    return result;
  }

  private async send(): Promise<void> {
    const text = this.textarea.value.trim();
    if (!text || !this.notePath) {
      return;
    }
    let session = this.currentSession();
    if (session && this.services.runner.isRunning(session.id)) {
      return;
    }
    if (!session) {
      session = this.services.sessions.create(this.notePath, this.draftMode, this.draftProfileId);
      this.sessionId = session.id;
      this.renderAll();
    }
    const userMessagesBefore = session.messages.filter((m) => m.role === 'user').length;
    const key = this.notePath;
    const attached = await this.currentReferences(this.services.references.list(key));
    const taken = this.services.references.take(key);
    this.textarea.value = '';
    const result = await this.services.runner.send(session, text, attached);
    const userMessagesAfter = session.messages.filter((m) => m.role === 'user').length;
    if (userMessagesAfter === userMessagesBefore) {
      // The message was not sent (consent declined or configuration error): keep the draft.
      if (!this.textarea.value) {
        this.textarea.value = text;
      }
      this.services.references.restore(key, taken);
    }
    if (result === 'busy') {
      new Notice('Der Agent arbeitet noch.');
    }
  }

  private pushEvent(session: Session, text: string, tone: 'info' | 'warning' | 'error'): void {
    session.messages.push({ id: newId('m'), createdAt: Date.now(), role: 'event', text, tone });
    this.services.sessions.touch(session);
  }

  private ensureSession(): Session | null {
    const existing = this.currentSession();
    if (existing) {
      return existing;
    }
    if (!this.notePath) {
      return null;
    }
    const session = this.services.sessions.create(this.notePath, this.draftMode, this.draftProfileId);
    this.sessionId = session.id;
    return session;
  }

  private renderScopePanel(): void {
    const panel = this.scopePanel;
    panel.empty();
    const session = this.currentSession();
    const intro = panel.createDiv({ cls: 'sa-callout' });
    icon(intro, 'shield-check', 'sa-callout__icon');
    intro.createDiv({ cls: 'sa-callout__text', text: 'Der Agent sieht ausschließlich die Notizen in dieser Liste. Verlinkte Notizen muss er einzeln anfragen.' });

    const list = panel.createDiv({ cls: 'sa-list', attr: { role: 'list' } });
    if (!session || session.scope.length === 0) {
      list.createDiv({ cls: 'sa-list__empty', text: 'Noch nichts freigegeben. Die aktuelle Notiz wird beim ersten Senden angefragt.' });
    } else {
      for (const entry of session.scope) {
        const row = list.createDiv({ cls: 'sa-row', attr: { role: 'listitem' } });
        icon(row, 'file-text', 'sa-row__icon');
        const main = row.createDiv({ cls: 'sa-row__main' });
        const titleLine = main.createDiv({ cls: 'sa-row__title' });
        const link = titleLine.createEl('a', { cls: 'sa-row__link', text: noteTitle(entry.path), attr: { href: '#' } });
        link.addEventListener('click', (event) => {
          event.preventDefault();
          void this.app.workspace.openLinkText(entry.path, '', false);
        });
        badge(titleLine, entry.handle, 'agent');
        const sourceLabel = entry.source === 'origin' ? 'Ursprung' : entry.source === 'user' ? 'von dir' : 'auf Anfrage';
        badge(titleLine, sourceLabel, 'neutral');
        main.createDiv({ cls: 'sa-row__meta', text: entry.path });

        const controls = row.createDiv({ cls: 'sa-row__controls' });
        const access = controls.createDiv({ cls: 'sa-segmented sa-segmented--small', attr: { role: 'radiogroup', 'aria-label': `Zugriff auf ${noteTitle(entry.path)}` } });
        const levels: Array<{ level: AccessLevel; label: string; icon: string }> = [
          { level: 'read', label: 'Lesen', icon: 'eye' },
          { level: 'write', label: 'Bearbeiten', icon: 'pencil' },
        ];
        for (const level of levels) {
          const selected = entry.access === level.level;
          const option = access.createEl('button', { cls: `sa-segmented__option${selected ? ' is-selected' : ''}`, attr: { type: 'button', role: 'radio', 'aria-checked': String(selected) } });
          icon(option, level.icon);
          option.createSpan({ cls: 'sa-segmented__label', text: level.label });
          option.addEventListener('click', () => {
            if (entry.access !== level.level) {
              entry.access = level.level;
              this.pushEvent(session, `„${noteTitle(entry.path)}“: ${level.level === 'write' ? 'lesen & bearbeiten' : 'nur lesen'}`, 'info');
            }
          });
        }
        button(controls, { icon: 'x', ariaLabel: `Zugriff auf ${noteTitle(entry.path)} entziehen`, variant: 'ghost' }, () => {
          revokeAccess(session, entry.path);
          this.pushEvent(session, `Zugriff auf „${noteTitle(entry.path)}“ entzogen. Ihr Inhalt wird nicht mehr an das Modell gesendet.`, 'info');
        });
      }
    }

    const footer = panel.createDiv({ cls: 'sa-panel__footer' });
    button(footer, { label: 'Notiz hinzufügen', icon: 'plus', variant: 'secondary', disabled: !this.notePath }, () => {
      const exclude = new Set((this.currentSession()?.scope ?? []).map((entry) => entry.path));
      new NotePickerModal(this.app, exclude, (file) => {
        const target = this.ensureSession();
        if (!target) {
          return;
        }
        grantAccess(target, file.path, 'read', file.path === target.originPath ? 'origin' : 'user');
        this.pushEvent(target, `„${noteTitle(file.path)}“ freigegeben (nur lesen).`, 'info');
        this.renderAll();
      }).open();
    });

    if (session && session.deniedPaths.length > 0) {
      const denied = panel.createDiv({ cls: 'sa-section' });
      denied.createDiv({ cls: 'sa-section__title', text: 'Abgelehnte Anfragen' });
      denied.createDiv({ cls: 'sa-section__text', text: session.deniedPaths.map(noteTitle).join(', ') });
      button(denied, { label: 'Zurücksetzen', icon: 'rotate-ccw', variant: 'ghost' }, () => {
        session.deniedPaths = [];
        this.services.sessions.touch(session);
      });
    }
  }

  private renderAnnotationsPanel(): void {
    const panel = this.annotationsPanel;
    panel.empty();
    const session = this.currentSession();
    const settings = this.services.settings();

    const toggleRow = panel.createDiv({ cls: 'sa-toggle-row' });
    const label = toggleRow.createEl('label', { cls: 'sa-toggle' });
    const checkbox = label.createEl('input', { attr: { type: 'checkbox' } });
    checkbox.checked = settings.showChanges;
    label.createSpan({ text: 'Änderungen des Agenten im Text hervorheben' });
    checkbox.addEventListener('change', () => {
      settings.showChanges = checkbox.checked;
      void this.services.saveSettings();
    });

    if (!session || session.annotations.length === 0) {
      const empty = panel.createDiv({ cls: 'sa-list__empty' });
      empty.setText('Noch keine Anmerkungen. Kommentare, Pings, Vorschläge und Änderungen des Agenten erscheinen hier.');
      return;
    }

    const pending = session.annotations.filter((a) => a.kind === 'suggestion' && a.status === 'pending');
    const openChanges = session.annotations.filter((a) => a.kind === 'change' && a.status === 'open');
    if (pending.length > 0 || openChanges.length > 0) {
      const bulk = panel.createDiv({ cls: 'sa-bulk' });
      if (pending.length > 0) {
        button(bulk, { label: `Alle ${pending.length} annehmen`, icon: 'check-check', variant: 'accept' }, () => {
          void (async () => {
            const paths = [...new Set(pending.map((a) => a.path))];
            let applied = 0;
            for (const path of paths) {
              applied += await this.services.annotations.acceptAll(path);
            }
            new Notice(`${applied} Vorschläge angenommen.`);
          })();
        });
        button(bulk, { label: 'Alle ablehnen', icon: 'x', variant: 'reject' }, () => {
          for (const suggestion of pending) {
            this.services.annotations.rejectSuggestion(suggestion.id);
          }
        });
      }
      if (openChanges.length > 0) {
        button(bulk, { label: 'Alle Änderungen behalten', icon: 'check', variant: 'secondary' }, () => {
          for (const change of openChanges) {
            this.services.annotations.keepChange(change.id);
          }
        });
      }
    }

    const groups: Array<{ title: string; items: Annotation[]; open: boolean }> = [
      { title: 'Verwaist – Stelle nicht mehr gefunden', items: session.annotations.filter((a) => a.orphaned && this.services.annotations.isActive(a)), open: true },
      { title: 'Vorschläge', items: pending.filter((a) => !a.orphaned), open: true },
      { title: 'Änderungen', items: openChanges.filter((a) => !a.orphaned), open: true },
      { title: 'Kommentare', items: session.annotations.filter((a) => a.kind === 'comment' && a.status === 'open' && !a.orphaned), open: true },
      { title: 'Pings', items: session.annotations.filter((a) => a.kind === 'ping').slice(-10).reverse(), open: false },
      {
        title: 'Erledigt',
        items: session.annotations
          .filter((a) => (a.kind === 'comment' && a.status === 'resolved') || (a.kind === 'suggestion' && a.status !== 'pending') || (a.kind === 'change' && a.status !== 'open'))
          .slice(-30)
          .reverse(),
        open: false,
      },
    ];
    for (const group of groups) {
      if (group.items.length === 0) {
        continue;
      }
      const details = panel.createEl('details', { cls: 'sa-group' });
      details.open = group.open;
      const summary = details.createEl('summary', { cls: 'sa-group__summary' });
      summary.createSpan({ text: group.title });
      badge(summary, String(group.items.length));
      const list = details.createDiv({ cls: 'sa-list', attr: { role: 'list' } });
      for (const annotation of group.items) {
        this.renderAnnotationRow(list, session, annotation);
      }
    }
  }

  private renderAnnotationRow(list: HTMLElement, session: Session, annotation: Annotation): void {
    const services = this.services;
    const row = list.createDiv({ cls: `sa-row sa-row--annotation sa-row--${annotation.kind}`, attr: { role: 'listitem' } });
    const icons: Record<Annotation['kind'], string> = { comment: 'message-square', ping: 'map-pin', suggestion: 'git-pull-request-draft', change: 'sparkles' };
    icon(row, icons[annotation.kind], 'sa-row__icon');
    const main = row.createDiv({ cls: 'sa-row__main' });
    const titleLine = main.createDiv({ cls: 'sa-row__title' });
    badge(titleLine, annotation.label, 'agent');
    titleLine.createSpan({ cls: 'sa-row__quote', text: `„${shorten(annotation.anchor.exact || annotation.anchor.prefix.slice(-30), 60)}“` });
    if (annotation.path !== session.originPath) {
      main.createDiv({ cls: 'sa-row__meta', text: noteTitle(annotation.path) });
    }
    let detail = '';
    switch (annotation.kind) {
      case 'comment':
        detail = annotation.body;
        break;
      case 'ping':
        detail = annotation.text;
        break;
      case 'suggestion':
        detail = `→ ${annotation.newText ? shorten(annotation.newText, 140) : '(löschen)'}${annotation.outdated ? ' · veraltet' : ''}${annotation.status !== 'pending' ? ` · ${annotation.status === 'accepted' ? 'angenommen' : 'abgelehnt'}` : ''}`;
        break;
      case 'change':
        detail = `${annotation.reason || 'Geändert'}${annotation.status === 'reverted' ? ' · zurückgenommen' : annotation.status === 'kept' ? ' · behalten' : ''}`;
        break;
    }
    if (detail) {
      main.createDiv({ cls: 'sa-row__detail', text: shorten(detail, 220) });
    }

    const controls = row.createDiv({ cls: 'sa-row__controls' });
    if (annotation.orphaned) {
      button(controls, { icon: 'locate-fixed', ariaLabel: 'An markierte Stelle anheften', title: 'Markiere die neue Stelle in der Notiz und klicke hier.', variant: 'ghost' }, () => this.reattach(annotation));
    } else {
      button(controls, { icon: 'arrow-up-right', ariaLabel: 'In der Notiz zeigen', variant: 'ghost' }, () => {
        void services.bridge.reveal({ path: annotation.path, annotationId: annotation.id });
      });
    }
    if (annotation.kind === 'suggestion' && annotation.status === 'pending') {
      button(controls, { icon: 'check', ariaLabel: `Vorschlag ${annotation.label} annehmen`, variant: 'accept', disabled: annotation.outdated }, () => {
        void services.annotations.acceptSuggestion(annotation.id);
      });
      button(controls, { icon: 'x', ariaLabel: `Vorschlag ${annotation.label} ablehnen`, variant: 'reject' }, () => services.annotations.rejectSuggestion(annotation.id));
    } else if (annotation.kind === 'change' && annotation.status === 'open') {
      button(controls, { icon: 'undo-2', ariaLabel: `Änderung ${annotation.label} zurücknehmen`, variant: 'reject' }, () => {
        void services.annotations.revertChange(annotation.id);
      });
      button(controls, { icon: 'check', ariaLabel: `Änderung ${annotation.label} behalten`, variant: 'accept' }, () => services.annotations.keepChange(annotation.id));
    } else if (annotation.kind === 'comment') {
      if (annotation.status === 'open') {
        button(controls, { icon: 'check', ariaLabel: `Kommentar ${annotation.label} erledigen`, variant: 'accept' }, () => services.annotations.resolveComment(annotation.id));
      } else {
        button(controls, { icon: 'rotate-ccw', ariaLabel: `Kommentar ${annotation.label} wieder öffnen`, variant: 'ghost' }, () => services.annotations.reopenComment(annotation.id));
      }
    } else if (annotation.kind === 'ping') {
      button(controls, { icon: 'radar', ariaLabel: `Ping ${annotation.label} erneut zeigen`, variant: 'ghost' }, () => {
        void services.bridge.reveal({ path: annotation.path, annotationId: annotation.id });
      });
    }
  }

  private reattach(annotation: Annotation): void {
    const view = this.services.notes.viewsFor(annotation.path)[0];
    const editor = view?.editor;
    if (!editor || !editor.somethingSelected()) {
      new Notice(`Öffne „${noteTitle(annotation.path)}“ und markiere die Stelle, an die ${annotation.label} gehört.`);
      return;
    }
    const from = editor.posToOffset(editor.getCursor('from'));
    const to = editor.posToOffset(editor.getCursor('to'));
    this.services.annotations.reattach(annotation.id, editor.getValue(), from, to);
  }
}
