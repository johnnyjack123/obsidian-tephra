import { Component, FileView, ItemView, MarkdownView, Menu, Notice, TFile, TFolder, type WorkspaceLeaf } from 'obsidian';
import type { LiveTurn } from '../agent/AgentRunner';
import { searchModels, splitModelName, summarizeCost } from '../core/models';
import { noteKindOf } from '../core/noteFiles';
import { noteShown, type EditorNoteState } from '../core/noteFollow';
import { MAX_REFERENCES } from '../core/references';
import { groupScope, normalizeFolder, parseDroppedText, revokeNote, shareFolder, shareNote, subfolderOf, unshareFolder } from '../core/folders';
import { newId, scopeEntryFor } from '../core/session';
import { statsByAnswer } from '../core/stats';
import { shorten } from '../core/text';
import { formatCost, formatNumber, formatTokens, t, tCount, type MessageKey } from '../i18n';
import type { OwnedAnnotation } from '../services/AnnotationService';
import { chatDraftKey, newChatDraftKey, type DraftChange } from '../services/DraftStore';
import type { PluginServices } from '../services/PluginServices';
import { effectiveEffort, effortLevels, type ProviderProfile } from '../settings';
import type { Annotation, CallStats, EffortSetting, FolderGrant, PassageReference, ScopeEntry, Session, SessionMode } from '../types';
import { badge, button, formatTime, icon, noteTitle, noticeAccepted, windowOf } from './dom';
import { messageKey, renderChatMarkdown, renderMessage, wireInternalLinks, type MessageRenderContext } from './messageViews';
import { FlashcardPanel } from './FlashcardPanel';
import { ConfirmModal, NotePickerModal } from './modals';
import { ModelPickerModal } from './ModelPicker';
import { describeCommand, displayName, findCommand, matchCommands, parseEffort, parseSlash, type SlashCommand, type SlashCommandId } from './slashCommands';

/** View type id of the chat sidebar. */
export const VIEW_TYPE_CHAT = 'tephra-chat';

type Tab = 'chat' | 'scope' | 'annotations' | 'cards';

interface ModeInfo {
  mode: SessionMode;
  icon: string;
  label: MessageKey;
  description: MessageKey;
}

/** The three working modes, in order of increasing autonomy. */
const MODES: readonly ModeInfo[] = [
  { mode: 'feedback', icon: 'message-square-text', label: 'mode.feedback', description: 'mode.feedback.description' },
  { mode: 'propose', icon: 'git-pull-request-draft', label: 'mode.propose', description: 'mode.propose.description' },
  { mode: 'edit', icon: 'pencil-line', label: 'mode.edit', description: 'mode.edit.description' },
];

const TOOL_LABELS: Record<string, MessageKey> = {
  read_note: 'live.tool.read',
  add_comment: 'live.tool.comment',
  add_ping: 'live.tool.point',
  move_cursor: 'live.tool.point',
  resolve_annotation: 'live.tool.resolve',
  edit_comment: 'live.tool.editComment',
  request_note_access: 'live.tool.access',
  web_search: 'live.tool.search',
  web_fetch: 'live.tool.fetch',
  create_flashcards: 'live.tool.cards',
  list_flashcards: 'live.tool.cardsList',
  calculate: 'live.tool.calc',
};

const EFFORT_LABELS: Record<EffortSetting, MessageKey> = {
  default: 'effort.default',
  none: 'effort.none',
  low: 'effort.low',
  medium: 'effort.medium',
  high: 'effort.high',
  xhigh: 'effort.xhigh',
  max: 'effort.max',
};

const QUICK_PROMPTS: readonly MessageKey[] = ['empty.prompt.feedback', 'empty.prompt.summary', 'empty.prompt.proofread'];

const LIVE_RENDER_INTERVAL = 120;

function modeInfo(mode: SessionMode): ModeInfo {
  return MODES.find((info) => info.mode === mode) ?? MODES[1];
}

/**
 * The chat sidebar. It always shows the session of the note that is
 * currently open (unless pinned, or while a note opened from the chat is
 * shown, which a line below the header points out), lets the user manage
 * what the agent may access, and lists all annotations of the session.
 * Session actions live in slash commands and the composer pills instead of
 * a toolbar. An overview lists the chats of all notes; opening one also
 * opens its note.
 */
export class ChatView extends ItemView {
  private notePath: string | null = null;
  private sessionId: string | null = null;
  private pinned = false;
  /** The note in the editor beside the chat, and a note opened from the chat. */
  private editorNote: EditorNoteState = { shown: null, held: null };
  private tab: Tab = 'chat';
  private draftMode: SessionMode;
  private draftProfileId: string | null = null;
  private draftWeb: boolean;
  private draftEffort: EffortSetting | null = null;
  private draftModel: string | null = null;
  private overview = false;
  private overviewQuery = '';
  private overviewFrame: number | null = null;

  private headerEl!: HTMLElement;
  private tabsEl!: HTMLElement;
  private accessEl!: HTMLElement;
  private overviewEl!: HTMLElement;
  private overviewListEl: HTMLElement | null = null;
  private chatPanel!: HTMLElement;
  private scopePanel!: HTMLElement;
  /** Shared folders whose notes are shown in the access tab. */
  private readonly expandedFolders = new Set<string>();
  private annotationsPanel!: HTMLElement;
  private cardsPanel!: HTMLElement;
  private cards!: FlashcardPanel;
  private messagesEl!: HTMLElement;
  private emptyEl!: HTMLElement;
  private liveEl!: HTMLElement;
  private composerEl!: HTMLElement;
  private slashEl!: HTMLElement;
  private refsEl!: HTMLElement;
  private textarea!: HTMLTextAreaElement;
  /** Key of the draft the message box holds; each chat keeps its own. */
  private draftKey: string | null = null;
  /** The message box was hidden when it was last measured. */
  private unmeasured = false;
  /** The user was told that the draft in the box is too long to outlast a restart. */
  private draftTooLongTold = false;
  /** The command list was opened from the menu over a draft, which a command picked there leaves alone. */
  private slashOverDraft = false;
  /** The box holds only the slash that opened the command list: shown, not stored, and gone when the list closes. */
  private slashPlaceholder = false;
  private pillsEl!: HTMLElement;
  private contextEl!: HTMLElement;
  private sendButton!: HTMLButtonElement;
  private moreButton: HTMLButtonElement | null = null;

  private readonly rendered = new Map<string, { el: HTMLElement | null; key: string }>();
  private renderedSessionId: string | null = null;

  private slashMatches: SlashCommand[] = [];
  private slashIndex = 0;

  private liveComponent: Component | null = null;
  private liveBody: HTMLElement | null = null;
  private liveText = '';
  private liveRenderedAt = 0;
  private liveTimer: number | null = null;
  private liveTicker: number | null = null;

  /**
   * @param leaf - The workspace leaf hosting the view.
   * @param services - Plugin services.
   */
  constructor(leaf: WorkspaceLeaf, private readonly services: PluginServices) {
    super(leaf);
    this.draftMode = services.settings().defaultMode;
    this.draftWeb = services.settings().web.enabledByDefault;
  }

  /** @returns The view type id. */
  getViewType(): string {
    return VIEW_TYPE_CHAT;
  }

  /** @returns The tab title. */
  getDisplayText(): string {
    return t('view.title');
  }

  /** @returns The tab icon. */
  getIcon(): string {
    return 'bot';
  }

