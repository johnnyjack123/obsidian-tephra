import type { Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { Platform } from 'obsidian';
import { windowOf } from '../ui/dom';
import { chooseLayout, stackEntries } from './marginLayout';
import { activeItemId, annotationLayerField, hasCard, isExpanded, isPreviewing, itemAtCursor, setActiveEffect, setLayoutEffect, type CardLayout, type RenderItem } from './state';
import { buildCard, buildMarker, type EditorActions } from './widgets';

/** Narrowest text column that still gets a margin column beside it, in pixels. */
const MIN_TEXT_WIDTH = 440;
/** Space between two cards or markers, in pixels. */
const CARD_GAP = 8;
const MARKER_GAP = 2;
/** Where a connector meets its card, measured from the card's top, in pixels. */
const LINK_OFFSET = 16;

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

class MarginView implements PluginValue {
  private readonly column: HTMLElement;
  private readonly links: SVGSVGElement;
  private readonly entries = new Map<string, Entry>();
  /** Right padding of the editor without the margin column; read while the column is off. */
  private inset = 0;
  private layoutQueued = false;
  private destroyed = false;

  constructor(private readonly view: EditorView, private readonly actions: EditorActions) {
    this.links = view.scrollDOM.createSvg('svg', { cls: 'tephra-margin-links', attr: { 'aria-hidden': 'true' } });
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
    this.column.remove();
    this.links.remove();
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
      const signature = JSON.stringify([layer.layout, layer.options.agentName, expanded, previewing, item.kind, item.label, item.text, item.secondary, item.note, item.outdated, item.revertible]);
      let entry = this.entries.get(item.id);
      if (!entry || entry.signature !== signature) {
        const el = this.render(item, layer.layout, expanded, previewing);
        el.dataset.tephraId = item.id;
        if (entry) {
          entry.el.replaceWith(el);
          entry.el = el;
          entry.signature = signature;
        } else {
          entry = { el, link: null, signature };
          this.entries.set(item.id, entry);
          this.column.appendChild(el);
        }
      }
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
    const card = buildCard(this.view, item, agentName, this.actions, { placement: 'margin', expanded, previewing });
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

    const entries: Measured[] = [];
    const docLength = view.state.doc.length;
    for (const item of layer.items) {
      const entry = this.entries.get(item.id);
      if (!entry) {
        continue;
      }
      const from = Math.min(item.from, docLength);
      const to = Math.min(Math.max(item.to, from), docLength);
      const start = view.coordsAtPos(from, 1);
      const top = start ? toY(start.top) : toY(view.documentTop) + view.lineBlockAt(from).top / scaleY;
      const endCoords = view.coordsAtPos(to, -1) ?? view.coordsAtPos(to, 1);
      // A marker sits in the middle of the first line; a card starts at its top.
      const lineHeight = start ? (start.bottom - start.top) / scaleY : view.defaultLineHeight;
      const height = entry.el.offsetHeight;
      const anchor = layer.layout === 'inline' ? top + (lineHeight - height) / 2 : top;
      entries.push({ id: item.id, anchor, height, end: endCoords ? { x: toX(endCoords.right), y: toY(endCoords.bottom) } : null });
    }

    const content = view.contentDOM.getBoundingClientRect();
    const textRight = toX(content.right);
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
      if (entry.link) {
        entry.link.setAttr('d', linkPath(measured, top, measurement, measured.id === active));
      }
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
    this.view.dispatch({ selection: { anchor: Math.min(item.from, this.view.state.doc.length) } });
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
