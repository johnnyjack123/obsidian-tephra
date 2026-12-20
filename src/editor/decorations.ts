import type { EditorState, Extension, Range } from '@codemirror/state';
import { Decoration, EditorView, layer, type DecorationSet, type LayerMarker } from '@codemirror/view';
import { t } from '../i18n';
import { annotationLayerField, setItemsEffect, type RenderItem } from './state';
import {
  ChangeBadgeWidget,
  ChangeCardWidget,
  CommentCardWidget,
  CommentMarkerWidget,
  PingWidget,
  SuggestionCardWidget,
  SuggestionInlineWidget,
  type EditorActions,
} from './widgets';

const INLINE_SUGGESTION_MAX = 120;

function mark(cls: string, item: RenderItem): Decoration {
  return Decoration.mark({ class: cls, attributes: { 'data-tephra-id': item.id } });
}

function buildDecorations(state: EditorState, actions: EditorActions): DecorationSet {
  const layerState = state.field(annotationLayerField);
  const { options, toggled } = layerState;
  const docLength = state.doc.length;
  const ranges: Array<Range<Decoration>> = [];

  for (const item of layerState.items) {
    const from = Math.min(item.from, docLength);
    const to = Math.min(Math.max(item.to, from), docLength);
    const lineEnd = state.doc.lineAt(to).to;
    switch (item.kind) {
      case 'comment': {
        const expanded = options.commentsExpanded !== toggled.has(item.id);
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--comment', item).range(from, to));
        }
        ranges.push(Decoration.widget({ widget: new CommentMarkerWidget(item, options.agentName, expanded), side: 1 }).range(to));
        if (expanded) {
          ranges.push(Decoration.widget({ widget: new CommentCardWidget(item, options.agentName, actions), side: 2, block: true }).range(lineEnd));
        }
        break;
      }
      case 'ping':
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--ping', item).range(from, to));
        }
        ranges.push(Decoration.widget({ widget: new PingWidget(item, options.agentName, actions), side: -1 }).range(from));
        break;
      case 'suggestion': {
        if (to > from) {
          ranges.push(mark(`tephra-mark tephra-mark--suggestion-old${item.outdated ? ' is-outdated' : ''}`, item).range(from, to));
        }
        const block = item.text.includes('\n') || item.text.length > INLINE_SUGGESTION_MAX;
        if (block) {
          ranges.push(Decoration.widget({ widget: new SuggestionCardWidget(item, options.agentName, actions), side: 2, block: true }).range(lineEnd));
        } else {
          ranges.push(Decoration.widget({ widget: new SuggestionInlineWidget(item, options.agentName, actions), side: 1 }).range(to));
        }
        break;
      }
      case 'change': {
        if (!options.showChanges) {
          break;
        }
        const expanded = toggled.has(item.id);
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--change', item).range(from, to));
        }
        ranges.push(Decoration.widget({ widget: new ChangeBadgeWidget(item, options.agentName, expanded), side: 1 }).range(to));
        if (expanded) {
          ranges.push(Decoration.widget({ widget: new ChangeCardWidget(item, options.agentName, actions), side: 2, block: true }).range(lineEnd));
        }
        break;
      }
      case 'cursor':
        if (to > from && !item.idle) {
          ranges.push(mark('tephra-mark tephra-mark--spotlight', item).range(from, to));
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
  return EditorView.decorations.compute([annotationLayerField], (state) => buildDecorations(state, actions));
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
    const el = document.createElement('div');
    el.className = 'tephra-agent-caret';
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
