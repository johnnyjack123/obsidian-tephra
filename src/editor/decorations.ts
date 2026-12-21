import type { EditorState, Extension, Range } from '@codemirror/state';
import { Decoration, EditorView, layer, type DecorationSet, type LayerMarker } from '@codemirror/view';
import { t } from '../i18n';
import { activeItemId, annotationLayerField, isExpanded, isPreviewing, setItemsEffect, type AnnotationLayerState, type RenderItem } from './state';
import { CardWidget, PingWidget, PreviewBlockWidget, PreviewTextWidget, SuggestionTextWidget, type EditorActions } from './widgets';

function mark(cls: string, item: RenderItem, active: boolean): Decoration {
  return Decoration.mark({ class: active ? `${cls} is-active` : cls, attributes: { 'data-tephra-id': item.id } });
}

/**
 * Shows a suggestion as if it were applied. Only decorations change: the
 * note keeps its text until the suggestion is accepted. Whole lines get the
 * rendered Markdown, text inside a line is shown as it would read.
 */
function pushPreview(ranges: Array<Range<Decoration>>, state: EditorState, layerState: AnnotationLayerState, item: RenderItem, from: number, to: number, actions: EditorActions): void {
  const agentName = layerState.options.agentName;
  const path = layerState.path ?? '';
  const fromLine = state.doc.lineAt(from);
  const toLine = state.doc.lineAt(to);
  if (to > from && from === fromLine.from && to === toLine.to) {
    ranges.push(Decoration.replace({ widget: new PreviewBlockWidget(item, agentName, path, actions), block: true }).range(from, to));
  } else if (to > from) {
    ranges.push(Decoration.replace({ widget: new PreviewTextWidget(item, agentName) }).range(from, to));
  } else if (item.text.includes('\n') && (from === fromLine.from || from === fromLine.to)) {
    // New lines at a line boundary: shown as a block before or after that line.
    const side = from === fromLine.to ? 1 : -1;
    ranges.push(Decoration.widget({ widget: new PreviewBlockWidget(item, agentName, path, actions), block: true, side }).range(from));
  } else {
    ranges.push(Decoration.widget({ widget: new PreviewTextWidget(item, agentName), side: 1 }).range(from));
  }
}

/**
 * Builds the decorations of all annotation items: marks on their passages,
 * the proposed text of suggestions, previews, pings, and the cards opened
 * below their line when there is no margin column.
 *
 * @param state - Editor state.
 * @param actions - Callbacks for the widgets' buttons.
 * @returns The decorations.
 */
export function buildDecorations(state: EditorState, actions: EditorActions): DecorationSet {
  const layerState = state.field(annotationLayerField);
  const { options } = layerState;
  const docLength = state.doc.length;
  const active = activeItemId(state);
  const ranges: Array<Range<Decoration>> = [];

  const pushCard = (item: RenderItem, lineEnd: number): void => {
    if (layerState.layout === 'inline' && isExpanded(layerState, item)) {
      ranges.push(Decoration.widget({ widget: new CardWidget(item, options.agentName, actions, isPreviewing(layerState, item)), side: 2, block: true }).range(lineEnd));
    }
  };

  for (const item of layerState.items) {
    const from = Math.min(item.from, docLength);
    const to = Math.min(Math.max(item.to, from), docLength);
    const lineEnd = state.doc.lineAt(to).to;
    const isActive = item.id === active;
    switch (item.kind) {
      case 'comment':
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--comment', item, isActive).range(from, to));
        }
        pushCard(item, lineEnd);
        break;
      case 'ping':
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--ping', item, false).range(from, to));
        }
        ranges.push(Decoration.widget({ widget: new PingWidget(item, options.agentName, actions), side: -1 }).range(from));
        break;
      case 'suggestion':
        if (isPreviewing(layerState, item)) {
          pushPreview(ranges, state, layerState, item, from, to, actions);
        } else {
          if (to > from) {
            ranges.push(mark(`tephra-mark tephra-mark--suggestion-old${item.outdated ? ' is-outdated' : ''}`, item, isActive).range(from, to));
          }
          if (item.text.length > 0) {
            ranges.push(Decoration.widget({ widget: new SuggestionTextWidget(item, options.agentName, isActive), side: 1 }).range(to));
          }
        }
        pushCard(item, lineEnd);
        break;
      case 'change':
        if (!options.showChanges) {
          break;
        }
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--change', item, isActive).range(from, to));
        }
        pushCard(item, lineEnd);
        break;
      case 'cursor':
        if (to > from && !item.idle) {
          ranges.push(mark('tephra-mark tephra-mark--spotlight', item, false).range(from, to));
        }
        break;
      case 'reference':
        if (to > from) {
          ranges.push(
            Decoration.mark({ class: 'tephra-mark tephra-mark--reference', attributes: { 'data-tephra-id': item.id, title: t('reference.title') } }).range(from, to),
          );
        }
        break;
    }
  }

  const flash = layerState.flash;
  if (flash) {
    const from = Math.min(flash.from, docLength);
    const to = Math.min(Math.max(flash.to, from), docLength);
    if (to > from) {
      ranges.push(Decoration.mark({ class: 'tephra-mark tephra-mark--flash' }).range(from, to));
    }
  }
  return Decoration.set(ranges, true);
}

