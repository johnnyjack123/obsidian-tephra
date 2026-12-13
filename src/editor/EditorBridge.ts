import { EditorView } from '@codemirror/view';
import { MarkdownView, Notice, type App, type WorkspaceLeaf } from 'obsidian';
import { resolveAnchor } from '../core/anchor';
import type { AnnotationService, ReportedPosition } from '../services/AnnotationService';
import type { CursorService } from '../services/CursorService';
import type { NoteAccess } from '../services/NoteAccess';
import type { ReferenceStore } from '../services/ReferenceStore';
import type { ScopedAgentSettings } from '../settings';
import { t } from '../i18n';
import type { ChatTarget } from '../types';
import { foreignAccessOf, sameForeignAccess, setForeignAccessEffect, type ForeignAccess } from './accessPanel';
import { annotationLayerField, CURSOR_ID, flashEffect, setItemsEffect, toggleExpandedEffect, type RenderItem } from './state';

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
  private tickHandle: number | null = null;

  /**
   * @param app - The Obsidian app.
   * @param annotations - Annotation service.
   * @param cursor - Agent cursor service.
   * @param notes - Note access (to find editors).
   * @param settings - Returns the current settings.
   * @param references - Passages attached to chat drafts (highlighted in notes).
   * @param foreignAccess - Lists sessions of other notes that can access a note (banner at the top).
   */
  constructor(
    private readonly app: App,
    private readonly annotations: AnnotationService,
    private readonly cursor: CursorService,
    private readonly notes: NoteAccess,
    private readonly settings: () => ScopedAgentSettings,
    private readonly references: ReferenceStore,
    private readonly foreignAccess: (path: string) => ForeignAccess[],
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
    const access = entry.path ? this.foreignAccess(entry.path) : [];
    if (!sameForeignAccess(foreignAccessOf(view), access)) {
      view.dispatch({ effects: setForeignAccessEffect.of(access) });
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
   * Returns the current range of a pending passage in an open editor.
   *
   * @param path - Note path.
   * @param id - Passage id.
   * @returns The range as drawn in the editor, or `null` if the note is not open.
   */
  referenceRange(path: string, id: string): { from: number; to: number } | null {
    for (const [view, entry] of this.views) {
      if (entry.path !== path) {
        continue;
      }
      const item = view.state.field(annotationLayerField, false)?.items.find((candidate) => candidate.id === id);
      if (item) {
        return { from: item.from, to: item.to };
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

  private options(): { showChanges: boolean; commentsExpanded: boolean; agentName: string } {
    const settings = this.settings();
    return { showChanges: settings.showChanges, commentsExpanded: settings.commentsExpanded, agentName: settings.agentName || 'Agent' };
  }

  /**
   * Opens the note of a chat target, scrolls to the passage and flashes it.
   * Expired pings are shown again; collapsed comments are expanded.
   *
   * @param target - Where to go.
   */
  async reveal(target: ChatTarget): Promise<void> {
    const file = this.notes.getFile(target.path);
    if (!file) {
      new Notice(t('notice.noteMissing'));
      return;
    }
    let leaf: WorkspaceLeaf | null = this.app.workspace.getLeavesOfType('markdown').find((l) => l.view instanceof MarkdownView && l.view.file?.path === target.path) ?? null;
    if (!leaf) {
      leaf = this.app.workspace.getMostRecentLeaf() ?? this.app.workspace.getLeaf(true);
      await leaf.openFile(file);
    }
    await this.app.workspace.revealLeaf(leaf);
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

    const doc = cm.state.doc.toString();
    let range: { from: number; to: number } | null = null;
    if (target.annotationId) {
      const item = cm.state.field(annotationLayerField).items.find((i) => i.id === target.annotationId);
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
    const owned = target.annotationId ? this.annotations.find(target.annotationId) : null;
    const layerState = cm.state.field(annotationLayerField);
    if (owned?.annotation.kind === 'comment' && !(layerState.options.commentsExpanded !== layerState.toggled.has(owned.annotation.id))) {
      effects.push(toggleExpandedEffect.of(owned.annotation.id));
    }
    cm.dispatch({ effects });
    window.setTimeout(() => {
      if (cm.dom.isConnected) {
        cm.dispatch({ effects: flashEffect.of(null) });
      }
    }, FLASH_MS);
  }
}
