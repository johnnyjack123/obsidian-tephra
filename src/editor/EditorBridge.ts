import { EditorView } from '@codemirror/view';
import { Events, FileView, getLinkpath, MarkdownView, Notice, TFile, type App, type EventRef, type ViewState, type WorkspaceLeaf } from 'obsidian';
import { createAnchor, resolveAnchor } from '../core/anchor';
import { noteKindOf } from '../core/noteFiles';
import type { AnnotationService, ReportedPosition } from '../services/AnnotationService';
import type { CursorService } from '../services/CursorService';
import type { NoteAccess } from '../services/NoteAccess';
import type { ReferenceStore } from '../services/ReferenceStore';
import type { TephraSettings } from '../settings';
import { t } from '../i18n';
import type { ChatTarget, TextAnchor } from '../types';
import { annotationLayerField, CURSOR_ID, flashEffect, hasCard, isExpanded, setItemsEffect, toggleExpandedEffect, type RenderItem } from './state';

interface ViewEntry {
  path: string | null;
  signature: string;
  reportTimer: number | null;
  lastCursorRevision: number;
}

const REPORT_DELAY_MS = 300;
const FLASH_MS = 1600;

/**
 * Connects the plugin's services with every open editor: pushes the items to
 * draw, collects positions the editors mapped through user edits, and jumps
 * to annotations when the user clicks a chip in the chat.
 */
export class EditorBridge {
  private readonly views = new Map<EditorView, ViewEntry>();
  private readonly events = new Events();
  /** The jump to a note in progress; the next one waits for it. */
  private revealing: Promise<void> = Promise.resolve();
  private tickHandle: number | null = null;

  /**
   * @param app - The Obsidian app.
   * @param annotations - Annotation service.
   * @param cursor - Agent cursor service.
   * @param notes - Note access (to find editors).
   * @param settings - Returns the current settings.
   * @param references - Passages attached to chat drafts (highlighted in notes).
   */
  constructor(
    private readonly app: App,
    private readonly annotations: AnnotationService,
    private readonly cursor: CursorService,
    private readonly notes: NoteAccess,
    private readonly settings: () => TephraSettings,
    private readonly references: ReferenceStore,
  ) {}

  /** Starts the timer that expires pings and fades the cursor. */
  start(): void {
    this.tickHandle = window.setInterval(() => this.refreshAll(), 1000);
  }