  /** Builds the layout and subscribes to plugin events. */
  async onOpen(): Promise<void> {
    const root = this.contentEl;
    root.empty();
    root.addClass('tephra-view');
    // Header and tabs form one card at the top, matching the composer card at the bottom.
    const top = root.createDiv({ cls: 'tephra-top' });
    this.headerEl = top.createDiv({ cls: 'tephra-header' });
    this.tabsEl = top.createDiv({ cls: 'tephra-tabs', attr: { role: 'tablist' } });
    this.accessEl = root.createDiv({ cls: 'tephra-access-notes' });
    this.overviewEl = root.createDiv({ cls: 'tephra-panel tephra-overview is-hidden' });

    this.chatPanel = root.createDiv({ cls: 'tephra-panel tephra-panel--chat', attr: { role: 'tabpanel' } });
    this.emptyEl = this.chatPanel.createDiv({ cls: 'tephra-empty' });
    this.messagesEl = this.chatPanel.createDiv({ cls: 'tephra-messages', attr: { 'aria-live': 'polite' } });
    this.liveEl = this.chatPanel.createDiv({ cls: 'tephra-live is-hidden' });

    this.scopePanel = root.createDiv({ cls: 'tephra-panel tephra-panel--scope is-hidden', attr: { role: 'tabpanel' } });
    this.wireScopeDrop(this.scopePanel);
    this.annotationsPanel = root.createDiv({ cls: 'tephra-panel tephra-panel--annotations is-hidden', attr: { role: 'tabpanel' } });
    this.cardsPanel = root.createDiv({ cls: 'tephra-panel tephra-panel--cards is-hidden', attr: { role: 'tabpanel' } });
    this.cards = new FlashcardPanel(this.cardsPanel, {
      services: this.services,
      component: this,
      notePath: () => this.notePath,
      session: () => this.currentSession(),
      askAgent: (text) => this.setDraft(text, true),
    });
    this.register(() => this.cards.destroy());
    this.composerEl = root.createDiv({ cls: 'tephra-composer' });
    this.buildComposer();
    this.register(this.services.drafts.onChange((change) => this.draftChanged(change)));

    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.syncWithEditor()));
    this.registerEvent(
      this.app.workspace.on('file-open', (file) => {
        // Also a note Obsidian opens inside another view, such as a card on a canvas.
        if (file instanceof TFile && noteKindOf(file.path) !== null) {
          this.editorNoteShown(file.path);
        }
      }),
    );
    // A note that opens in a tab that is not the active one, for example while the chat has the focus, only changes the layout.
    this.registerEvent(this.app.workspace.on('layout-change', () => this.syncWithEditor()));
    this.registerEvent(
      this.services.bridge.onNavigate((path) => {
        this.editorNote = { ...this.editorNote, held: path };
      }),
    );
    this.registerEvent(this.services.bridge.onNavigated(() => this.syncWithEditor()));
    // A tab brought to the front without becoming active raises no event at all: look again before the user acts in the chat.
    this.registerDomEvent(this.contentEl, 'focusin', () => this.syncWithEditor());
    this.registerEvent(
      this.app.vault.on('rename', (file, oldPath) => {
        if (oldPath === this.notePath) {
          this.notePath = file.path;
          // The message box follows through the draft store's rename announcement (see DraftStore.rename).
          this.renderHeader();
          // A chat without messages names its note.
          if (!this.emptyEl.hasClass('is-hidden')) {
            this.renderEmptyState();
          }
        }
      }),
    );
    this.registerEvent(
      this.services.sessions.onSessionChanged((session) => {
        if (session.id === this.sessionId) {
          this.renderSessionParts();
        } else if (this.notePath && session.originPath !== this.notePath) {
          this.renderAccessNotes();
          // Its name, or what it left in this note, may have changed.
          if (session.annotations.some((annotation) => annotation.path === this.notePath)) {
            this.renderAnnotationParts();
          }
        }
        this.scheduleOverview();
      }),
    );
    this.registerEvent(
      this.services.sessions.onSessionsChanged(() => {
        if (this.sessionId && !this.services.sessions.get(this.sessionId)) {
          this.sessionId = this.notePath ? this.services.sessions.forNote(this.notePath)[0]?.id ?? null : null;
          this.renderAll();
        } else {
          this.renderHeader();
          this.renderAccessNotes();
          // A deleted chat takes what it left in this note along.
          this.renderAnnotationParts();
        }
        this.scheduleOverview();
      }),
    );
    this.registerEvent(this.services.references.onChanged(() => this.renderReferences()));
    this.registerEvent(
      this.services.annotations.onChanged(() => {
        this.renderAnnotationParts();
        this.renderMessages();
      }),
    );
    this.registerEvent(this.services.annotations.onMeta(() => this.renderAnnotationParts()));
    this.registerEvent(
      this.services.flashcards.onChanged((path) => {
        if (path === this.notePath) {
          this.renderTabs();
          if (this.tab === 'cards') {
            this.cards.onDeckChanged(path);
          }
        }
      }),
    );
    this.registerEvent(
      this.services.runner.onRunningChanged((sessionId) => {
        if (sessionId === this.sessionId) {
          this.renderComposerState();
          this.renderMessages();
          this.renderLive();
        } else {
          this.renderAccessNotes();
        }
        this.scheduleOverview();
      }),
    );
    this.registerEvent(
      this.services.runner.onLive((sessionId) => {
        if (sessionId === this.sessionId) {
          this.renderLive();
        }
      }),
    );
    this.registerEvent(this.services.runner.onContextInfo(() => this.renderContextMeter()));
    this.registerEvent(this.services.models.onChanged(() => this.renderPills()));
    this.register(() => this.stopLiveTimers());
    this.watchStatusBar();

    const shown = this.visibleNotePath();
    this.editorNote = { shown, held: null };
    if (shown) {
      this.followNote(shown);
    } else {
      this.renderAll();
    }
  }

  /** Measures the message box again once it has a size, e.g. when a collapsed sidebar opens. */
  onResize(): void {
    if (this.textarea && !this.overview && this.tab === 'chat') {
      this.autosize();
    }
  }

  /** Clears the view. */
  async onClose(): Promise<void> {
    this.stopLiveTimers();
    if (this.overviewFrame !== null) {
      window.cancelAnimationFrame(this.overviewFrame);
      this.overviewFrame = null;
    }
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
    this.tab = 'chat';
    this.overview = false;
    this.renderAll();
  }

  /**
   * Starts a fresh session on the next message, for the note in the editor:
   * also when the chat showed another note, for example one opened from the
   * chat. A pinned chat starts it for its own note.
   */
  startNewSession(): void {
    const target = (this.pinned ? null : this.editorNote.shown) ?? this.notePath;
    if (!target) {
      new Notice(t('notice.openNoteFirst'));
      return;
    }
    const current = this.currentSession();
    this.draftMode = current?.mode ?? this.services.settings().defaultMode;
    this.draftProfileId = current?.profileId ?? null;
    this.draftWeb = current?.web ?? this.services.settings().web.enabledByDefault;
    this.draftEffort = current?.effort ?? null;
    this.draftModel = current?.model ?? null;
    this.notePath = target;
    this.editorNote = { ...this.editorNote, held: null };
    this.sessionId = null;
    this.tab = 'chat';
    this.overview = false;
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
    this.switchTab('chat');
    // An open command list would take the next Enter; closing it also drops a slash that only opened it.
    this.hideSlash();
    this.setComposerText(append && this.textarea.value ? `${this.textarea.value}\n${text}` : text);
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
      new Notice(t('notice.tooManyRefs', { max: MAX_REFERENCES }));
    }
    this.switchTab('chat');
    this.renderReferences();
    this.focusComposer();
  }

  /** Focuses the message box and moves the caret to the end. */
  focusComposer(): void {
    this.textarea.focus();
    const end = this.textarea.value.length;
    this.textarea.setSelectionRange(end, end);
  }

  /**
   * The note the user sees in the editor: the active one, or, while the chat
   * or another side view has the focus, the one last used in the main area.
   * A canvas or base counts as a note too.
   */
  private visibleNotePath(): string | null {
    const workspace = this.app.workspace;
    const active = workspace.getActiveViewOfType(MarkdownView);
    if (active?.file) {
      return active.file.path;
    }
    // An editor inside another view, such as a card on a canvas.
    const embedded = workspace.activeEditor?.file;
    if (embedded && noteKindOf(embedded.path) !== null) {
      return embedded.path;
    }
    const shownFile = workspace.getActiveViewOfType(FileView)?.file;
    if (shownFile && noteKindOf(shownFile.path) !== null) {
      return shownFile.path;
    }
    const recent = workspace.getMostRecentLeaf();
    const recentFile = recent?.view instanceof FileView ? recent.view.file : null;
    return recentFile && noteKindOf(recentFile.path) !== null ? recentFile.path : null;
  }

  private syncWithEditor(): void {
    this.editorNoteShown(this.visibleNotePath());
  }

  /** Moves the chat along when the note in the editor changed, and updates the line that points out another note. */
  private editorNoteShown(path: string | null): void {
    const previous = this.editorNote.shown;
    const { state, follow } = noteShown(this.editorNote, path, this.pinned);
    this.editorNote = state;
    if (follow) {
      this.followNote(follow);
    }
    if (state.shown !== previous) {
      this.renderAccessNotes();
    }
  }

  /** Shows the chat of the note in the editor; a pinned chat is unpinned for it. */
  private followEditorNote(): void {
    const shown = this.editorNote.shown;
    if (!shown) {
      return;
    }
    this.editorNote = { shown, held: null };
    if (this.pinned) {
      this.pinned = false;
      new Notice(t('notice.unpinned'));
    }
    this.followNote(shown);
    this.renderHeader();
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
    this.renderTabs();
    this.renderAccessNotes();
    this.showPanel();
    this.renderOverview();
    this.renderMessages(true);
    this.renderLive();
    this.renderPanelContent();
    this.renderComposerState();
  }

  private renderSessionParts(): void {
    this.renderReferences();
    this.renderHeader();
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

  // ---------------------------------------------------------------- header

  private renderHeader(): void {
    const header = this.headerEl;
    header.empty();
    if (this.overview) {
      button(header, { icon: 'arrow-left', ariaLabel: t('overview.back'), variant: 'ghost', cls: 'tephra-header__nav' }, () => this.closeOverview());
      const text = header.createDiv({ cls: 'tephra-header__text' });
      text.createDiv({ cls: 'tephra-header__note', text: t('overview.title') });
      text.createDiv({ cls: 'tephra-header__session', text: t('overview.count', { count: this.services.sessions.all().length }) });
      return;
    }
    const session = this.currentSession();
    button(header, { icon: 'messages-square', ariaLabel: t('header.allChats'), variant: 'ghost', cls: 'tephra-header__nav' }, () => this.openOverview());
    const text = header.createDiv({ cls: 'tephra-header__text' });
    const noteLine = text.createDiv({ cls: 'tephra-header__note' });
    noteLine.createSpan({ cls: 'tephra-header__note-text', text: this.notePath ? noteTitle(this.notePath) : t('header.noNote') });
    if (this.pinned) {
      const pin = noteLine.createEl('button', { cls: 'tephra-header__pin', attr: { type: 'button', 'aria-label': t('header.unpin') } });
      icon(pin, 'pin');
      pin.addEventListener('click', () => this.togglePin());
    }
    text.createDiv({ cls: 'tephra-header__session', text: session ? session.title : this.notePath ? t('header.newChat') : '' });

    const actions = header.createDiv({ cls: 'tephra-header__actions' });
    button(actions, { icon: 'square-pen', ariaLabel: t('header.new'), variant: 'ghost', disabled: !this.notePath }, () => this.startNewSession());
    this.moreButton = button(actions, { icon: 'ellipsis', ariaLabel: t('header.more'), variant: 'ghost' }, (event) => this.openMoreMenu(event));
  }

  private togglePin(): void {
    this.pinned = !this.pinned;
    if (!this.pinned) {
      const shown = this.visibleNotePath();
      this.editorNote = { shown, held: null };
      if (shown) {
        this.followNote(shown);
      }
    }
    this.renderHeader();
    new Notice(this.pinned ? t('notice.pinned') : t('notice.unpinned'));
  }

  private openMoreMenu(event?: MouseEvent): void {
    const menu = new Menu();
    const current = this.currentSession();
    menu.addItem((item) => item.setTitle(t('menu.allChats')).setIcon('messages-square').onClick(() => this.openOverview()));
    if (this.notePath) {
      const sessions = this.services.sessions.forNote(this.notePath);
      menu.addSeparator();
      menu.addItem((item) => item.setTitle(t('menu.sessions')).setIcon('history').setDisabled(true));
      if (sessions.length === 0) {
        menu.addItem((item) => item.setTitle(t('menu.noSessions')).setDisabled(true));
      }
      for (const session of sessions.slice(0, 12)) {
        menu.addItem((item) =>
          item
            .setTitle(session.title)
            .setIcon(session.id === this.sessionId ? 'check' : 'message-circle')
            .onClick(() => {
              void this.openChat(session.id);
            }),
        );
      }
    }
    menu.addSeparator();
    menu.addItem((item) => item.setTitle(this.pinned ? t('menu.unpin') : t('menu.pin')).setIcon(this.pinned ? 'pin-off' : 'pin').onClick(() => this.togglePin()));
    menu.addItem((item) => item.setTitle(t('menu.share')).setIcon('file-plus-2').setDisabled(!this.notePath).onClick(() => this.pickNoteToShare()));
    menu.addItem((item) => item.setTitle(t('menu.commands')).setIcon('slash').onClick(() => this.openSlashHelp()));
    menu.addItem((item) => item.setTitle(t('menu.settings')).setIcon('settings').onClick(() => this.services.openSettings()));
    if (current) {
      menu.addSeparator();
      menu.addItem((item) => item.setTitle(t('menu.delete')).setIcon('trash-2').setWarning(true).onClick(() => this.confirmDelete(current)));
    }
    this.showMenu(menu, event, this.moreButton);
  }

  private showMenu(menu: Menu, event: MouseEvent | undefined, anchor: HTMLElement | null): void {
    if (event && event.detail > 0) {
      menu.showAtMouseEvent(event);
      return;
    }
    const rect = (anchor ?? this.textarea).getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
  }

  private confirmDelete(session: Session): void {
    new ConfirmModal(this.app, t('delete.title'), t('delete.text'), t('delete.confirm'), () => {
      this.services.runner.stop(session.id);
      void this.services.sessions.delete(session.id).then(() => this.services.bridge.refreshAll());
    }).open();
  }

  // ------------------------------------------------------------------ tabs

  private renderTabs(): void {
    const tabs = this.tabsEl;
    tabs.empty();
    const session = this.currentSession();
    const counts: Record<Tab, number> = {
      chat: 0,
      scope: session?.scope.length ?? 0,
      annotations: (session ? session.annotations.filter((a) => this.needsAttention(a)).length : 0) + this.fromOtherChats().length,
      cards: this.notePath ? this.services.flashcards.stats(this.notePath).sets : 0,
    };
    const entries: Array<{ tab: Tab; label: MessageKey; icon: string }> = [
      { tab: 'chat', label: 'tab.chat', icon: 'message-circle' },
      { tab: 'scope', label: 'tab.scope', icon: 'shield' },
      { tab: 'annotations', label: 'tab.annotations', icon: 'list-checks' },
      { tab: 'cards', label: 'tab.cards', icon: 'layers' },
    ];
    for (const entry of entries) {
      const selected = entry.tab === this.tab;
      const label = t(entry.label);
      // The label may be hidden in narrow sidebars, so the tab also carries it as its name and tooltip.
      const el = tabs.createEl('button', { cls: `tephra-tab${selected ? ' is-selected' : ''}`, attr: { type: 'button', role: 'tab', 'aria-selected': String(selected), 'aria-label': label, title: label } });
      icon(el, entry.icon);
      el.createSpan({ cls: 'tephra-tab__label', text: label });
      if (counts[entry.tab] > 0) {
        badge(el, String(counts[entry.tab]), entry.tab === 'annotations' || entry.tab === 'cards' ? 'agent' : 'neutral');
      }
      el.addEventListener('click', () => this.switchTab(entry.tab));
    }
  }

  private switchTab(tab: Tab): void {
    if (this.tab === tab) {
      return;
    }
    this.tab = tab;
    this.renderTabs();
    this.showPanel();
    this.renderPanelContent();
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

  /**
   * What the chats of other notes left on this chat's note and still needs a
   * decision, oldest first. Listed here too: another plugin's view of the
   * note, such as a Kanban board, shows none of it.
   */
  private fromOtherChats(): OwnedAnnotation[] {
    const path = this.notePath;
    if (!path) {
      return [];
    }
    return this.services.annotations
      .forPath(path)
      .filter((owned) => owned.session.originPath !== path && this.needsAttention(owned.annotation))
      .sort((a, b) => a.annotation.createdAt - b.annotation.createdAt);
  }

  private showPanel(): void {
    const overview = this.overview;
    this.tabsEl.toggleClass('is-hidden', overview);
    this.accessEl.toggleClass('is-hidden', overview);
    this.overviewEl.toggleClass('is-hidden', !overview);
    this.chatPanel.toggleClass('is-hidden', overview || this.tab !== 'chat');
    this.scopePanel.toggleClass('is-hidden', overview || this.tab !== 'scope');
    this.annotationsPanel.toggleClass('is-hidden', overview || this.tab !== 'annotations');
    this.cardsPanel.toggleClass('is-hidden', overview || this.tab !== 'cards');
    this.composerEl.toggleClass('is-hidden', overview || this.tab !== 'chat');
    // A draft put into the hidden box could not be measured.
    if (!overview && this.tab === 'chat') {
      this.autosize();
    }
  }

  private renderPanelContent(): void {
    if (this.tab === 'scope') {
      this.renderScopePanel();
    } else if (this.tab === 'annotations') {
      this.renderAnnotationsPanel();
    } else if (this.tab === 'cards') {
      this.cards.render();
    }
  }

  /**
   * Compact lines under the header when this note is also shared with chats
   * of other notes, with buttons to open that chat or revoke its access.
   * This is the only place the plugin shows it; the note itself stays clean.
   */
  private renderAccessNotes(): void {
    const container = this.accessEl;
    container.empty();
    if (!this.notePath || this.overview) {
      return;
    }
    const path = this.notePath;
    const shown = this.editorNote.shown;
    if (shown && shown !== path) {
      // The chat stays on its note while one opened from it is shown, or while it is pinned: this line says so.
      const title = noteTitle(shown);
      const row = container.createDiv({ cls: 'tephra-access-note tephra-access-note--editor', attr: { role: 'status' } });
      icon(row, 'file-text', 'tephra-access-note__icon');
      const text = row.createDiv({ cls: 'tephra-access-note__text', attr: { title: `${t('editorNote.other')}${title}` } });
      text.appendText(t('editorNote.other'));
      text.createEl('strong', { text: title });
      button(row, { icon: 'arrow-right-left', ariaLabel: t('editorNote.switch', { title }), variant: 'ghost', cls: 'tephra-btn--small' }, () => this.followEditorNote());
    }
    if (this.services.settings().alwaysShared.includes(path)) {
      // Shared with every chat in the settings: one line instead of one per chat.
      const row = container.createDiv({ cls: 'tephra-access-note', attr: { role: 'status' } });
      icon(row, 'pin', 'tephra-access-note__icon');
      row.createDiv({ cls: 'tephra-access-note__text', text: t('access.note.always'), attr: { title: t('access.note.always') } });
      button(row, { icon: 'settings', ariaLabel: t('access.note.alwaysSettings'), variant: 'ghost', cls: 'tephra-btn--small' }, () => this.services.openSettings());
    }
    for (const session of this.services.sessions.foreignAccess(path).slice(0, 3)) {
      const entry = scopeEntryFor(session, path);
      const running = this.services.runner.isRunning(session.id);
      const origin = noteTitle(session.originPath);
      const row = container.createDiv({ cls: `tephra-access-note${running ? ' is-running' : ''}`, attr: { role: 'status' } });
      icon(row, running ? 'bot' : 'shield-check', 'tephra-access-note__icon');
      const prefix = running ? t('access.note.running') : t('access.note.shared');
      const via = entry?.source === 'link-request' ? t('access.note.viaLink') : entry?.source === 'folder' ? t('access.note.viaFolder', { folder: entry.folder || '/' }) : t('access.note.viaUser');
      const text = row.createDiv({ cls: 'tephra-access-note__text', attr: { title: `${prefix}${origin} (${via})` } });
      text.appendText(prefix);
      text.createEl('strong', { text: origin });
      button(row, { icon: 'arrow-up-right', ariaLabel: t('access.note.open', { title: origin }), variant: 'ghost', cls: 'tephra-btn--small' }, () => {
        void this.openChat(session.id);
      });
      button(row, { icon: 'shield-off', ariaLabel: t('access.note.revoke', { title: origin }), variant: 'ghost', cls: 'tephra-btn--small' }, () => {
        if (revokeNote(session, path)) {
          this.pushEvent(session, t('event.revoked', { title: noteTitle(path) }), 'info');
          this.services.bridge.refreshAll();
        }
      });
    }
  }

  // -------------------------------------------------------------- overview

  private openOverview(): void {
    this.overview = true;
    this.overviewQuery = '';
    this.renderHeader();
    this.renderAccessNotes();
    this.showPanel();
    this.renderOverview();
    this.overviewEl.querySelector<HTMLInputElement>('.tephra-search__input')?.focus();
  }

  private closeOverview(): void {
    if (this.overview) {
      this.overview = false;
      this.renderAll();
    }
  }

  /** Redraws the overview list at most once per frame while chats change. */
  private scheduleOverview(): void {
    if (!this.overview || this.overviewFrame !== null) {
      return;
    }
    this.overviewFrame = window.requestAnimationFrame(() => {
      this.overviewFrame = null;
      this.renderOverviewList();
    });
  }

  private renderOverview(): void {
    const panel = this.overviewEl;
    panel.empty();
    this.overviewListEl = null;
    if (!this.overview) {
      return;
    }
    const search = panel.createDiv({ cls: 'tephra-search' });
    icon(search, 'search', 'tephra-search__icon');
    const input = search.createEl('input', { cls: 'tephra-search__input', attr: { type: 'search', placeholder: t('overview.search'), 'aria-label': t('overview.search') } });
    input.value = this.overviewQuery;
    input.addEventListener('input', () => {
      this.overviewQuery = input.value;
      this.renderOverviewList();
    });
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') {
        return;
      }
      event.preventDefault();
      if (input.value) {
        input.value = '';
        this.overviewQuery = '';
        this.renderOverviewList();
      } else {
        this.closeOverview();
      }
    });
    this.overviewListEl = panel.createDiv({ cls: 'tephra-overview__list', attr: { role: 'list' } });
    this.renderOverviewList();
  }

  private renderOverviewList(): void {
    const list = this.overviewListEl;
    if (!list) {
      return;
    }
    list.empty();
    const query = this.overviewQuery.trim().toLowerCase();
    const sessions = this.services.sessions
      .all()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .filter((session) => !query || `${noteTitle(session.originPath)} ${session.title} ${firstQuestion(session)}`.toLowerCase().includes(query));
    if (sessions.length === 0) {
      list.createDiv({ cls: 'tephra-list__empty', text: query ? t('overview.noMatch') : t('overview.empty') });
      return;
    }
    let group = '';
    for (const session of sessions) {
      const label = dayGroup(session.updatedAt);
      if (label !== group) {
        group = label;
        list.createDiv({ cls: 'tephra-overview__group', text: label });
      }
      this.renderChatItem(list, session);
    }
  }

  private renderChatItem(list: HTMLElement, session: Session): void {
    const current = session.id === this.sessionId;
    const running = this.services.runner.isRunning(session.id);
    const exists = !!this.services.notes.getFile(session.originPath);
    const item = list.createEl('button', { cls: `tephra-chat-item${current ? ' is-current' : ''}${exists ? '' : ' is-missing'}`, attr: { type: 'button', role: 'listitem' } });
    if (current) {
      item.setAttr('aria-current', 'true');
    }
    const top = item.createDiv({ cls: 'tephra-chat-item__top' });
    icon(top, running ? 'bot' : 'file-text', `tephra-chat-item__icon${running ? ' is-running' : ''}`);
    top.createSpan({ cls: 'tephra-chat-item__note', text: noteTitle(session.originPath) });
    top.createSpan({ cls: 'tephra-chat-item__time', text: formatTime(session.updatedAt) });
    item.createDiv({ cls: 'tephra-chat-item__preview', text: firstQuestion(session) || t('overview.noMessages') });
    const meta = item.createDiv({ cls: 'tephra-chat-item__meta' });
    const part = (iconName: string, text: string): void => {
      const span = meta.createSpan({ cls: 'tephra-chat-item__part' });
      icon(span, iconName);
      span.createSpan({ text });
    };
    const mode = modeInfo(session.mode);
    part(mode.icon, t(mode.label));
    part('message-circle', formatNumber(session.messages.filter((m) => m.role === 'user').length));
    const cost = summarizeCost(callStats(session));
    if (cost.priced > 0) {
      part('coins', `${cost.estimated ? '~' : ''}${formatCost(cost.total)}`);
    }
    if (running) {
      part('loader', t('overview.running'));
    }
    if (!exists) {
      part('file-x', t('overview.noteMissing'));
    }
    item.addEventListener('click', () => {
      void this.openChat(session.id);
    });
    item.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      const menu = new Menu();
      menu.addItem((entry) =>
        entry
          .setTitle(t('overview.open'))
          .setIcon('arrow-up-right')
          .onClick(() => {
            void this.openChat(session.id);
          }),
      );
      menu.addItem((entry) => entry.setTitle(t('menu.delete')).setIcon('trash-2').setWarning(true).onClick(() => this.confirmDelete(session)));
      menu.showAtMouseEvent(event);
    });
  }

  /** Shows a chat and opens its note, so the chat and the note it is about are side by side. */
  private async openChat(id: string): Promise<void> {
    const session = this.services.sessions.get(id);
    if (!session) {
      return;
    }
    this.showSession(id);
    await this.revealNote(session.originPath);
  }

  /** Brings a note to the front: its open tab if there is one, otherwise it opens in the current tab. */
  private async revealNote(path: string): Promise<void> {
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) {
      return;
    }
    const open = this.services.notes.leafFor(path);
    if (open) {
      await this.app.workspace.revealLeaf(open);
    } else {
      await this.app.workspace.getLeaf(false).openFile(file);
    }
    // Bringing an open tab to the front does not tell Obsidian's events which note is shown now.
    this.syncWithEditor();
  }

  // ------------------------------------------------------------ status bar

  /**
   * Keeps the view clear of Obsidian's status bar, which floats over the
   * bottom right corner of the window on desktop and would otherwise cover
   * the message box when the chat sits in the right sidebar.
   */
  private watchStatusBar(): void {
    const update = (): void => this.updateBottomInset();
    const observer = new ResizeObserver(update);
    observer.observe(this.contentEl);
    const bar = this.statusBar();
    if (bar) {
      observer.observe(bar);
    }
    this.register(() => observer.disconnect());
    this.registerEvent(this.app.workspace.on('layout-change', update));
    this.registerEvent(this.app.workspace.on('resize', update));
    this.registerEvent(this.app.workspace.on('css-change', update));
    window.requestAnimationFrame(update);
  }

  private statusBar(): HTMLElement | null {
    return this.contentEl.doc.querySelector<HTMLElement>('.status-bar');
  }

  private updateBottomInset(): void {
    const bar = this.statusBar();
    let inset = 0;
    // Not isShown(): it checks offsetParent, which is always null for the bar because it is position: fixed.
    if (bar && bar.win.getComputedStyle(bar).visibility !== 'hidden') {
      const barRect = bar.getBoundingClientRect();
      const viewRect = this.contentEl.getBoundingClientRect();
      const overlaps = barRect.width > 0 && barRect.height > 0 && barRect.left < viewRect.right && barRect.right > viewRect.left && barRect.top < viewRect.bottom && barRect.bottom > viewRect.top;
      if (overlaps) {
        inset = Math.ceil(viewRect.bottom - barRect.top);
      }
    }
    this.contentEl.setCssProps({ '--tephra-bottom-inset': `${inset}px` });
  }

  // -------------------------------------------------------------- messages

  private renderMessages(forceScroll = false): void {
    const session = this.currentSession();
    if (this.renderedSessionId !== (session?.id ?? null)) {
      this.messagesEl.empty();
      this.rendered.clear();
      this.renderedSessionId = session?.id ?? null;
      forceScroll = true;
    }

    const hasMessages = !!session && session.messages.length > 0;
    this.emptyEl.toggleClass('is-hidden', hasMessages);
    if (!hasMessages) {
      this.renderEmptyState();
      this.messagesEl.empty();
      this.rendered.clear();
      return;
    }

    const nearBottom = this.isNearBottom();
    const ctx: MessageRenderContext = { services: this.services, session, component: this, stats: statsByAnswer(session.messages), openCards: () => this.switchTab('cards') };
    const seen = new Set<string>();
    let previous: HTMLElement | null = null;

    for (const message of session.messages) {
      seen.add(message.id);
      const key = messageKey(ctx, message);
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
      this.scrollToBottom();
    }
  }

  private isNearBottom(): boolean {
    const scroller = this.chatPanel;
    return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120;
  }

  private scrollToBottom(): void {
    window.requestAnimationFrame(() => {
      this.chatPanel.scrollTop = this.chatPanel.scrollHeight;
    });
  }

  private renderEmptyState(): void {
    const el = this.emptyEl;
    el.empty();
    const art = el.createDiv({ cls: 'tephra-empty__art' });
    icon(art, this.notePath ? 'sparkles' : 'file-question', 'tephra-empty__icon');
    if (!this.notePath) {
      el.createDiv({ cls: 'tephra-empty__title', text: t('empty.noNote.title') });
      el.createDiv({ cls: 'tephra-empty__text', text: t('empty.noNote.text') });
      return;
    }
    el.createDiv({ cls: 'tephra-empty__title', text: t('empty.title', { title: noteTitle(this.notePath) }) });
    // A note shared with every chat needs no question on the first message.
    const always = this.services.settings().alwaysShared.includes(this.notePath);
    el.createDiv({ cls: 'tephra-empty__text', text: t(always ? 'empty.textAlways' : 'empty.text') });
    const prompts = el.createDiv({ cls: 'tephra-empty__prompts' });
    const markdown = noteKindOf(this.notePath) === 'markdown';
    for (const key of QUICK_PROMPTS.filter((prompt) => markdown || prompt !== 'empty.prompt.proofread')) {
      const chip = prompts.createEl('button', { cls: 'tephra-prompt-chip', attr: { type: 'button' } });
      chip.setText(t(key));
      chip.addEventListener('click', () => this.setDraft(t(key), true));
    }
    el.createDiv({ cls: 'tephra-empty__hint', text: t('empty.hint') });
  }

  // ------------------------------------------------------------------ live

  private stopLiveTimers(): void {
    if (this.liveTimer !== null) {
      window.clearTimeout(this.liveTimer);
      this.liveTimer = null;
    }
    if (this.liveTicker !== null) {
      window.clearInterval(this.liveTicker);
      this.liveTicker = null;
    }
  }

  private dropLiveMarkdown(): void {
    if (this.liveComponent) {
      this.removeChild(this.liveComponent);
      this.liveComponent = null;
    }
    this.liveBody = null;
    this.liveText = '';
  }

  private clearLive(): void {
    this.stopLiveTimers();
    this.dropLiveMarkdown();
    this.liveEl.empty();
    this.liveEl.addClass('is-hidden');
  }

  /** Shows what the agent is doing right now: streamed text, current tool or a waiting indicator. */
  private renderLive(): void {
    const session = this.currentSession();
    const live = session ? this.services.runner.liveTurn(session.id) : undefined;
    const running = !!session && this.services.runner.isRunning(session.id);
    if (!session || (!live && !running)) {
      this.clearLive();
      return;
    }
    const nearBottom = this.isNearBottom();
    this.liveEl.removeClass('is-hidden');
    const turn: LiveTurn = live ?? { phase: 'waiting', text: '', tool: null, research: [], callStartedAt: Date.now() };

    if (turn.text.trim()) {
      if (!this.liveBody) {
        this.liveEl.empty();
        const msg = this.liveEl.createDiv({ cls: 'tephra-msg tephra-msg--assistant is-streaming' });
        const header = msg.createDiv({ cls: 'tephra-msg__header' });
        icon(header, 'bot', 'tephra-msg__avatar');
        header.createSpan({ cls: 'tephra-msg__author', text: this.services.settings().agentName || t('common.agent') });
        this.liveBody = msg.createDiv({ cls: 'tephra-msg__body markdown-rendered' });
        wireInternalLinks({ services: this.services, session }, this.liveBody);
        msg.createDiv({ cls: 'tephra-live__status' });
      }
      this.updateLiveStatus(session, turn);
      this.scheduleLiveMarkdown(session, turn.text);
    } else {
      this.dropLiveMarkdown();
      this.liveEl.empty();
      const indicator = this.liveEl.createDiv({ cls: 'tephra-typing', attr: { role: 'status' } });
      const dots = indicator.createSpan({ cls: 'tephra-typing__dots', attr: { 'aria-hidden': 'true' } });
      dots.createSpan();
      dots.createSpan();
      dots.createSpan();
      indicator.createSpan({ cls: 'tephra-typing__text', text: this.phaseLabel(session, turn) });
      indicator.createSpan({ cls: 'tephra-typing__time' });
      if (turn.research.length > 0) {
        const research = this.liveEl.createDiv({ cls: 'tephra-live__research' });
        for (const item of turn.research.slice(-4)) {
          const row = research.createDiv({ cls: 'tephra-live__research-item' });
          icon(row, item.kind === 'search' ? 'search' : 'globe');
          row.createSpan({ text: item.kind === 'search' ? t('common.quoted', { text: item.query ?? '' }) : shorten(item.results[0]?.title ?? item.url ?? '', 60) });
        }
      }
      this.updateElapsed(turn);
      this.ensureTicker();
    }
    if (nearBottom) {
      this.scrollToBottom();
    }
  }

  private phaseLabel(session: Session, turn: LiveTurn): string {
    switch (turn.phase) {
      case 'thinking':
        return t('live.thinking');
      case 'writing':
        return t('live.writing');
      case 'researching':
        return t('live.researching');
      case 'compacting':
        return t('live.compacting');
      case 'tool': {
        if (turn.tool === 'edit_note') {
          return session.mode === 'propose' ? t('live.tool.suggest') : session.mode === 'edit' ? t('live.tool.edit') : t('live.working');
        }
        const key = turn.tool ? TOOL_LABELS[turn.tool] : undefined;
        return key ? t(key) : t('live.working');
      }
      default:
        return t('live.waiting');
    }
  }

  private updateElapsed(turn: LiveTurn): void {
    const timeEl = this.liveEl.querySelector('.tephra-typing__time');
    if (!timeEl) {
      return;
    }
    const seconds = Math.floor((Date.now() - turn.callStartedAt) / 1000);
    timeEl.textContent = turn.phase === 'waiting' && seconds >= 2 ? t('live.seconds', { seconds }) : '';
  }

  private ensureTicker(): void {
    if (this.liveTicker !== null) {
      return;
    }
    this.liveTicker = window.setInterval(() => {
      const session = this.currentSession();
      const live = session ? this.services.runner.liveTurn(session.id) : undefined;
      if (!live) {
        if (this.liveTicker !== null) {
          window.clearInterval(this.liveTicker);
          this.liveTicker = null;
        }
        return;
      }
      this.updateElapsed(live);
    }, 1000);
  }

  private updateLiveStatus(session: Session, turn: LiveTurn): void {
    const status = this.liveEl.querySelector('.tephra-live__status');
    if (status) {
      status.textContent = turn.phase === 'writing' ? '' : this.phaseLabel(session, turn);
    }
  }

  private scheduleLiveMarkdown(session: Session, text: string): void {
    this.liveText = text;
    if (this.liveTimer !== null) {
      return;
    }
    const wait = Math.max(0, LIVE_RENDER_INTERVAL - (Date.now() - this.liveRenderedAt));
    this.liveTimer = window.setTimeout(() => {
      this.liveTimer = null;
      void this.renderLiveMarkdown(session);
    }, wait);
  }

  private async renderLiveMarkdown(session: Session): Promise<void> {
    const body = this.liveBody;
    if (!body || session.id !== this.sessionId) {
      return;
    }
    this.liveRenderedAt = Date.now();
    const component = new Component();
    this.addChild(component);
    const next = createDiv();
    await renderChatMarkdown({ services: this.services, session }, this.liveText, next, component);
    if (this.liveBody !== body) {
      this.removeChild(component);
      return;
    }
    const nearBottom = this.isNearBottom();
    body.replaceChildren(...Array.from(next.childNodes));
    body.createSpan({ cls: 'tephra-live__caret', attr: { 'aria-hidden': 'true' } });
    if (this.liveComponent) {
      this.removeChild(this.liveComponent);
    }
    this.liveComponent = component;
    if (nearBottom) {
      this.scrollToBottom();
    }
  }

  // -------------------------------------------------------------- composer

  private buildComposer(): void {
    const composer = this.composerEl;
    this.slashEl = composer.createDiv({ cls: 'tephra-slash is-hidden', attr: { role: 'listbox', id: `tephra-slash-${newId('l')}`, 'aria-label': t('slash.aria') } });
    const card = composer.createDiv({ cls: 'tephra-composer__card' });
    this.refsEl = card.createDiv({ cls: 'tephra-composer__refs is-hidden', attr: { role: 'list', 'aria-label': t('composer.refs.aria') } });
    this.textarea = card.createEl('textarea', {
      cls: 'tephra-composer__input',
      attr: { rows: '1', 'aria-label': t('composer.aria'), 'aria-autocomplete': 'list', 'aria-controls': this.slashEl.id },
    });
    this.textarea.addEventListener('input', () => {
      this.autosize();
      this.updateSlash();
      this.storeDraft();
    });
    this.textarea.addEventListener('keydown', (event) => this.onComposerKey(event));
    // A draft shown while the view was hidden had no height to measure.
    this.textarea.addEventListener('focus', () => {
      if (this.unmeasured) {
        this.autosize();
      }
    });
    this.textarea.addEventListener('blur', () => {
      window.setTimeout(() => this.hideSlash(), 150);
      this.services.drafts.flush();
    });

    const bar = card.createDiv({ cls: 'tephra-composer__bar' });
    this.pillsEl = bar.createDiv({ cls: 'tephra-composer__pills' });
    bar.createDiv({ cls: 'tephra-composer__spacer' });
    this.contextEl = bar.createDiv({ cls: 'tephra-context is-hidden' });
    this.sendButton = button(bar, { icon: 'arrow-up', ariaLabel: t('composer.send'), variant: 'primary', cls: 'tephra-composer__send' }, () => {
      const session = this.currentSession();
      if (session && this.services.runner.isRunning(session.id)) {
        this.services.runner.stop(session.id);
      } else {
        void this.send();
      }
    });
  }

  private autosize(): void {
    this.textarea.setCssProps({ '--tephra-input-height': 'auto' });
    const height = this.textarea.scrollHeight;
    // A hidden view measures nothing; it is measured again when it is shown, resized or focused.
    this.unmeasured = height === 0;
    this.textarea.setCssProps({ '--tephra-input-height': height > 0 ? `${Math.min(height, 240)}px` : 'auto' });
  }

  /** The draft the message box should hold: the chat's own, or that of the new chat of the note. */
  private currentDraftKey(): string | null {
    if (this.sessionId) {
      return chatDraftKey(this.sessionId);
    }
    return this.notePath ? newChatDraftKey(this.notePath) : null;
  }

  /** Puts the draft of the chat now shown into the message box, when the box held another chat's. */
  private showDraft(): void {
    const key = this.currentDraftKey();
    if (key === this.draftKey) {
      return;
    }
    this.draftKey = key;
    this.slashPlaceholder = false;
    this.textarea.value = key ? this.services.drafts.get(key) : '';
    this.autosize();
    this.hideSlash();
  }

  private storeDraft(): void {
    if (!this.draftKey) {
      return;
    }
    const kept = this.services.drafts.set(this.draftKey, this.textarea.value);
    // Told once each time a draft grows past the limit, not at every keystroke.
    if (!kept && !this.draftTooLongTold) {
      new Notice(t('notice.draftTooLong'));
    }
    this.draftTooLongTold = !kept;
  }

  /** Keeps the box in step with its draft when another chat view or the plugin changed it. */
  private draftChanged(change: DraftChange): void {
    // Read from the store, not the event: a listener that changes the draft again announces the newer text first.
    const text = this.services.drafts.get(change.key);
    if (change.from !== undefined && change.from === this.draftKey) {
      this.draftKey = change.key;
      // A draft the store let go over its limit is still in the box: it stays, under the new key.
      if (text === '' && this.textarea.value !== '' && !this.slashPlaceholder) {
        this.storeDraft();
        return;
      }
    }
    if (change.key !== this.draftKey || this.textarea.value === text) {
      return;
    }
    this.slashPlaceholder = false;
    this.textarea.value = text;
    this.autosize();
    this.hideSlash();
  }

  /** Replaces the text of the message box and remembers it as the chat's draft. */
  private setComposerText(text: string): void {
    this.textarea.value = text;
    this.autosize();
    this.storeDraft();
  }

  /** Replaces a chat's draft, and the text of the message box while it holds that draft. */
  private replaceDraft(key: string, text: string): void {
    this.services.drafts.set(key, text);
    if (this.draftKey === key) {
      this.textarea.value = text;
      this.autosize();
    }
  }

  private onComposerKey(event: KeyboardEvent): void {
    const slashOpen = !this.slashEl.hasClass('is-hidden') && this.slashMatches.length > 0;
    if (slashOpen) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        this.slashIndex = (this.slashIndex + delta + this.slashMatches.length) % this.slashMatches.length;
        this.renderSlash();
        return;
      }
      if (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey && !event.isComposing)) {
        event.preventDefault();
        const command = this.slashMatches[this.slashIndex];
        if (event.key === 'Tab' && command.argument && !this.slashOverDraft) {
          this.setComposerText(`/${displayName(command, this.slashQuery())} `);
          this.hideSlash();
        } else {
          this.executeFromPopover(command);
        }
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.hideSlash();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      void this.send();
    }
  }

  private executeFromPopover(command: SlashCommand): void {
    if (!this.slashOverDraft) {
      this.setComposerText('');
    }
    this.hideSlash();
    this.runCommand(command.id, '');
  }

  private slashQuery(): string {
    const value = this.textarea.value;
    return value.startsWith('/') ? value.slice(1).split(/\s/)[0] : '';
  }

  private updateSlash(): void {
    // The user typed: a list opened over a draft is an ordinary one from now on, and the slash is theirs.
    this.slashOverDraft = false;
    this.slashPlaceholder = false;
    const value = this.textarea.value;
    if (!value.startsWith('/') || value.startsWith('//') || /\s/.test(value)) {
      this.hideSlash();
      return;
    }
    const matches = matchCommands(value.slice(1));
    if (matches.length === 0) {
      this.hideSlash();
      return;
    }
    const previous = this.slashMatches[this.slashIndex]?.id;
    this.slashMatches = matches;
    const keep = matches.findIndex((command) => command.id === previous);
    this.slashIndex = keep >= 0 ? keep : 0;
    this.renderSlash();
  }

  private renderSlash(): void {
    const list = this.slashEl;
    list.empty();
    list.removeClass('is-hidden');
    const query = this.slashQuery();
    this.slashMatches.forEach((command, index) => {
      const selected = index === this.slashIndex;
      const option = list.createDiv({ cls: `tephra-slash__item${selected ? ' is-selected' : ''}`, attr: { role: 'option', 'aria-selected': String(selected), id: `${list.id}-${index}` } });
      icon(option, command.icon, 'tephra-slash__icon');
      const text = option.createDiv({ cls: 'tephra-slash__text' });
      const name = text.createDiv({ cls: 'tephra-slash__name' });
      name.createSpan({ text: `/${displayName(command, query)}` });
      if (command.argument) {
        name.createSpan({ cls: 'tephra-slash__arg', text: ` ${command.argument}` });
      }
      text.createDiv({ cls: 'tephra-slash__description', text: describeCommand(command) });
      option.addEventListener('mousedown', (event) => {
        event.preventDefault();
        this.executeFromPopover(command);
      });
      option.addEventListener('mouseenter', () => {
        if (this.slashIndex !== index) {
          this.slashIndex = index;
          list.querySelectorAll('.tephra-slash__item').forEach((el, i) => {
            el.toggleClass('is-selected', i === index);
            el.setAttribute('aria-selected', String(i === index));
          });
        }
      });
    });
    this.textarea.setAttribute('aria-activedescendant', `${list.id}-${this.slashIndex}`);
    list.querySelector('.is-selected')?.scrollIntoView({ block: 'nearest' });
  }

  private hideSlash(): void {
    this.slashEl.addClass('is-hidden');
    this.slashEl.empty();
    this.slashMatches = [];
    this.slashOverDraft = false;
    this.textarea.removeAttribute('aria-activedescendant');
    if (this.slashPlaceholder) {
      this.slashPlaceholder = false;
      // A slash the user typed and kept is a draft and stays.
      if (this.textarea.value === '/' && (!this.draftKey || this.services.drafts.get(this.draftKey) === '')) {
        this.textarea.value = '';
        this.autosize();
      }
    }
  }

  private openSlashHelp(): void {
    this.switchTab('chat');
    if (this.textarea.value === '' || this.textarea.value === '/') {
      // Shown, not stored: the slash only opens the list and is no draft.
      this.textarea.value = '/';
      this.autosize();
      this.focusComposer();
      this.updateSlash();
      this.slashPlaceholder = true;
      return;
    }
    // A draft stays in the box: the list opens over it until the user types.
    this.focusComposer();
    this.hideSlash();
    this.slashMatches = matchCommands('');
    this.slashIndex = 0;
    this.slashOverDraft = true;
    this.renderSlash();
  }

  private renderComposerState(): void {
    const session = this.currentSession();
    const running = session ? this.services.runner.isRunning(session.id) : false;
    this.showDraft();
    this.textarea.disabled = !this.notePath;
    this.updatePlaceholder();
    this.sendButton.empty();
    icon(this.sendButton, running ? 'square' : 'arrow-up', 'tephra-btn__icon');
    this.sendButton.setAttr('aria-label', running ? t('composer.stop') : t('composer.send'));
    this.sendButton.toggleClass('is-stop', running);
    this.sendButton.disabled = !this.notePath;
    this.renderPills();
    this.renderContextMeter();
  }

  private renderPills(): void {
    const pills = this.pillsEl;
    pills.empty();
    const session = this.currentSession();
    const disabled = !this.notePath;

    const mode = modeInfo(session?.mode ?? this.draftMode);
    const modePill = this.pill(pills, mode.icon, t(mode.label), t('pill.mode.aria', { mode: t(mode.label) }), disabled, `tephra-pill--mode tephra-pill--${mode.mode}`);
    modePill.addEventListener('click', (event) => this.openModeMenu(event, modePill));

    const profile = this.currentProfile();
    const modelName = this.modelLabel(profile, this.currentModel());
    const provider = session ? summarizeCost(callStats(session)).lastProvider : null;
    const modelAria = [t('pill.model.aria', { model: modelName, endpoint: profile?.name ?? '' }), provider ? t('pill.model.via', { provider }) : ''].filter(Boolean).join(' ');
    const modelPill = this.pill(pills, profile?.kind === 'anthropic' ? 'sparkle' : 'cpu', shorten(modelName, 24), modelAria, disabled, 'tephra-pill--model');
    modelPill.setAttr('aria-haspopup', 'dialog');
    modelPill.addEventListener('click', () => this.openModelPicker());

    const effort = this.currentEffort();
    const effortLabel = t(EFFORT_LABELS[effort.value]);
    const effortPill = this.pill(pills, 'brain', effortLabel, t('pill.effort.aria', { effort: effortLabel }), disabled, `tephra-pill--effort${effort.overridden ? ' is-active' : ''}`);
    effortPill.addEventListener('click', (event) => this.openEffortMenu(event, effortPill));

    const web = session?.web ?? this.draftWeb;
    const problem = web ? this.services.webStatus(session) : null;
    const webPill = pills.createEl('button', {
      cls: `tephra-pill tephra-pill--web${web ? ' is-active' : ''}${problem ? ' has-problem' : ''}`,
      attr: { type: 'button', 'aria-pressed': String(web), 'aria-label': web ? (problem ? t('pill.web.problem', { problem }) : t('pill.web.on')) : t('pill.web.off') },
    });
    icon(webPill, 'globe', 'tephra-pill__icon');
    if (web) {
      webPill.createSpan({ cls: 'tephra-pill__label', text: t('pill.web.label') });
    }
    webPill.disabled = disabled;
    webPill.addEventListener('click', () => this.setWeb(!web));
  }

  private pill(parent: HTMLElement, iconName: string, label: string, aria: string, disabled: boolean, cls: string): HTMLButtonElement {
    const el = parent.createEl('button', { cls: `tephra-pill ${cls}`, attr: { type: 'button', 'aria-label': aria, 'aria-haspopup': 'menu' } });
    icon(el, iconName, 'tephra-pill__icon');
    el.createSpan({ cls: 'tephra-pill__label', text: label });
    icon(el, 'chevron-down', 'tephra-pill__chevron');
    el.disabled = disabled;
    return el;
  }

  private currentProfile(): ProviderProfile | undefined {
    const settings = this.services.settings();
    const session = this.currentSession();
    const id = session?.profileId ?? this.draftProfileId ?? settings.defaultProfileId;
    return settings.profiles.find((p) => p.id === id) ?? settings.profiles.find((p) => p.id === settings.defaultProfileId) ?? settings.profiles[0];
  }

  /** The model the next message goes to: the chat's own choice, otherwise the profile's model. */
  private currentModel(): string {
    const session = this.currentSession();
    const chosen = session ? session.model : this.draftModel;
    return (chosen ?? '').trim() || (this.currentProfile()?.model.trim() ?? '');
  }

  /** Short, readable name of a model: from the endpoint's list, the recent models, or the id. */
  private modelLabel(profile: ProviderProfile | undefined, model: string): string {
    if (!profile) {
      return t('pill.model.none');
    }
    if (!model) {
      return profile.name;
    }
    const listed = this.services.models.find(profile, model);
    if (listed) {
      return listed.name;
    }
    const recent = this.services.settings().recentModels.find((entry) => entry.profileId === profile.id && entry.model === model);
    return recent?.name || splitModelName(model).name;
  }

  /** The effort used for the next message, mapped to what the profile supports. */
  private currentEffort(): { value: EffortSetting; overridden: boolean; profileValue: EffortSetting } {
    const profile = this.currentProfile();
    const kind = profile?.kind ?? 'openai-compatible';
    const chosen = this.currentSession() ? this.currentSession()?.effort ?? null : this.draftEffort;
    const profileValue = effectiveEffort(kind, profile?.effort ?? 'default');
    return { value: chosen !== null ? effectiveEffort(kind, chosen) : profileValue, overridden: chosen !== null, profileValue };
  }

  private openEffortMenu(event: MouseEvent | undefined, anchor: HTMLElement | null): void {
    const profile = this.currentProfile();
    const current = this.currentEffort();
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(t('effort.profileDefault', { effort: t(EFFORT_LABELS[current.profileValue]) }))
        .setIcon('user-cog')
        .setChecked(!current.overridden)
        .onClick(() => this.setEffort(null)),
    );
    menu.addSeparator();
    for (const level of effortLevels(profile?.kind ?? 'openai-compatible')) {
      menu.addItem((item) =>
        item
          .setTitle(t(EFFORT_LABELS[level]))
          .setIcon(level === 'none' ? 'zap' : 'brain')
          .setChecked(current.overridden && current.value === level)
          .onClick(() => this.setEffort(level)),
      );
    }
    this.showMenu(menu, event, anchor);
  }

  private setEffort(effort: EffortSetting | null): void {
    const session = this.currentSession();
    if (!session) {
      this.draftEffort = effort;
      this.renderPills();
      return;
    }
    if ((session.effort ?? null) === effort) {
      return;
    }
    session.effort = effort;
    const label = effort === null ? t('effort.profileDefault', { effort: t(EFFORT_LABELS[this.currentEffort().profileValue]) }) : t(EFFORT_LABELS[effort]);
    this.pushEvent(session, t('event.effort', { effort: label }), 'info');
  }

  private openModeMenu(event: MouseEvent | undefined, anchor: HTMLElement): void {
    const current = this.currentSession()?.mode ?? this.draftMode;
    const menu = new Menu();
    for (const info of MODES) {
      menu.addItem((item) => {
        const title = createFragment();
        title.createDiv({ cls: 'tephra-menu-title', text: t(info.label) });
        title.createDiv({ cls: 'tephra-menu-description', text: t(info.description) });
        item
          .setTitle(title)
          .setIcon(info.icon)
          .setChecked(info.mode === current)
          .onClick(() => this.setMode(info.mode));
      });
    }
    this.showMenu(menu, event, anchor);
  }

  private openModelPicker(): void {
    const profile = this.currentProfile();
    if (!profile) {
      this.services.openSettings();
      return;
    }
    new ModelPickerModal(this.app, this.services, { profileId: profile.id, model: this.currentModel() }, (choice) => this.setModel(choice.profileId, choice.model)).open();
  }

  /** Picks a model by name for `/model <name>`: recent models first, then endpoints, then the loaded model list. */
  private pickModelByName(query: string): void {
    const settings = this.services.settings();
    const wanted = query.toLowerCase();
    const recent = settings.recentModels.find((entry) => entry.name.toLowerCase().includes(wanted) || entry.model.toLowerCase().includes(wanted));
    if (recent) {
      this.setModel(recent.profileId, recent.model);
      return;
    }
    const profile = settings.profiles.find((entry) => entry.name.toLowerCase().includes(wanted));
    if (profile) {
      this.setModel(profile.id, profile.model);
      return;
    }
    const current = this.currentProfile();
    const listed = current ? searchModels(this.services.models.cached(current) ?? [], query)[0] : undefined;
    if (current && listed) {
      this.setModel(current.id, listed.id);
      return;
    }
    new Notice(t('notice.noProfile', { name: query }));
  }

  private setMode(mode: SessionMode): void {
    const session = this.currentSession();
    if (!session) {
      this.draftMode = mode;
      this.renderPills();
      if (this.tab === 'scope') {
        this.renderScopePanel();
      }
      return;
    }
    if (session.mode === mode) {
      return;
    }
    session.mode = mode;
    this.pushEvent(session, t('event.mode', { mode: t(modeInfo(mode).label) }), 'info');
  }

  /**
   * Switches the chat (or the next new chat) to a model of an endpoint.
   *
   * @param profileId - Profile (endpoint) of the model.
   * @param model - Model id; empty or the profile's own model means "use the profile's model".
   */
  private setModel(profileId: string, model: string): void {
    const profile = this.services.settings().profiles.find((p) => p.id === profileId);
    if (!profile) {
      return;
    }
    const id = model.trim() || profile.model.trim();
    // The profile's own model is stored as "no choice", so a later change in the profile applies to the chat too.
    const choice = id && id !== profile.model.trim() ? id : null;
    this.services.rememberModel(profileId, id);
    const session = this.currentSession();
    if (!session) {
      this.draftProfileId = profileId;
      this.draftModel = choice;
      this.renderPills();
      this.renderContextMeter();
      return;
    }
    if (session.profileId === profileId && (session.model ?? null) === choice) {
      return;
    }
    session.profileId = profileId;
    session.model = choice;
    const name = this.modelLabel(profile, id);
    this.pushEvent(session, t('event.model', { model: name === profile.name ? name : `${name} · ${profile.name}` }), 'info');
  }

  private setWeb(enabled: boolean): void {
    const session = this.currentSession();
    if (!session) {
      this.draftWeb = enabled;
      this.renderPills();
      return;
    }
    if (session.web === enabled) {
      return;
    }
    session.web = enabled;
    const problem = enabled ? this.services.webStatus(session) : null;
    this.pushEvent(session, enabled ? (problem ? t('event.webOnProblem', { problem }) : t('event.webOn')) : t('event.webOff'), problem ? 'warning' : 'info');
  }

  /** Context meter: tokens in use against the model's context window. */
  private renderContextMeter(): void {
    const el = this.contextEl;
    if (!el) {
      return;
    }
    el.empty();
    const session = this.currentSession();
    if (!session) {
      el.addClass('is-hidden');
      return;
    }
    const info = this.services.runner.contextInfo(session);
    if (info.used === null) {
      el.addClass('is-hidden');
      return;
    }
    el.removeClass('is-hidden');
    const ratio = info.window ? Math.min(1, info.used / info.window) : null;
    el.toggleClass('is-warning', ratio !== null && ratio >= 0.75 && ratio < 0.9);
    el.toggleClass('is-danger', ratio !== null && ratio >= 0.9);
    const label =
      info.window !== null
        ? t('context.title', { used: formatNumber(info.used), total: formatNumber(info.window), percent: formatNumber((ratio ?? 0) * 100) })
        : t('context.titleUnknown', { used: formatNumber(info.used) });
    const cost = summarizeCost(callStats(session));
    const costText = cost.priced > 0 ? `${cost.estimated ? '~' : ''}${formatCost(cost.total)}` : '';
    const notes = [
      label,
      info.estimated ? t('context.estimated') : '',
      info.source === 'models.dev' ? t('context.fromCatalog') : '',
      costText ? t(cost.estimated ? 'context.costEstimated' : 'context.cost', { cost: formatCost(cost.total) }) : '',
      cost.lastProvider ? t('context.provider', { provider: cost.lastProvider }) : '',
    ].filter(Boolean);
    el.setAttr('aria-label', notes.join(' '));
    el.setAttr('role', 'img');
    if (ratio !== null) {
      el.appendChild(contextRing(ratio));
    }
    el.createSpan({
      cls: 'tephra-context__text',
      text: info.window !== null ? `${info.estimated ? '~' : ''}${formatTokens(info.used)} / ${formatTokens(info.window)}` : `${info.estimated ? '~' : ''}${formatTokens(info.used)}`,
    });
    el.toggleClass('has-cost', costText !== '');
    if (costText) {
      el.createSpan({ cls: 'tephra-context__cost', text: costText });
    }
  }

  private updatePlaceholder(): void {
    const hasReferences = !!this.notePath && this.services.references.list(this.notePath).length > 0;
    if (!this.notePath) {
      this.textarea.placeholder = t('composer.placeholder.noNote');
    } else if (hasReferences) {
      this.textarea.placeholder = t('composer.placeholder.refs');
    } else {
      this.textarea.placeholder = t('composer.placeholder');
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
      const chip = container.createDiv({ cls: `tephra-chip${shared ? '' : ' is-unshared'}`, attr: { role: 'listitem' } });
      const main = chip.createEl('button', {
        cls: 'tephra-chip__main',
        attr: { type: 'button', 'aria-label': shared ? t('common.showInNote') : t('composer.refs.unshared') },
      });
      icon(main, shared ? 'text-quote' : 'eye-off', 'tephra-chip__icon');
      main.createSpan({ cls: 'tephra-chip__text', text: t('common.quoted', { text: shorten(reference.anchor.exact.replace(/\s+/g, ' ').trim(), 48) }) });
      if (reference.path !== key) {
        main.createSpan({ cls: 'tephra-chip__meta', text: shared ? noteTitle(reference.path) : t('composer.refs.excerpt', { title: noteTitle(reference.path) }) });
      }
      main.addEventListener('click', () => {
        void this.services.bridge.reveal({ path: reference.path, anchor: reference.anchor });
      });
      button(chip, { icon: 'x', ariaLabel: t('composer.refs.remove'), variant: 'ghost', cls: 'tephra-chip__remove' }, () => {
        this.services.references.remove(key, reference.id);
      });
    }
  }

  /** Updates attached passages to the text the user sees now (they may have typed inside them). */
  private async currentReferences(references: PassageReference[]): Promise<PassageReference[]> {
    const result: PassageReference[] = [];
    for (const reference of references) {
      const anchor = this.services.bridge.referenceAnchor(reference.path, reference.id);
      result.push(anchor ? { ...reference, anchor } : reference);
    }
    return result;
  }

  private async send(): Promise<void> {
    // The send button while the slash only opens the command list: nothing to send.
    if (this.slashPlaceholder) {
      this.hideSlash();
      return;
    }
    const typed = this.textarea.value;
    let text = typed.trim();
    if (!text || !this.notePath) {
      return;
    }
    if (text.startsWith('//')) {
      // A double slash sends a message that starts with "/" literally.
      text = text.slice(1);
    } else {
      const slash = parseSlash(text);
      if (slash) {
        const command = findCommand(slash.name);
        if (!command) {
          new Notice(t('notice.unknownCommand', { name: slash.name }));
          return;
        }
        this.setComposerText('');
        this.hideSlash();
        this.runCommand(command.id, slash.argument);
        return;
      }
    }
    let session = this.currentSession();
    if (session && this.services.runner.isRunning(session.id)) {
      return;
    }
    if (!session) {
      session = this.ensureSession();
      if (!session) {
        return;
      }
      this.renderAll();
    }
    const profile = this.currentProfile();
    if (profile) {
      this.services.rememberModel(profile.id, this.currentModel());
    }
    const userMessagesBefore = session.messages.filter((m) => m.role === 'user').length;
    const key = this.notePath;
    const attached = await this.currentReferences(this.services.references.list(key));
    const taken = this.services.references.take(key);
    const draftKey = chatDraftKey(session.id);
    this.replaceDraft(draftKey, '');
    // Written at once: a crash right after sending must not bring the text back.
    this.services.drafts.flush();
    const result = await this.services.runner.send(session, text, attached);
    const userMessagesAfter = session.messages.filter((m) => m.role === 'user').length;
    if (userMessagesAfter === userMessagesBefore) {
      // The message was not sent (consent declined or configuration error): keep the draft.
      // It goes back to its own chat, also when the user has switched to another one meanwhile.
      // A chat deleted meanwhile takes it along.
      if (this.services.sessions.get(session.id)) {
        const meanwhile = this.services.drafts.get(draftKey);
        // What the user typed while waiting comes after it.
        this.replaceDraft(draftKey, meanwhile ? `${typed}\n${meanwhile}` : typed);
      }
      this.services.references.restore(key, taken);
    }
    if (result === 'busy') {
      new Notice(t('notice.busy'));
    }
  }

  /** Executes a slash command. */
  private runCommand(id: SlashCommandId, argument: string): void {
    const session = this.currentSession();
    switch (id) {
      case 'feedback':
      case 'propose':
      case 'edit':
        if (!this.notePath) {
          new Notice(t('notice.openNoteFirst'));
          return;
        }
        this.setMode(id);
        return;
      case 'web': {
        const value = argument.toLowerCase();
        const on = ['on', '1', 'true', 'yes'].includes(value);
        const off = ['off', '0', 'false', 'no'].includes(value);
        this.setWeb(on ? true : off ? false : !(session?.web ?? this.draftWeb));
        return;
      }
      case 'effort': {
        if (!argument) {
          this.openEffortMenu(undefined, this.pillsEl.querySelector<HTMLElement>('.tephra-pill--effort'));
          return;
        }
        const effort = parseEffort(argument);
        if (effort === undefined) {
          new Notice(t('notice.unknownEffort', { value: argument }));
          return;
        }
        this.setEffort(effort);
        return;
      }
      case 'model':
        if (argument) {
          this.pickModelByName(argument);
        } else {
          this.openModelPicker();
        }
        return;
      case 'compact':
        void this.compactSession();
        return;
      case 'cards':
        this.switchTab('cards');
        return;
      case 'new':
        this.startNewSession();
        return;
      case 'sessions':
        this.openMoreMenu();
        return;
      case 'share':
        this.pickNoteToShare();
        return;
      case 'pin':
        this.togglePin();
        return;
      case 'accept':
        void this.acceptAllPending();
        return;
      case 'reject': {
        const pending = session?.annotations.filter((a) => a.kind === 'suggestion' && a.status === 'pending') ?? [];
        const rejected = pending.filter((suggestion) => this.services.annotations.rejectSuggestion(suggestion.id)).length;
        new Notice(t('notice.rejected', { count: rejected }));
        return;
      }
      case 'stop':
        if (session && this.services.runner.isRunning(session.id)) {
          this.services.runner.stop(session.id);
        } else {
          new Notice(t('notice.notRunning'));
        }
        return;
      case 'settings':
        this.services.openSettings();
        return;
      case 'delete':
        if (session) {
          this.confirmDelete(session);
        } else {
          new Notice(t('notice.noSession'));
        }
        return;
      case 'help':
        this.openSlashHelp();
        return;
    }
  }

  private async compactSession(): Promise<void> {
    const session = this.currentSession();
    if (!session) {
      new Notice(t('notice.noSession'));
      return;
    }
    const result = await this.services.runner.compact(session);
    if (result === 'busy') {
      new Notice(t('notice.busy'));
    } else if (result === 'nothing') {
      new Notice(t('notice.nothingToCompact'));
    }
  }

  private async acceptAllPending(): Promise<void> {
    const session = this.currentSession();
    const pending = session?.annotations.filter((a) => a.kind === 'suggestion' && a.status === 'pending') ?? [];
    const total = { applied: 0, held: 0 };
    for (const path of new Set(pending.map((a) => a.path))) {
      // Only this chat's suggestions: other chats on the same note keep theirs.
      const result = await this.services.annotations.acceptAll(path, session?.id);
      total.applied += result.applied;
      total.held += result.held;
    }
    noticeAccepted(total);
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
    const session = this.services.sessions.create(this.notePath, this.draftMode, this.draftProfileId, this.draftWeb);
    session.effort = this.draftEffort;
    session.model = this.draftModel;
    this.sessionId = session.id;
    // What the user typed into the new chat stays in the box, now as the draft of the chat.
    const from = newChatDraftKey(this.notePath);
    const to = chatDraftKey(session.id);
    // Switched first, so that the box keeps its text while the store empties the old key.
    if (this.draftKey === from) {
      this.draftKey = to;
    }
    this.services.drafts.move(from, to);
    return session;
  }

  private pickNoteToShare(): void {
    if (!this.notePath) {
      new Notice(t('notice.openNoteFirst'));
      return;
    }
    const exclude = new Set((this.currentSession()?.scope ?? []).map((entry) => entry.path));
    new NotePickerModal(this.app, exclude, (file) => {
      const target = this.ensureSession();
      if (!target) {
        return;
      }
      if (file.path === target.originPath) {
        shareNote(target, file.path).source = 'origin';
      } else {
        shareNote(target, file.path);
      }
      this.pushEvent(target, t('event.shared', { title: noteTitle(file.path) }), 'info');
      this.renderAll();
    }).open();
  }

  // ----------------------------------------------------------------- scope

  private renderScopePanel(): void {
    const panel = this.scopePanel;
    panel.empty();
    const session = this.currentSession();
    const intro = panel.createDiv({ cls: 'tephra-callout' });
    icon(intro, 'shield-check', 'tephra-callout__icon');
    const mode = modeInfo(session?.mode ?? this.draftMode);
    intro.createDiv({ cls: 'tephra-callout__text', text: t('scope.intro', { mode: t(mode.label) }) });

    const list = panel.createDiv({ cls: 'tephra-list', attr: { role: 'list' } });
    if (!session || session.scope.length === 0 && (session.folders ?? []).length === 0) {
      list.createDiv({ cls: 'tephra-list__empty', text: t('scope.empty') });
    } else {
      const { notes, folders } = groupScope(session);
      for (const entry of notes) {
        this.renderScopeRow(list, session, entry);
      }
      for (const { grant, entries } of folders) {
        this.renderScopeFolder(list, session, grant, entries);
      }
    }

    const drop = panel.createDiv({ cls: 'tephra-dropzone', attr: { 'aria-hidden': 'true' } });
    icon(drop, 'folder-input', 'tephra-dropzone__icon');
    drop.createSpan({ cls: 'tephra-dropzone__text', text: t('scope.drop') });

    const footer = panel.createDiv({ cls: 'tephra-panel__footer' });
    button(footer, { label: t('scope.add'), icon: 'plus', variant: 'secondary', disabled: !this.notePath }, () => this.pickNoteToShare());

    if (session && session.deniedPaths.length > 0) {
      const denied = panel.createDiv({ cls: 'tephra-section' });
      denied.createDiv({ cls: 'tephra-section__title', text: t('scope.denied') });
      denied.createDiv({ cls: 'tephra-section__text', text: session.deniedPaths.map(noteTitle).join(', ') });
      button(denied, { label: t('scope.deniedReset'), icon: 'rotate-ccw', variant: 'ghost' }, () => {
        session.deniedPaths = [];
        this.services.sessions.touch(session);
      });
    }
  }

  /**
   * @param folder - Set for a note listed under its shared folder: the path line then shows only the subfolder, if any.
   */
  private renderScopeRow(parent: HTMLElement, session: Session, entry: ScopeEntry, folder?: string): void {
    const row = parent.createDiv({ cls: 'tephra-row tephra-row--scope', attr: { role: 'listitem' } });
    icon(row, noteIcon(entry.path), 'tephra-row__icon');
    const main = row.createDiv({ cls: 'tephra-row__main' });
    const titleLine = main.createDiv({ cls: 'tephra-row__title' });
    const link = titleLine.createEl('a', { cls: 'tephra-row__link', text: noteTitle(entry.path), attr: { href: '#' } });
    link.addEventListener('click', (event) => {
      event.preventDefault();
      void this.services.bridge.openNote(entry.path, '');
    });
    badge(titleLine, entry.handle, 'agent');
    if (entry.source !== 'folder') {
      const labels: Record<Exclude<ScopeEntry['source'], 'folder'>, string> = {
        origin: t('scope.source.origin'),
        user: t('scope.source.user'),
        'link-request': t('scope.source.link'),
        always: t('scope.source.always'),
      };
      badge(titleLine, labels[entry.source], 'neutral');
    }
    const location = folder === undefined ? entry.path : subfolderOf(entry.path, folder);
    if (location) {
      main.createDiv({ cls: 'tephra-row__meta', text: location });
    }

    const controls = row.createDiv({ cls: 'tephra-row__controls' });
    button(controls, { icon: 'shield-off', ariaLabel: t('scope.revokeAria', { title: noteTitle(entry.path) }), variant: 'ghost' }, () => {
      // Inside a shared folder the note is also excluded, so the folder does not share it again.
      revokeNote(session, entry.path);
      this.pushEvent(session, t('event.revoked', { title: noteTitle(entry.path) }), 'info');
    });
  }

  private renderScopeFolder(parent: HTMLElement, session: Session, grant: FolderGrant, entries: ScopeEntry[]): void {
    const folderPath = grant.path || '/';
    const folderName = grant.path.split('/').pop() || folderPath;
    const expanded = this.expandedFolders.has(grant.path);
    const card = parent.createDiv({ cls: `tephra-folder${expanded ? ' is-open' : ''}`, attr: { role: 'listitem' } });
    const head = card.createDiv({ cls: 'tephra-folder__head' });
    // The whole head opens the folder; the revoke button sits beside it, not inside it.
    const toggle = head.createEl('button', {
      cls: 'tephra-folder__toggle',
      attr: { type: 'button', 'aria-expanded': String(expanded), title: t('scope.folder.toggle', { folder: folderPath }) },
    });
    icon(toggle.createSpan({ cls: 'tephra-folder__tile' }), expanded ? 'folder-open' : 'folder');
    const text = toggle.createSpan({ cls: 'tephra-folder__text' });
    text.createSpan({ cls: 'tephra-folder__title', text: folderName });
    const stats = [tCount('scope.folder.count', entries.length)];
    if (grant.excluded.length > 0) {
      stats.push(tCount('scope.folder.excludedCount', grant.excluded.length));
    }
    text.createSpan({ cls: 'tephra-folder__stats', text: stats.join(' · ') });
    if (grant.path.includes('/')) {
      text.createSpan({ cls: 'tephra-folder__path', text: folderPath });
    }
    icon(toggle, 'chevron-down', 'tephra-folder__chevron');
    toggle.addEventListener('click', () => {
      if (this.expandedFolders.has(grant.path)) {
        this.expandedFolders.delete(grant.path);
      } else {
        this.expandedFolders.add(grant.path);
      }
      this.renderScopePanel();
    });
    button(head, { icon: 'shield-off', ariaLabel: t('scope.folder.revokeAria', { folder: folderPath }), variant: 'ghost', cls: 'tephra-folder__revoke' }, () => {
      const revoked = unshareFolder(session, grant.path);
      this.expandedFolders.delete(grant.path);
      this.pushEvent(session, t('event.folderRevoked', { folder: folderPath, count: revoked.length }), 'info');
    });

    if (!expanded) {
      return;
    }
    const children = card.createDiv({ cls: 'tephra-folder__children', attr: { role: 'list' } });
    for (const entry of entries) {
      this.renderScopeRow(children, session, entry, grant.path);
    }
    const notes = card.createDiv({ cls: 'tephra-folder__notes' });
    notes.createDiv({ text: t(entries.length === 0 ? 'scope.folder.empty' : 'scope.folder.live') });
    if (grant.excluded.length > 0) {
      notes.createDiv({ text: t('scope.folder.excluded', { count: grant.excluded.length }) });
    }
  }

  /**
   * What is being dragged over the chat, if it can be shared: Obsidian's
   * drag manager tells for drags from the file explorer; other drags are
   * read from their text (obsidian:// addresses, wiki links) on drop.
   */
  private draggedItems(event: DragEvent): Array<TFile | TFolder> | null {
    const draggable = (this.app as unknown as { dragManager?: { draggable?: { type?: string; file?: unknown; files?: unknown[] } | null } }).dragManager?.draggable;
    if (draggable) {
      const items = draggable.type === 'files' && Array.isArray(draggable.files) ? draggable.files : [draggable.file];
      const usable = items.filter((item): item is TFile | TFolder => item instanceof TFile || item instanceof TFolder);
      return usable.length > 0 ? usable : null;
    }
    if (event.type !== 'drop') {
      return event.dataTransfer?.types.includes('text/plain') ? [] : null;
    }
    const items: Array<TFile | TFolder> = [];
    for (const reference of parseDroppedText(event.dataTransfer?.getData('text/plain') ?? '', this.app.vault.getName())) {
      const file =
        reference.kind === 'path'
          ? this.app.vault.getAbstractFileByPath(reference.path) ?? this.app.vault.getAbstractFileByPath(`${reference.path}.md`)
          : this.app.metadataCache.getFirstLinkpathDest(reference.link, this.notePath ?? '');
      if (file instanceof TFile || file instanceof TFolder) {
        items.push(file);
      }
    }
    return items;
  }

  private wireScopeDrop(panel: HTMLElement): void {
    const leave = (): void => {
      panel.removeClass('is-drop-target');
    };
    this.registerDomEvent(panel, 'dragover', (event) => {
      if (this.tab !== 'scope' || !this.draggedItems(event)) {
        return;
      }
      // Accept the drop here; the file itself is only read, never moved.
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) {
        event.dataTransfer.dropEffect = 'link';
      }
      (this.app as unknown as { dragManager?: { setAction?: (action: string) => void } }).dragManager?.setAction?.(t('scope.drop.action'));
      panel.addClass('is-drop-target');
    });
    this.registerDomEvent(panel, 'dragleave', (event) => {
      const related = event.relatedTarget;
      if (!(related instanceof windowOf(panel).Node) || !panel.contains(related)) {
        leave();
      }
    });
    this.registerDomEvent(panel, 'drop', (event) => {
      leave();
      const items = this.tab === 'scope' ? this.draggedItems(event) : null;
      if (!items) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.shareDropped(items);
    });
  }

  private shareDropped(items: Array<TFile | TFolder>): void {
    if (!this.notePath) {
      new Notice(t('notice.openNoteFirst'));
      return;
    }
    if (items.length === 0) {
      new Notice(t('scope.drop.unsupported'));
      return;
    }
    const session = this.ensureSession();
    if (!session) {
      return;
    }
    let skipped = 0;
    for (const item of items) {
      if (item instanceof TFolder) {
        if (item.isRoot()) {
          new Notice(t('scope.drop.root'));
          continue;
        }
        const notes = markdownNotesIn(item);
        shareFolder(session, item.path, notes);
        this.expandedFolders.add(normalizeFolder(item.path));
        this.pushEvent(session, t('event.folderShared', { folder: item.path, count: notes.length }), 'info');
      } else if (noteKindOf(item.path) !== null) {
        if (item.path === session.originPath) {
          shareNote(session, item.path).source = 'origin';
        } else {
          shareNote(session, item.path);
        }
        this.pushEvent(session, t('event.shared', { title: noteTitle(item.path) }), 'info');
      } else {
        skipped++;
      }
    }
    if (skipped > 0) {
      new Notice(t('scope.drop.unsupported'));
    }
    this.renderAll();
  }

  // ----------------------------------------------------------- annotations

  private renderAnnotationsPanel(): void {
    const panel = this.annotationsPanel;
    panel.empty();
    const session = this.currentSession();
    const settings = this.services.settings();

    const toggleRow = panel.createDiv({ cls: 'tephra-toggle-row' });
    const label = toggleRow.createEl('label', { cls: 'tephra-toggle' });
    const checkbox = label.createEl('input', { attr: { type: 'checkbox' } });
    checkbox.checked = settings.showChanges;
    label.createSpan({ text: t('annotations.highlight') });
    checkbox.addEventListener('change', () => {
      settings.showChanges = checkbox.checked;
      void this.services.saveSettings();
    });

    const others = this.fromOtherChats();
    if ((!session || session.annotations.length === 0) && others.length === 0) {
      panel.createDiv({ cls: 'tephra-list__empty', text: t('annotations.empty') });
      return;
    }

    const own = session?.annotations ?? [];
    const mine = (items: Annotation[]): OwnedAnnotation[] => (session ? items.map((annotation) => ({ session, annotation })) : []);
    const pending = own.filter((a) => a.kind === 'suggestion' && a.status === 'pending');
    const openChanges = own.filter((a) => a.kind === 'change' && a.status === 'open');
    if (pending.length > 0 || openChanges.length > 0) {
      const bulk = panel.createDiv({ cls: 'tephra-bulk' });
      if (pending.length > 0) {
        button(bulk, { label: t('annotations.acceptAll', { count: pending.length }), icon: 'check-check', variant: 'accept' }, () => {
          void this.acceptAllPending();
        });
        button(bulk, { label: t('annotations.rejectAll'), icon: 'x', variant: 'reject' }, () => {
          for (const suggestion of pending) {
            this.services.annotations.rejectSuggestion(suggestion.id);
          }
        });
      }
      if (openChanges.length > 0) {
        button(bulk, { label: t('annotations.keepAll'), icon: 'check', variant: 'secondary' }, () => {
          for (const change of openChanges) {
            this.services.annotations.keepChange(change.id);
          }
        });
      }
    }

    const groups: Array<{ title: string; items: OwnedAnnotation[]; open: boolean }> = [
      { title: t('annotations.group.orphaned'), items: mine(own.filter((a) => a.orphaned && this.services.annotations.isActive(a))), open: true },
      { title: t('annotations.group.suggestions'), items: mine(pending.filter((a) => !a.orphaned)), open: true },
      { title: t('annotations.group.changes'), items: mine(openChanges.filter((a) => !a.orphaned)), open: true },
      { title: t('annotations.group.comments'), items: mine(own.filter((a) => a.kind === 'comment' && a.status === 'open' && !a.orphaned)), open: true },
      { title: t('annotations.group.otherChats'), items: others, open: true },
      { title: t('annotations.group.pings'), items: mine(own.filter((a) => a.kind === 'ping').slice(-10).reverse()), open: false },
      {
        title: t('annotations.group.done'),
        items: mine(
          own
            .filter((a) => (a.kind === 'comment' && a.status === 'resolved') || (a.kind === 'suggestion' && a.status !== 'pending') || (a.kind === 'change' && a.status !== 'open'))
            .slice(-30)
            .reverse(),
        ),
        open: false,
      },
    ];
    for (const group of groups) {
      if (group.items.length === 0) {
        continue;
      }
      const details = panel.createEl('details', { cls: 'tephra-group' });
      details.open = group.open;
      const summary = details.createEl('summary', { cls: 'tephra-group__summary' });
      summary.createSpan({ text: group.title });
      badge(summary, String(group.items.length));
      const list = details.createDiv({ cls: 'tephra-list', attr: { role: 'list' } });
      for (const owned of group.items) {
        this.renderAnnotationRow(list, owned.session, owned.annotation);
      }
    }
  }

  private renderAnnotationRow(list: HTMLElement, session: Session, annotation: Annotation): void {
    const services = this.services;
    const row = list.createDiv({ cls: `tephra-row tephra-row--annotation tephra-row--${annotation.kind}`, attr: { role: 'listitem' } });
    const icons: Record<Annotation['kind'], string> = { comment: 'message-square', ping: 'map-pin', suggestion: 'git-pull-request-draft', change: 'sparkles' };
    icon(row, icons[annotation.kind], 'tephra-row__icon');
    const main = row.createDiv({ cls: 'tephra-row__main' });
    const titleLine = main.createDiv({ cls: 'tephra-row__title' });
    badge(titleLine, annotation.label, 'agent');
    titleLine.createSpan({ cls: 'tephra-row__quote', text: t('common.quoted', { text: shorten(annotation.anchor.exact || annotation.anchor.prefix.slice(-30), 60) }) });
    if (session.id !== this.sessionId) {
      main.createDiv({ cls: 'tephra-row__meta', text: t('annotations.fromChat', { chat: session.title, note: noteTitle(session.originPath) }) });
    } else if (annotation.path !== session.originPath) {
      main.createDiv({ cls: 'tephra-row__meta', text: noteTitle(annotation.path) });
    }
    let detail = '';
    switch (annotation.kind) {
      case 'comment':
        detail = annotation.body;
        break;
      case 'ping':
        detail = annotation.text;
        break;
      case 'suggestion': {
        const replacement = annotation.newText ? shorten(annotation.newText, 140) : t('annotations.delete');
        const decided: Record<typeof annotation.status, string> = { pending: '', accepted: t('activity.accepted'), rejected: t('activity.rejected'), replaced: t('activity.replaced') };
        const flags = [annotation.outdated ? t('annotations.outdated') : '', decided[annotation.status]];
        detail = [`→ ${replacement}`, ...flags.filter(Boolean)].join(' · ');
        break;
      }
      case 'change': {
        const status = annotation.status === 'reverted' ? t('activity.reverted') : annotation.status === 'kept' ? t('activity.kept') : '';
        detail = [annotation.reason || t('annotations.changed'), status].filter(Boolean).join(' · ');
        break;
      }
    }
    if (detail) {
      main.createDiv({ cls: 'tephra-row__detail', text: shorten(detail, 220) });
    }

    const controls = row.createDiv({ cls: 'tephra-row__controls' });
    if (annotation.orphaned) {
      button(controls, { icon: 'locate-fixed', ariaLabel: t('annotations.reattach'), variant: 'ghost' }, () => this.reattach(annotation));
    } else {
      button(controls, { icon: 'arrow-up-right', ariaLabel: t('common.showInNote'), variant: 'ghost' }, () => {
        void services.bridge.reveal({ path: annotation.path, annotationId: annotation.id });
      });
    }
    if (annotation.kind === 'suggestion' && annotation.status === 'pending') {
      button(controls, { icon: 'check', ariaLabel: t('annotations.acceptOne', { label: annotation.label }), variant: 'accept', disabled: annotation.outdated }, () => {
        void services.annotations.acceptSuggestion(annotation.id);
      });
      button(controls, { icon: 'x', ariaLabel: t('annotations.rejectOne', { label: annotation.label }), variant: 'reject' }, () => services.annotations.rejectSuggestion(annotation.id));
    } else if (annotation.kind === 'change' && annotation.status === 'open') {
      // Same order as a suggestion row: keep where accept is, revert where reject is.
      button(controls, { icon: 'check', ariaLabel: t('annotations.keepOne', { label: annotation.label }), variant: 'accept' }, () => services.annotations.keepChange(annotation.id));
      button(controls, { icon: 'undo-2', ariaLabel: t('annotations.revertOne', { label: annotation.label }), variant: 'reject' }, () => {
        void services.annotations.revertChange(annotation.id);
      });
    } else if (annotation.kind === 'comment') {
      if (annotation.status === 'open') {
        button(controls, { icon: 'check', ariaLabel: t('annotations.resolveOne', { label: annotation.label }), variant: 'accept' }, () => services.annotations.resolveComment(annotation.id));
      } else {
        button(controls, { icon: 'rotate-ccw', ariaLabel: t('annotations.reopenOne', { label: annotation.label }), variant: 'ghost' }, () => services.annotations.reopenComment(annotation.id));
      }
    } else if (annotation.kind === 'ping') {
      button(controls, { icon: 'radar', ariaLabel: t('annotations.reshowPing', { label: annotation.label }), variant: 'ghost' }, () => {
        void services.bridge.reveal({ path: annotation.path, annotationId: annotation.id });
      });
    }
  }

  private reattach(annotation: Annotation): void {
    const view = this.services.notes.viewsFor(annotation.path)[0];
    const editor = view?.editor;
    if (!editor || !editor.somethingSelected()) {
      new Notice(t('notice.reattachHint', { title: noteTitle(annotation.path), label: annotation.label }));
      return;
    }
    const from = editor.posToOffset(editor.getCursor('from'));
    const to = editor.posToOffset(editor.getCursor('to'));
    this.services.annotations.reattach(annotation.id, editor.getValue(), from, to);
  }
}

