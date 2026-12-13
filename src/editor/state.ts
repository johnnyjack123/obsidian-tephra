import { Annotation, StateEffect, StateField, type ChangeDesc, type Extension } from '@codemirror/state';
import type { AnnotationKind } from '../types';

/** Marks transactions that the plugin itself dispatched for an agent edit. */
export const agentEditAnnotation = Annotation.define<boolean>();

/** Display options pushed from the plugin settings into every editor. */
export interface DisplayOptions {
  /** Highlight text the agent changed. */
  showChanges: boolean;
  /** Show all comments expanded. */
  commentsExpanded: boolean;
  /** Name on the agent cursor. */
  agentName: string;
}

/** Something the editor should draw: an annotation, the agent cursor or a passage attached to the chat. */
export interface RenderItem {
  /** Annotation id, or {@link CURSOR_ID} for the agent cursor. */
  id: string;
  /** Short label such as `c3`. */
  label: string;
  /** What to draw. */
  kind: AnnotationKind | 'cursor' | 'reference';
  /** Start offset in the current document. */
  from: number;
  /** End offset in the current document. */
  to: number;
  /** Changes whenever the plugin moved or edited the item; mapped positions are only trusted for the same revision. */
  revision: number;
  /** Comment body, ping text, suggestion replacement, previous text of a change, or cursor label. */
  text: string;
  /** Suggestions: the text being replaced. Changes: the text now in the note. */
  secondary: string;
  /** The agent's reason for a suggestion or change. */
  note: string;
  /** Suggestion cannot be applied because the text changed. */
  outdated: boolean;
  /** Change can still be reverted (text unchanged since the edit). */
  revertible: boolean;
  /** Cursor: dimmed because the agent is idle. */
  idle: boolean;
}

/** Id used for the agent cursor item. */
export const CURSOR_ID = '__agent_cursor__';

/** Payload of {@link setItemsEffect}. */
export interface ItemsPayload {
  /** Vault path the items belong to (guards against stale updates after a file switch). */
  path: string;
  /** Items to draw. */
  items: RenderItem[];
  /** Current display options. */
  options: DisplayOptions;
}

/** Replaces all items of an editor. */
export const setItemsEffect = StateEffect.define<ItemsPayload>();

/** Expands or collapses a comment or change card. */
export const toggleExpandedEffect = StateEffect.define<string>();

/** Briefly highlights an item, e.g. after jumping to it from the chat. */
export const flashEffect = StateEffect.define<{ from: number; to: number } | null>();

/** State of the annotation layer of one editor. */
export interface AnnotationLayerState {
  /** Path the items were computed for. */
  path: string | null;
  /** Items with positions mapped through every document change. */
  items: RenderItem[];
  /** Current display options. */
  options: DisplayOptions;
  /** Ids of cards the user expanded (or collapsed, when comments are expanded by default). */
  toggled: ReadonlySet<string>;
  /** Range being flashed, if any. */
  flash: { from: number; to: number } | null;
  /** Set when a transaction replaced (almost) the whole document; positions must be re-resolved from anchors. */
  needsReanchor: boolean;
}

const DEFAULT_OPTIONS: DisplayOptions = { showChanges: true, commentsExpanded: false, agentName: 'Agent' };

/**
 * Holds the annotation items of an editor and maps their positions through
 * every edit, so markers stay attached to their text while the user types.
 */
export const annotationLayerField = StateField.define<AnnotationLayerState>({
  create: () => ({ path: null, items: [], options: DEFAULT_OPTIONS, toggled: new Set(), flash: null, needsReanchor: false }),
  update(value, tr) {
    let next = value;
    if (tr.docChanged) {
      const replacedAll = isWholeDocReplacement(tr.startState.doc.length, tr.changes);
      next = {
        ...next,
        items: next.items.map((item) => mapItem(item, tr.changes)),
        flash: next.flash ? { from: tr.changes.mapPos(next.flash.from, 1), to: tr.changes.mapPos(next.flash.to, -1) } : null,
        needsReanchor: next.needsReanchor || replacedAll,
      };
    }
    for (const effect of tr.effects) {
      if (effect.is(setItemsEffect)) {
        next = { ...next, path: effect.value.path, items: effect.value.items, options: effect.value.options, needsReanchor: false };
      } else if (effect.is(toggleExpandedEffect)) {
        const toggled = new Set(next.toggled);
        if (toggled.has(effect.value)) {
          toggled.delete(effect.value);
        } else {
          toggled.add(effect.value);
        }
        next = { ...next, toggled };
      } else if (effect.is(flashEffect)) {
        next = { ...next, flash: effect.value };
      }
    }
    return next;
  },
});

function mapItem(item: RenderItem, changes: ChangeDesc): RenderItem {
  // Insertions at the edges stay outside the annotated range.
  const from = changes.mapPos(item.from, 1);
  const to = Math.max(from, changes.mapPos(item.to, -1));
  if (from === item.from && to === item.to) {
    return item;
  }
  return { ...item, from, to };
}

function isWholeDocReplacement(oldLength: number, changes: ChangeDesc): boolean {
  if (oldLength < 40) {
    return false;
  }
  let replaced = false;
  changes.iterChangedRanges((fromA, toA) => {
    if (toA - fromA >= oldLength * 0.9) {
      replaced = true;
    }
  });
  return replaced;
}

/**
 * Returns the extension that installs the annotation state field.
 *
 * @returns The CodeMirror extension.
 */
export function annotationStateExtension(): Extension {
  return annotationLayerField;
}