  /** Stops the timer. */
  stop(): void {
    if (this.tickHandle !== null) {
      window.clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
    for (const entry of this.views.values()) {
      if (entry.reportTimer !== null) {
        window.clearTimeout(entry.reportTimer);
      }
    }
  }

  /**
   * Registers an editor (called by the editor plugin).
   *
   * @param view - The editor.
   * @param path - Path of the note it shows.
   */
  attach(view: EditorView, path: string | null): void {
    this.views.set(view, { path, signature: '', reportTimer: null, lastCursorRevision: 0 });
    this.requestRefresh(view, true);
  }

  /**
   * Unregisters an editor, flushing pending position reports.
   *
   * @param view - The editor.
   */
  detach(view: EditorView): void {
    const entry = this.views.get(view);
    if (entry?.reportTimer !== null && entry?.reportTimer !== undefined) {
      window.clearTimeout(entry.reportTimer);
      this.reportNow(view);
    }
    this.views.delete(view);
  }

  /**
   * Stores the positions every editor has mapped but not reported yet, so a
   * write that follows right after typing checks against current anchors.
   */
  flushPositionReports(): void {
    for (const [view, entry] of this.views) {
      if (entry.reportTimer !== null) {
        window.clearTimeout(entry.reportTimer);
        entry.reportTimer = null;
        this.reportNow(view);
      }
    }
  }

  /**
   * Redraws all editors that show a note.
   *
   * @param path - Vault path.
   */
  refreshPath(path: string): void {
    for (const [view, entry] of this.views) {
      if (entry.path === path) {
        this.requestRefresh(view, false);
      }
    }
  }

  /** Redraws every registered editor. */
  refreshAll(): void {
    for (const view of this.views.keys()) {
      this.requestRefresh(view, false);
    }
  }

  /**
   * Schedules a redraw outside the current update cycle.
   *
   * @param view - The editor.
   * @param reanchor - Ignore mapped positions and locate everything from anchors.
   */
  requestRefresh(view: EditorView, reanchor: boolean): void {
    window.setTimeout(() => this.refreshNow(view, reanchor), 0);
  }

  /**
   * Schedules a position report after the user edited the document.
   *
   * @param view - The editor.
   */
  schedulePositionReport(view: EditorView): void {
    const entry = this.views.get(view);
    if (!entry) {
      return;
    }
    if (entry.reportTimer !== null) {
      window.clearTimeout(entry.reportTimer);
    }
    entry.reportTimer = window.setTimeout(() => {
      entry.reportTimer = null;
      this.reportNow(view);
    }, REPORT_DELAY_MS);
  }

  private refreshNow(view: EditorView, reanchor: boolean): void {
    const entry = this.views.get(view);
    if (!entry || !view.dom.isConnected) {
      return;
    }
    const layerState = view.state.field(annotationLayerField, false);
    if (!layerState) {
      return;
    }
    if (!entry.path) {
      if (layerState.items.length > 0) {
        view.dispatch({ effects: setItemsEffect.of({ path: '', items: [], options: this.options() }) });
      }
      return;
    }
    const doc = view.state.doc.toString();
    const useMapped = !reanchor && !layerState.needsReanchor && layerState.path === entry.path;
    const mapped = new Map<string, ReportedPosition>();
    if (useMapped) {
      for (const item of layerState.items) {
        mapped.set(item.id, { id: item.id, from: item.from, to: item.to, revision: item.revision });
      }
    }
    const items = this.annotations.renderItems(entry.path, doc, mapped);
    const cursorItem = this.cursorItem(entry.path, doc, mapped);
    if (cursorItem) {
      items.push(cursorItem);
    }
    items.push(...this.referenceItems(entry.path, doc, mapped));
    const options = this.options();
    const signature = JSON.stringify([entry.path, items, options]);
    if (signature === entry.signature && !layerState.needsReanchor) {
      return;
    }
    entry.signature = signature;
    view.dispatch({ effects: setItemsEffect.of({ path: entry.path, items, options }) });

    if (cursorItem && cursorItem.revision !== entry.lastCursorRevision) {
      entry.lastCursorRevision = cursorItem.revision;
      if (this.settings().followAgent) {
        view.dispatch({ effects: EditorView.scrollIntoView(cursorItem.from, { y: 'nearest', yMargin: 80 }) });
      }
    }
  }

  private cursorItem(path: string, doc: string, mapped: Map<string, ReportedPosition>): RenderItem | null {
    const now = Date.now();
    const cursor = this.cursor.get(path, now);
    if (!cursor) {
      return null;
    }
    const tracked = mapped.get(CURSOR_ID);
    const range = tracked && tracked.revision === cursor.revision ? tracked : resolveAnchor(doc, cursor.anchor);
    if (!range) {
      return null;
    }
    return {
      id: CURSOR_ID,
      label: '',
      kind: 'cursor',
      from: range.from,
      to: range.to,
      revision: cursor.revision,
      text: cursor.label,
      secondary: '',
      note: '',
      outdated: false,
      revertible: false,
      idle: now >= cursor.idleAt,
    };
  }

  private referenceItems(path: string, doc: string, mapped: Map<string, ReportedPosition>): RenderItem[] {
    const items: RenderItem[] = [];
    for (const reference of this.references.forNote(path)) {
      // Mapped positions follow the user's typing; the anchor is the fallback.
      const range = mapped.get(reference.id) ?? resolveAnchor(doc, reference.anchor);
      if (!range) {
        continue;
      }
      items.push({
        id: reference.id,
        label: '',
        kind: 'reference',
        from: range.from,
        to: range.to,
        revision: 0,
        text: '',
        secondary: '',
        note: '',
        outdated: false,
        revertible: false,
        idle: false,
      });
    }
    return items;
  }

  /**
   * Anchors a pending passage to the text the user sees in the editor where
   * it was selected, so it follows typing inside it. Reads only that open
   * editor, never the file: the passage may come from a note that is not
   * shared with the agent.
   *
   * @param path - Note path.
   * @param id - Passage id.
   * @returns The anchor, or `null` if the note is not open or the passage is empty.
   */
  referenceAnchor(path: string, id: string): TextAnchor | null {
    for (const [view, entry] of this.views) {
      if (entry.path !== path) {
        continue;
      }
      const item = view.state.field(annotationLayerField, false)?.items.find((candidate) => candidate.id === id);
      if (item && item.to > item.from && item.to <= view.state.doc.length) {
        return createAnchor(view.state.doc.toString(), item.from, item.to);
      }
    }
    return null;
  }

  private reportNow(view: EditorView): void {
    const entry = this.views.get(view);
    const layerState = view.state.field(annotationLayerField, false);
    if (!entry?.path || !layerState || layerState.path !== entry.path || layerState.needsReanchor) {
      return;
    }
    const doc = view.state.doc.toString();
    const positions: ReportedPosition[] = [];
    for (const item of layerState.items) {
      if (item.id === CURSOR_ID) {
        this.cursor.updatePosition(entry.path, doc, item.from, item.to, item.revision);
      } else if (item.kind !== 'reference') {
        positions.push({ id: item.id, from: item.from, to: item.to, revision: item.revision });
      }
    }
    this.annotations.reportPositions(entry.path, doc, positions);
  }

  /**
   * Subscribes to notes Tephra opens itself (a passage, a link or a shared
   * note clicked in the chat). Called before the note opens, so the chat can
   * stay on its own note instead of following.
   *
   * @param callback - Receives the path of the note about to open.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onNavigate(callback: (path: string) => void): EventRef {
    return this.events.on('navigate', (...data: unknown[]) => callback(data[0] as string));
  }

  /**
   * Subscribes to the end of such a navigation, once the note is shown.
   * Bringing a note's open tab to the front does not tell Obsidian's own
   * events which note is shown now.
   *
   * @param callback - Called with the path of the note now shown.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onNavigated(callback: (path: string) => void): EventRef {
    return this.events.on('navigated', (...data: unknown[]) => callback(data[0] as string));
  }

  /**
   * Opens a note from a link or path the chat shows, like a click on a link
   * in a note (a heading after `#` is scrolled to).
   *
   * @param linktext - Vault path or link text.
   * @param sourcePath - Note the link text resolves against.
   * @param newTab - Open it in a new tab.
   */
  async openNote(linktext: string, sourcePath: string, newTab = false): Promise<void> {
    const direct = this.app.vault.getAbstractFileByPath(linktext);
    const file = direct instanceof TFile ? direct : this.app.metadataCache.getFirstLinkpathDest(getLinkpath(linktext), sourcePath);
    if (file) {
      this.events.trigger('navigate', file.path);
    }
    await this.app.workspace.openLinkText(linktext, sourcePath, newTab ? 'tab' : false);
    if (file) {
      this.events.trigger('navigated', file.path);
    }
  }

  /**
   * The tab that shows the note, also a background tab restored after a
   * restart or one in another window: an editor first, otherwise another
   * view of it, such as a Kanban board. Panes that follow the open note, like
   * the outline, are not meant for navigation and never count; nor does
   * another plugin's view in a sidebar, which the user keeps there as it is.
   */
  private async leafShowing(path: string): Promise<WorkspaceLeaf | null> {
    const workspace = this.app.workspace;
    const candidates: WorkspaceLeaf[] = [];
    workspace.iterateAllLeaves((leaf) => {
      const state = leaf.getViewState();
      const root = leaf.getRoot();
      const inSidebar = root === workspace.leftSplit || root === workspace.rightSplit;
      // A block body on purpose: a truthy result would stop the iteration.
      if (state.state?.file === path && (!inSidebar || state.type === 'markdown')) {
        candidates.push(leaf);
      }
    });
    for (const leaf of candidates) {
      // A background tab has no view yet that could tell what it shows.
      await leaf.loadIfDeferred();
    }
    const shows = (leaf: WorkspaceLeaf): boolean => leaf.view instanceof FileView && leaf.view.navigation && leaf.view.file?.path === path;
    return candidates.find((leaf) => shows(leaf) && leaf.view instanceof MarkdownView) ?? candidates.find(shows) ?? null;
  }

  /**
   * Shows a Markdown note in Obsidian's editor instead of another plugin's
   * view of it, such as a Kanban board: annotations are drawn only in the
   * editor. Such plugins turn each request for an editor on their notes into
   * their own view, so the editor is opened first and the note loaded into
   * it afterwards. The other plugin's menu switches back.
   */
  private async showInEditor(leaf: WorkspaceLeaf, file: TFile): Promise<void> {
    const previous = leaf.getViewState();
    const view = new MarkdownView(leaf);
    try {
      await leaf.open(view);
      await view.setState({ file: file.path, mode: 'source' }, { history: false });
    } catch (error) {
      console.warn('[tephra] The note could not be shown in the editor', error);
    }
    if (leaf.view === view && view.file?.path === file.path) {
      // What Obsidian does after its own view changes: other views and the saved layout catch up.
      this.app.workspace.trigger('layout-change');
      this.app.workspace.requestSaveLayout();
      new Notice(t('notice.shownInEditor', { title: file.basename }));
      return;
    }
    // Obsidian catches a failed load itself and leaves an empty editor: the other plugin's view comes back instead,
    // as a step back (popstate), so the empty editor does not end up in the tab's history.
    const restore: ViewState & { popstate: boolean } = { ...previous, popstate: true };
    try {
      await leaf.setViewState(restore);
    } catch (error) {
      console.warn('[tephra] The previous view could not be restored', error);
    }
    new Notice(t('notice.otherView', { title: file.basename }));
  }

  private options(): { showChanges: boolean; commentsExpanded: boolean; agentName: string } {
    const settings = this.settings();
    return { showChanges: settings.showChanges, commentsExpanded: settings.commentsExpanded, agentName: settings.agentName || 'Agent' };
  }

  /**
   * Opens the note of a chat target, scrolls to the passage and flashes it.
   * Expired pings are shown again; collapsed comments are expanded, and
   * without a margin column the cards of suggestions and changes open too.
   *
   * @param target - Where to go.
   */
  reveal(target: ChatTarget): Promise<void> {
    // One at a time: a second click while a note moves into the editor would find it half done.
    const run = this.revealing.then(() => this.revealNow(target));
    this.revealing = run.catch(() => undefined);
    return run;
  }

  private async revealNow(target: ChatTarget): Promise<void> {
    const file = this.notes.getFile(target.path);
    if (!file) {
      new Notice(t('notice.noteMissing'));
      return;
    }
    this.events.trigger('navigate', target.path);
    let leaf = await this.leafShowing(target.path);
    if (!leaf) {
      // The current tab, unless it is pinned or a pane that follows the open note: then a new one.
      leaf = this.app.workspace.getLeaf(false);
      await leaf.openFile(file);
    }
    await this.app.workspace.revealLeaf(leaf);
    if (!(leaf.view instanceof MarkdownView) && noteKindOf(file.path) === 'markdown') {
      await this.showInEditor(leaf, file);
    }
    this.events.trigger('navigated', target.path);
    const markdownView = leaf.view instanceof MarkdownView ? leaf.view : null;
    if (!markdownView) {
      return;
    }
    if (markdownView.getMode() === 'preview') {
      await markdownView.setState({ ...markdownView.getState(), mode: 'source' }, { history: false });
    }
    const cm = this.notes.codeMirrorOf(markdownView);
    if (!cm) {
      return;
    }

    if (target.annotationId) {
      const owned = this.annotations.find(target.annotationId);
      if (owned?.annotation.kind === 'ping' && !this.annotations.isActive(owned.annotation)) {
        this.annotations.reshowPing(owned.annotation.id);
      }
    }
    if (!this.views.has(cm)) {
      this.attach(cm, target.path);
    }
    this.refreshNow(cm, false);
    const layerState = cm.state.field(annotationLayerField, false);
    if (!layerState) {
      return;
    }

    const doc = cm.state.doc.toString();
    let range: { from: number; to: number } | null = null;
    if (target.annotationId) {
      const item = layerState.items.find((i) => i.id === target.annotationId);
      if (item) {
        range = { from: item.from, to: item.to };
      } else {
        const owned = this.annotations.find(target.annotationId);
        range = owned ? resolveAnchor(doc, owned.annotation.anchor) : null;
        if (owned?.annotation.orphaned) {
          new Notice(t('notice.annotationOrphaned', { label: owned.annotation.label }));
        }
      }
    } else if (target.anchor) {
      range = resolveAnchor(doc, target.anchor);
    }
    if (!range) {
      return;
    }
    const effects = [EditorView.scrollIntoView(range.from, { y: 'center' }), flashEffect.of({ from: range.from, to: Math.max(range.to, range.from) })];
    const item = target.annotationId ? layerState.items.find((candidate) => candidate.id === target.annotationId) : undefined;
    // In the margin column only a comment's card opens further; without it every card opens below its line.
    if (item && hasCard(item, layerState.options) && !isExpanded(layerState, item) && (item.kind === 'comment' || layerState.layout === 'inline')) {
      effects.push(toggleExpandedEffect.of(item.id));
    }
    cm.dispatch({ effects });
    window.setTimeout(() => {
      if (cm.dom.isConnected) {
        cm.dispatch({ effects: flashEffect.of(null) });
      }
    }, FLASH_MS);
  }
}