/** The first question of a chat, as its preview in the overview. */
function firstQuestion(session: Session): string {
  const first = session.messages.find((message) => message.role === 'user');
  return first && first.role === 'user' ? shorten(first.text.replace(/\s+/g, ' ').trim(), 90) : '';
}

/** Statistics of every model call of a chat, summaries included. */
function callStats(session: Session): CallStats[] {
  const calls: CallStats[] = [];
  for (const message of session.messages) {
    if ((message.role === 'assistant' || message.role === 'summary') && message.stats) {
      calls.push(message.stats);
    }
  }
  return calls;
}

/** Heading of the group a chat falls into in the overview, by its last activity. */
function dayGroup(timestamp: number): string {
  const day = new Date(timestamp);
  day.setHours(0, 0, 0, 0);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.round((today.getTime() - day.getTime()) / 86_400_000);
  if (days <= 0) {
    return t('overview.today');
  }
  if (days === 1) {
    return t('overview.yesterday');
  }
  if (days < 7) {
    return t('overview.week');
  }
  return days < 31 ? t('overview.month') : t('overview.older');
}

/** Small progress ring for the context meter. */
function contextRing(ratio: number): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  const svg = activeDocument.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'tephra-context__ring');
  svg.setAttribute('aria-hidden', 'true');
  const track = activeDocument.createElementNS(ns, 'circle');
  track.setAttribute('class', 'tephra-context__track');
  const bar = activeDocument.createElementNS(ns, 'circle');
  bar.setAttribute('class', 'tephra-context__bar');
  for (const circle of [track, bar]) {
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', String(radius));
    svg.appendChild(circle);
  }
  bar.setAttribute('stroke-dasharray', `${(circumference * ratio).toFixed(2)} ${circumference.toFixed(2)}`);
  bar.setAttribute('transform', 'rotate(-90 8 8)');
  return svg;
}

/** Icon for a shared note in lists: a page, a canvas or a base. */
function noteIcon(path: string): string {
  const kind = noteKindOf(path);
  return kind === 'canvas' ? 'layout-dashboard' : kind === 'base' ? 'table' : 'file-text';
}

/** Vault paths of all Markdown notes in a folder and its subfolders. */
function markdownNotesIn(folder: TFolder): string[] {
  const notes: string[] = [];
  const visit = (current: TFolder): void => {
    for (const child of current.children) {
      if (child instanceof TFolder) {
        visit(child);
      } else if (child instanceof TFile && child.extension === 'md') {
        notes.push(child.path);
      }
    }
  };
  visit(folder);
  return notes;
}
