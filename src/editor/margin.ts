import type { Extension } from '@codemirror/state';
import { BlockType, EditorView, ViewPlugin, type BlockInfo, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { Platform } from 'obsidian';
import { windowOf } from '../ui/dom';
import { chooseLayout, stackEntries } from './marginLayout';
import { NoteBlocks, type TableCell } from './previewRegion';
import { activeItemId, annotationLayerField, hasCard, isExpanded, isPreviewing, itemAtCursor, setActiveEffect, setLayoutEffect, type CardLayout, type RenderItem } from './state';
import { buildCard, buildMarker, DrawnBlockWidget, PreviewBlockWidget, releaseCard, syncPreviewButton, type EditorActions } from './widgets';

/** Narrowest text column that still gets a margin column beside it, in pixels. */
const MIN_TEXT_WIDTH = 440;
/** Space between two cards or markers, in pixels. */
const CARD_GAP = 8;
const MARKER_GAP = 2;
/** Where a connector meets its card, measured from the card's top, in pixels. */
const LINK_OFFSET = 16;
/** Room between a framed table cell or block and its frame. */
const OUTLINE_PAD = 3;
/** Marks a card or marker that is not placed yet; it stays hidden until it is. */
const UNPLACED = 'is-unplaced';

interface Entry {
  el: HTMLElement;
  link: SVGPathElement | null;
  signature: string;
}

interface Measured {
  id: string;
  anchor: number;
  height: number;
  /** End of the passage, where the connector starts; `null` outside the drawn part of the note. */
  end: { x: number; y: number } | null;
  /** What stands for a passage Obsidian hides in a table, callout or diagram: its cells or the whole block. */
  host: Box | null;
}

/** A rectangle in the coordinates of the editor's scroller. */
interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** A rectangle in window coordinates. */
interface ClientBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

interface Measurement {
  wanted: CardLayout;
  inset: number;
  entries: Measured[];
  textRight: number;
  marginLeft: number;
  markerLeft: number;
  gap: number;
}

/**
 * Tells whether a line block is a widget another extension draws in place of
 * the text (Obsidian's tables, callouts, diagrams and embeds), as opposed to
 * text lines, a preview of this plugin, or a passage it draws with the
 * suggestions in it.
 */
function isForeignBlock(block: BlockInfo): boolean {
  return block.type === BlockType.WidgetRange && block.widget !== null && !(block.widget instanceof PreviewBlockWidget || block.widget instanceof DrawnBlockWidget);
}

/**
 * Measures what a passage hidden in a block widget stands for on screen: the
 * table cells it is in, or else the drawn block. Measured from the drawn
 * elements, since a table that was just drawn again can differ from the
 * heights the editor keeps.
 *
 * @returns Window coordinates, or `null` while the block is not drawn.
 */
function hiddenPassageBox(view: EditorView, block: BlockInfo, blocks: NoteBlocks, from: number, to: number): ClientBox | null {
  const { node, offset } = view.domAtPos(block.from);
  const widget = node === view.contentDOM ? view.contentDOM.children.item(offset) : null;
  if (!widget || widget.getAttribute('contenteditable') !== 'false' || view.posAtDOM(widget) !== block.from) {
    return null;
  }
  if (block.widget instanceof DrawnBlockWidget) {
    // A block this plugin draws shows the passage as it reads first: its cells there, if it is one table, or that part.
    const current = widget.querySelector('.tephra-drawn > .tephra-preview-block') ?? widget;
    const tables = current.querySelectorAll('table');
    const table = tables.length === 1 && view.state.doc.lineAt(block.from).text.startsWith('|') ? tables.item(0) : null;
    const start = table ? blocks.tableCell(from) : null;
    const end = table ? blocks.tableCell(Math.max(from, to - 1)) : null;
    return (table && start && end ? cellsBox(table, start, end) : null) ?? current.getBoundingClientRect();
  }
  const table = widget.querySelector('table');
  if (table) {
    const start = blocks.tableCell(from);
    const end = blocks.tableCell(Math.max(from, to - 1));
    return (start && end ? cellsBox(table, start, end) : null) ?? table.getBoundingClientRect();
  }
  return (widget.querySelector('.callout') ?? widget).getBoundingClientRect();
}

/** The cells from one table cell to another: part of a row, or whole rows. */
function cellsBox(table: HTMLTableElement, start: TableCell, end: TableCell): ClientBox | null {
  const first = table.rows.item(start.row);
  const last = table.rows.item(Math.max(start.row, end.row));
  if (!first || !last) {
    return null;
  }
  if (first !== last) {
    const top = first.getBoundingClientRect();
    const bottom = last.getBoundingClientRect();
    return { left: Math.min(top.left, bottom.left), top: top.top, right: Math.max(top.right, bottom.right), bottom: bottom.bottom };
  }
  const count = first.cells.length;
  const a = first.cells.item(Math.min(start.column, count - 1));
  const b = first.cells.item(Math.min(Math.max(start.column, end.column), count - 1));
  if (!a || !b) {
    return null;
  }
  const left = a.getBoundingClientRect();
  const right = b.getBoundingClientRect();
  return { left: left.left, top: Math.min(left.top, right.top), right: right.right, bottom: Math.max(left.bottom, right.bottom) };
}

class MarginView implements PluginValue {
  private readonly column: HTMLElement;
  private readonly links: SVGSVGElement;
  /** Frame around a block that hides the active passage. */
  private readonly outline: HTMLElement;
  private readonly entries = new Map<string, Entry>();
  /** Right padding of the editor without the margin column; read while the column is off. */
  private inset = 0;
  private layoutQueued = false;
  private destroyed = false;

  constructor(private readonly view: EditorView, private readonly actions: EditorActions) {
    this.links = view.scrollDOM.createSvg('svg', { cls: 'tephra-margin-links', attr: { 'aria-hidden': 'true' } });
    this.outline = view.scrollDOM.createDiv({ cls: 'tephra-margin-outline', attr: { 'aria-hidden': 'true' } });
    this.column = view.scrollDOM.createDiv({ cls: 'tephra-margin' });
    this.column.addEventListener('mouseover', (event) => this.pointAt(event.target));
    this.column.addEventListener('mouseleave', () => this.setActive(null));
    this.column.addEventListener('focusin', (event) => this.pointAt(event.target));
    this.column.addEventListener('focusout', (event) => {
      const next = event.relatedTarget;
      if (!(next instanceof windowOf(this.column).Node) || !this.column.contains(next)) {
        this.setActive(null);
      }
    });
    this.column.addEventListener('click', (event) => this.goToPassage(event));
    this.sync();
    this.measure();
  }

  update(update: ViewUpdate): void {
    const before = update.startState.field(annotationLayerField);
    const after = update.state.field(annotationLayerField);
    if (before !== after || update.selectionSet) {
      this.sync();
    }
    if (before !== after || update.selectionSet || update.docChanged || update.geometryChanged || update.viewportChanged || update.heightChanged) {
      this.measure();
    }
  }

  destroy(): void {
    this.destroyed = true;
    for (const entry of this.entries.values()) {
      releaseCard(entry.el);
    }
    this.column.remove();
    this.links.remove();
    this.outline.remove();
    this.view.scrollDOM.style.removeProperty('--tephra-margin-inset');
  }

  /** Creates, updates and removes the cards or markers to match the items. */
  private sync(): void {
    const layer = this.view.state.field(annotationLayerField);
    const active = activeItemId(this.view.state);
    const wanted = new Set<string>();
    this.column.toggleClass('is-margin', layer.layout === 'margin');
    for (const item of layer.items) {
      if (!hasCard(item, layer.options)) {
        continue;
      }
      wanted.add(item.id);
      const expanded = isExpanded(layer, item);
      const previewing = isPreviewing(layer, item);
      // The preview button is updated in place, so switching the preview never rebuilds the card.
      const signature = JSON.stringify([layer.layout, layer.options.agentName, expanded, item.kind, item.label, item.text, item.secondary, item.note, item.outdated, item.revertible, item.edited]);
      let entry = this.entries.get(item.id);
      if (!entry || entry.signature !== signature) {
        const el = this.render(item, layer.layout, expanded, previewing);
        el.dataset.tephraId = item.id;
        if (entry) {
          // The new card starts where the old one was instead of sliding in from the top.
          for (const property of ['--tephra-margin-x', '--tephra-margin-y']) {
            const value = entry.el.style.getPropertyValue(property);
            if (value) {
              el.style.setProperty(property, value);
            }
          }
          el.addClass('is-settled');
          el.toggleClass(UNPLACED, entry.el.hasClass(UNPLACED));
          releaseCard(entry.el);
          entry.el.replaceWith(el);
          entry.el = el;
          entry.signature = signature;
        } else {
          el.addClass(UNPLACED);
          entry = { el, link: null, signature };
          this.entries.set(item.id, entry);
          this.column.appendChild(el);
        }
      }
      syncPreviewButton(entry.el, previewing);
      entry.el.toggleClass('is-active', item.id === active);
      entry.el.toggleClass('is-previewing', previewing);
      if (layer.layout === 'margin' && !entry.link) {
        entry.link = this.links.createSvg('path', { cls: 'tephra-margin-link' });
      } else if (layer.layout === 'inline' && entry.link) {
        entry.link.remove();
        entry.link = null;
      }
      entry.link?.toggleClass('is-active', item.id === active);
    }
    for (const [id, entry] of this.entries) {
      if (!wanted.has(id)) {
        releaseCard(entry.el);
        entry.el.remove();
        entry.link?.remove();
        this.entries.delete(id);
      }
    }
  }

  private render(item: RenderItem, layout: CardLayout, expanded: boolean, previewing: boolean): HTMLElement {
    const agentName = this.view.state.field(annotationLayerField).options.agentName;
    if (layout === 'inline') {
      return buildMarker(this.view, item, agentName, expanded);
    }
    // Rendered text can change the card's height after it is placed.
    const card = buildCard(this.view, item, agentName, this.actions, { placement: 'margin', expanded, previewing, onRendered: () => this.measure() });
    card.addClass('tephra-card--margin');
    return card;
  }

  private measure(): void {
    this.view.requestMeasure({
      key: this,
      read: (view) => this.read(view),
      write: (measurement) => this.write(measurement),
    });
  }

  private read(view: EditorView): Measurement {
    const layer = view.state.field(annotationLayerField);
    const scroller = view.scrollDOM;
    const win = windowOf(scroller);
    if (layer.layout === 'inline') {
      this.inset = parseFloat(win.getComputedStyle(scroller).paddingRight) || 0;
    }
    const rect = scroller.getBoundingClientRect();
    const scaleX = view.scaleX || 1;
    const scaleY = view.scaleY || 1;
    const toX = (x: number): number => (x - rect.left) / scaleX + scroller.scrollLeft;
    const toY = (y: number): number => (y - rect.top) / scaleY + scroller.scrollTop;
    const gap = parseFloat(win.getComputedStyle(this.column).getPropertyValue('--tephra-margin-gap')) || 24;
    const marginWidth = parseFloat(win.getComputedStyle(this.column).getPropertyValue('--tephra-margin-width')) || 272;

    const content = view.contentDOM.getBoundingClientRect();
    const textLeft = toX(content.left);
    const textRight = toX(content.right);
    const documentTop = toY(view.documentTop);
    const blocks = NoteBlocks.of(view.state.doc);
    const entries: Measured[] = [];
    const docLength = view.state.doc.length;
    for (const item of layer.items) {
      const entry = this.entries.get(item.id);
      if (!entry) {
        continue;
      }
      const from = Math.min(item.from, docLength);
      const to = Math.min(Math.max(item.to, from), docLength);
      const height = entry.el.offsetHeight;
      const block = view.lineBlockAt(from);
      // A block this plugin draws with the suggestions in it marks the passage itself: it gets no frame.
      const ownBlock = block.type === BlockType.WidgetRange && block.widget instanceof DrawnBlockWidget;
      if (isForeignBlock(block) || ownBlock) {
        // Inside a table, callout or diagram Obsidian draws itself the passage is hidden: its cells or the whole block stand for it.
        const drawn = hiddenPassageBox(view, block, blocks, from, to);
        const host: Box = drawn
          ? { left: toX(drawn.left), top: toY(drawn.top), width: (drawn.right - drawn.left) / scaleX, height: (drawn.bottom - drawn.top) / scaleY }
          : { left: textLeft, top: documentTop + block.top, width: textRight - textLeft, height: block.height };
        const anchor = layer.layout === 'inline' ? host.top + (Math.min(host.height, view.defaultLineHeight) - height) / 2 : host.top;
        entries.push({ id: item.id, anchor, height, end: { x: host.left + host.width, y: host.top + Math.min(LINK_OFFSET, host.height / 2) }, host: ownBlock ? null : host });
        continue;
      }
      const start = view.coordsAtPos(from, 1);
      const top = start ? toY(start.top) : documentTop + block.top;
      const endCoords = view.coordsAtPos(to, -1) ?? view.coordsAtPos(to, 1);
      // A marker sits in the middle of the first line; a card starts at its top.
      const lineHeight = start ? (start.bottom - start.top) / scaleY : view.defaultLineHeight;
      const anchor = layer.layout === 'inline' ? top + (lineHeight - height) / 2 : top;
      entries.push({ id: item.id, anchor, height, end: endCoords ? { x: toX(endCoords.right), y: toY(endCoords.bottom) } : null, host: null });
    }

    const markerWidth = entries.length > 0 ? (this.entries.values().next().value?.el.offsetWidth ?? 0) : 0;
    const markerLeft = Math.min(textRight + MARKER_GAP * 2, scroller.clientWidth - markerWidth - MARKER_GAP);
    const marginLeft = scroller.clientWidth - this.inset - marginWidth;
    const wanted = chooseLayout({
      width: scroller.clientWidth,
      inset: this.inset,
      marginWidth,
      gap,
      minTextWidth: MIN_TEXT_WIDTH,
      hasCards: this.entries.size > 0,
      phone: Platform.isPhone,
      // Only a note's own editor gets the padding that makes room for the column.
      embedded: !view.dom.matches('.view-content > .markdown-source-view.mod-cm6 > .cm-editor'),
    });
    return { wanted, inset: this.inset, entries, textRight, marginLeft, markerLeft, gap };
  }

  private write(measurement: Measurement): void {
    const layer = this.view.state.field(annotationLayerField);
    // Read by the stylesheet for the padding that makes room for the column and for the column's place.
    this.view.scrollDOM.style.setProperty('--tephra-margin-inset', `${Math.round(measurement.inset)}px`);
    if (measurement.wanted !== layer.layout) {
      this.queueLayout(measurement.wanted);
    }
    const margin = layer.layout === 'margin';
    const tops = stackEntries(measurement.entries, margin ? CARD_GAP : MARKER_GAP, margin ? itemAtCursor(this.view.state) : null);
    const active = activeItemId(this.view.state);
    let outlined: Measured | null = null;
    for (const measured of measurement.entries) {
      const entry = this.entries.get(measured.id);
      const top = tops.get(measured.id);
      if (!entry || top === undefined) {
        continue;
      }
      entry.el.style.setProperty('--tephra-margin-y', `${Math.round(top)}px`);
      if (!margin) {
        entry.el.style.setProperty('--tephra-margin-x', `${Math.round(measurement.markerLeft)}px`);
      }
      if (entry.el.hasClass(UNPLACED)) {
        // A new card (e.g. the change left by an accepted suggestion) appears at its passage instead of sliding down from the top.
        const el = entry.el;
        el.removeClass(UNPLACED);
        el.addClass('is-placing');
        windowOf(el).requestAnimationFrame(() => el.removeClass('is-placing'));
      }
      if (entry.link) {
        // A CSS path, so the line moves along with its card instead of jumping ahead of it.
        const path = linkPath(measured, top, measurement, measured.id === active);
        entry.link.style.setProperty('--tephra-link', path ? `path("${path}")` : 'none');
      }
      if (measured.id === active && measured.host) {
        outlined = measured;
      }
    }
    // The block that hides the active passage gets a frame, so it is clear what the card refers to.
    this.outline.toggleClass('is-visible', outlined !== null);
    if (outlined?.host) {
      const { left, top, width, height } = outlined.host;
      this.outline.style.setProperty('--tephra-outline-x', `${Math.round(left - OUTLINE_PAD)}px`);
      this.outline.style.setProperty('--tephra-outline-y', `${Math.round(top - OUTLINE_PAD)}px`);
      this.outline.style.setProperty('--tephra-outline-w', `${Math.round(width + 2 * OUTLINE_PAD)}px`);
      this.outline.style.setProperty('--tephra-outline-h', `${Math.round(height + 2 * OUTLINE_PAD)}px`);
    }
  }

  /** Switches the layout outside the measure cycle, where dispatching is not allowed. */
  private queueLayout(layout: CardLayout): void {
    if (this.layoutQueued) {
      return;
    }
    this.layoutQueued = true;
    windowOf(this.view.dom).setTimeout(() => {
      this.layoutQueued = false;
      if (!this.destroyed && this.view.state.field(annotationLayerField).layout !== layout) {
        this.view.dispatch({ effects: setLayoutEffect.of(layout) });
      }
    }, 0);
  }

  private pointAt(target: EventTarget | null): void {
    if (!(target instanceof windowOf(this.column).Element)) {
      return;
    }
    const id = target.closest<HTMLElement>('[data-tephra-id]')?.dataset.tephraId ?? null;
    if (id !== null) {
      this.setActive(id);
    }
  }

  /** A click on a card outside its buttons puts the cursor at its passage, which aligns the card with it. */
  private goToPassage(event: MouseEvent): void {
    const target = event.target;
    const win = windowOf(this.column);
    if (!(target instanceof win.Element) || target.closest('button, a') || !win.getSelection()?.isCollapsed) {
      return;
    }
    const id = target.closest<HTMLElement>('.tephra-card[data-tephra-id]')?.dataset.tephraId;
    const item = this.view.state.field(annotationLayerField).items.find((candidate) => candidate.id === id);
    if (!item) {
      return;
    }
    const pos = Math.min(item.from, this.view.state.doc.length);
    if (NoteBlocks.of(this.view.state.doc).inTable(pos)) {
      // Obsidian reformats a table as soon as the cursor enters it, which would change the note.
      this.view.dispatch({ effects: [EditorView.scrollIntoView(pos, { y: 'nearest', yMargin: 48 }), setActiveEffect.of(item.id)] });
      return;
    }
    this.view.dispatch({ selection: { anchor: pos } });
    this.view.focus();
  }

  private setActive(id: string | null): void {
    if (this.view.state.field(annotationLayerField).active !== id) {
      this.view.dispatch({ effects: setActiveEffect.of(id) });
    }
  }
}

/**
 * Path of the line from a passage to its card: from the edge of the text
 * beside the passage's last line to the card. For the active card it starts
 * at the end of the passage and runs along the bottom of its line, so it
 * points at the passage without underlining other text the rest of the time.
 */
function linkPath(measured: Measured, top: number, measurement: Measurement, active: boolean): string {
  if (!measured.end) {
    return '';
  }
  const { x, y } = measured.end;
  const edge = Math.max(x, measurement.textRight + measurement.gap / 2);
  const start = active ? x : edge;
  const cardY = top + LINK_OFFSET;
  const left = measurement.marginLeft;
  return `M ${Math.round(start)} ${Math.round(y)} H ${Math.round(edge)} L ${Math.round(left - measurement.gap / 3)} ${Math.round(cardY)} H ${Math.round(left)}`;
}

/**
 * Draws the cards of comments, suggestions and changes in a column beside
 * the text, joined to their passages by a thin line. Without room for the
 * column, small markers in the margin open the cards below their line.
 * Pointing at a card or its passage highlights both.
 *
 * @param actions - Callbacks for the cards' buttons.
 * @returns The CodeMirror extensions.
 */
export function marginCards(actions: EditorActions): Extension[] {
  return [
    ViewPlugin.define((view) => new MarginView(view, actions)),
    // The text column makes room for the margin column on the right.
    EditorView.editorAttributes.compute([annotationLayerField], (state): Record<string, string> =>
      state.field(annotationLayerField).layout === 'margin' ? { class: 'tephra-margin-layout' } : {},
    ),
    EditorView.domEventHandlers({
      mouseover(event, view) {
        const target = event.target;
        if (!(target instanceof windowOf(view.dom).Element)) {
          return false;
        }
        const id = target.closest<HTMLElement>('.tephra-mark[data-tephra-id], .tephra-suggestion-text, .tephra-preview, .tephra-preview-block')?.dataset.tephraId ?? null;
        const layer = view.state.field(annotationLayerField);
        const item = id === null ? null : layer.items.find((candidate) => candidate.id === id);
        const next = item && hasCard(item, layer.options) ? item.id : null;
        if (layer.active !== next) {
          view.dispatch({ effects: setActiveEffect.of(next) });
        }
        return false;
      },
      mouseleave(_event, view) {
        if (view.state.field(annotationLayerField).active !== null) {
          view.dispatch({ effects: setActiveEffect.of(null) });
        }
        return false;
      },
    }),
  ];
}