/**
 * Provides the decorations (marks, inline widgets and block cards) for all
 * annotation items. Computed from state so block widgets are allowed.
 *
 * @param actions - Callbacks for the widgets' buttons.
 * @returns The CodeMirror extension.
 */
export function annotationDecorations(actions: EditorActions): Extension {
  return EditorView.decorations.compute([annotationLayerField, 'selection'], (state) => buildDecorations(state, actions));
}

class AgentCaretMarker implements LayerMarker {
  constructor(
    private readonly left: number,
    private readonly top: number,
    private readonly height: number,
    private readonly label: string,
    private readonly idle: boolean,
  ) {}

  draw(): HTMLElement {
    const el = createDiv({ cls: 'tephra-agent-caret' });
    el.createDiv({ cls: 'tephra-agent-caret__bar' });
    el.createDiv({ cls: 'tephra-agent-caret__label' });
    this.adjust(el);
    return el;
  }

  update(el: HTMLElement, prev: LayerMarker): boolean {
    if (!(prev instanceof AgentCaretMarker)) {
      return false;
    }
    this.adjust(el);
    return true;
  }

  eq(other: LayerMarker): boolean {
    return (
      other instanceof AgentCaretMarker &&
      other.left === this.left &&
      other.top === this.top &&
      other.height === this.height &&
      other.label === this.label &&
      other.idle === this.idle
    );
  }

  private adjust(el: HTMLElement): void {
    // Position via custom properties so the stylesheet can animate the move with a transform.
    el.style.setProperty('--tephra-caret-x', `${this.left}px`);
    el.style.setProperty('--tephra-caret-y', `${this.top}px`);
    el.style.setProperty('--tephra-caret-h', `${this.height}px`);
    el.toggleClass('is-idle', this.idle);
    const label = el.querySelector('.tephra-agent-caret__label');
    if (label) {
      label.textContent = this.label;
    }
  }
}

/**
 * Draws the agent's cursor as a separate layer above the text. It moves with
 * a smooth transition and never interferes with the user's own cursor.
 *
 * @returns The CodeMirror extension.
 */
export function agentCursorLayer(): Extension {
  return layer({
    above: true,
    class: 'tephra-cursor-layer',
    markers(view) {
      const state = view.state.field(annotationLayerField, false);
      const item = state?.items.find((i) => i.kind === 'cursor');
      if (!state || !item) {
        return [];
      }
      const pos = Math.min(item.from, view.state.doc.length);
      const coords = view.coordsAtPos(pos, 1) ?? view.coordsAtPos(pos, -1);
      if (!coords) {
        return [];
      }
      const rect = view.scrollDOM.getBoundingClientRect();
      const left = (coords.left - rect.left + view.scrollDOM.scrollLeft * view.scaleX) / view.scaleX;
      const top = (coords.top - rect.top + view.scrollDOM.scrollTop * view.scaleY) / view.scaleY;
      const height = (coords.bottom - coords.top) / view.scaleY;
      const label = item.text ? `${state.options.agentName} · ${item.text}` : state.options.agentName;
      return [new AgentCaretMarker(Math.round(left), Math.round(top), Math.round(height), label, item.idle)];
    },
    update(update) {
      return (
        update.docChanged ||
        update.viewportChanged ||
        update.geometryChanged ||
        update.transactions.some((tr) => tr.effects.some((effect) => effect.is(setItemsEffect)))
      );
    },
  });
}
