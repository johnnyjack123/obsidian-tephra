import { Annotation, StateEffect, StateField, type EditorState, type Extension, type Transaction } from '@codemirror/state';
import { onlyReformats, realignPassage } from '../core/realign';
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
  /** Comment: the agent revised its text after writing it. */
  edited?: boolean;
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

/**
 * Where an editor draws the cards of comments, suggestions and changes:
 * `margin` in a column beside the text, `inline` below their line once the
 * user opens them from the small marker in the margin.
 */
export type CardLayout = 'margin' | 'inline';

/** Switches an editor between the margin column and cards below the line. */
export const setLayoutEffect = StateEffect.define<CardLayout>();

/** Marks the item whose card the pointer or keyboard is on, or clears it with `null`. */
export const setActiveEffect = StateEffect.define<string | null>();

/** Shows a suggestion as if it were applied, or back as a suggestion. Changes only the display, never the note. */
export const togglePreviewEffect = StateEffect.define<string>();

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
  /** Set when a transaction replaced (almost) the whole document with different content; positions must be re-resolved from anchors. */
  needsReanchor: boolean;
  /** Where cards are drawn. */
  layout: CardLayout;
  /** Item whose card the pointer or keyboard is on. */
  active: string | null;
  /** Suggestions shown as if they were applied. */
  previewing: ReadonlySet<string>;
}

const DEFAULT_OPTIONS: DisplayOptions = { showChanges: true, commentsExpanded: false, agentName: 'Agent' };

/**
 * Holds the annotation items of an editor and maps their positions through
 * every edit, so markers stay attached to their text while the user types.
 */
export const annotationLayerField = StateField.define<AnnotationLayerState>({
  create: () => ({
    path: null,
    items: [],
    options: DEFAULT_OPTIONS,
    toggled: new Set(),
    flash: null,
    needsReanchor: false,
    layout: 'inline',
    active: null,
    previewing: new Set(),
  }),
  update(value, tr) {
    let next = value;
    if (tr.selection && next.active !== null) {
      // The card at the cursor takes over from the one pointed at before.
      next = { ...next, active: null };
    }
    if (tr.docChanged) {
      const replacedAll = isWholeDocReplacement(tr);
      next = {
        ...next,
        items: next.items.flatMap((item) => {
          const mapped = mapItem(item, tr);
          return mapped ? [mapped] : [];
        }),
        flash: next.flash ? { from: tr.changes.mapPos(next.flash.from, 1), to: tr.changes.mapPos(next.flash.to, -1) } : null,
        needsReanchor: next.needsReanchor || replacedAll,
        previewing: endTouchedPreviews(next, tr),
      };
    }
    for (const effect of tr.effects) {
      if (effect.is(setItemsEffect)) {
        const { items } = effect.value;
        next = {
          ...next,
          path: effect.value.path,
          items,
          options: effect.value.options,
          needsReanchor: false,
          active: next.active !== null && items.some((item) => item.id === next.active) ? next.active : null,
          previewing: keepPreviews(next.previewing, items),
        };
      } else if (effect.is(setLayoutEffect)) {
        next = { ...next, layout: effect.value };
      } else if (effect.is(setActiveEffect)) {
        next = { ...next, active: effect.value };
      } else if (effect.is(togglePreviewEffect)) {
        const previewing = new Set(next.previewing);
        if (previewing.has(effect.value)) {
          previewing.delete(effect.value);
        } else {
          previewing.add(effect.value);
        }
        next = { ...next, previewing };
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

/** Drops previews of suggestions that are gone, so a new suggestion never starts in preview. */
function keepPreviews(previewing: ReadonlySet<string>, items: readonly RenderItem[]): ReadonlySet<string> {
  if (previewing.size === 0) {
    return previewing;
  }
  const kept = new Set(items.filter((item) => item.kind === 'suggestion' && previewing.has(item.id)).map((item) => item.id));
  return kept.size === previewing.size ? previewing : kept;
}

/**
 * Tells whether an item gets a card: comments, suggestions, and changes
 * while changes are shown.
 *
 * @param item - The item.
 * @param options - Current display options.
 * @returns `true` if the item has a card.
 */
export function hasCard(item: RenderItem, options: DisplayOptions): boolean {
  return item.kind === 'comment' || item.kind === 'suggestion' || (item.kind === 'change' && options.showChanges);
}

/**
 * Tells whether the card of an item is open. Comments follow the setting
 * "show comments expanded" unless the user toggled them; suggestions and
 * changes start closed.
 *
 * @param layer - Annotation layer state.
 * @param item - The item.
 * @returns `true` if the card is open.
 */
export function isExpanded(layer: AnnotationLayerState, item: RenderItem): boolean {
  if (item.kind === 'comment') {
    return layer.options.commentsExpanded !== layer.toggled.has(item.id);
  }
  return layer.toggled.has(item.id);
}

/**
 * Tells whether a suggestion is shown as if it were applied. An outdated
 * suggestion is never previewed: its text no longer matches the note.
 *
 * @param layer - Annotation layer state.
 * @param item - The item.
 * @returns `true` while the preview is shown.
 */
export function isPreviewing(layer: AnnotationLayerState, item: RenderItem): boolean {
  return item.kind === 'suggestion' && !item.outdated && layer.previewing.has(item.id);
}

/**
 * Returns the item whose card is highlighted: the one under the pointer or
 * keyboard focus, otherwise the innermost passage that contains the cursor.
 *
 * @param state - Editor state.
 * @returns Item id, or `null`.
 */
export function activeItemId(state: EditorState): string | null {
  const layer = state.field(annotationLayerField, false);
  if (!layer) {
    return null;
  }
  return layer.active ?? itemAtCursor(state);
}

/**
 * Returns the innermost passage with a card that contains the cursor. Its
 * card is aligned with the passage; pointing at a card only highlights it,
 * so cards never move under the pointer.
 *
 * @param state - Editor state.
 * @returns Item id, or `null`.
 */
export function itemAtCursor(state: EditorState): string | null {
  const layer = state.field(annotationLayerField, false);
  if (!layer) {
    return null;
  }
  const head = state.selection.main.head;
  let best: RenderItem | null = null;
  for (const item of layer.items) {
    if (!hasCard(item, layer.options) || head < item.from || head > item.to) {
      continue;
    }
    if (!best || item.to - item.from < best.to - best.from) {
      best = item;
    }
  }
  return best?.id ?? null;
}

/**
 * Maps an item through a transaction.
 *
 * @returns The moved item, or `null` for an insertion point that a change
 *   swallowed and that cannot be placed again: drawing it, or writing there,
 *   would use a guessed position.
 */
function mapItem(item: RenderItem, tr: Transaction): RenderItem | null {
  const changes = tr.changes;
  // Insertions at the edges stay outside the annotated range.
  let from = changes.mapPos(item.from, 1);
  let to = Math.max(from, changes.mapPos(item.to, -1));
  if (from === item.from && to === item.to) {
    return item;
  }
  let lost = false;
  changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
    const startInside = fromA < item.from && item.from < toA;
    const endInside = fromA < item.to && item.to < toA;
    if (!startInside && !endInside) {
      return;
    }
    // The change replaced text around an end of the passage; if it only reformats it (Obsidian padding a table), that end is found in it again.
    const before = tr.startState.doc.sliceString(fromA, toA);
    const range = realignPassage(before, inserted.toString(), Math.max(item.from, fromA) - fromA, Math.min(item.to, toA) - fromA);
    if (!range) {
      lost = true;
      return;
    }
    if (startInside) {
      from = fromB + range.from;
    }
    if (endInside) {
      to = fromB + range.to;
    }
  });
  if (lost && item.from === item.to) {
    return null;
  }
  return { ...item, from, to: Math.max(from, to) };
}

/**
 * Ends the preview of suggestions whose text the user edits: the edit lands
 * in the note's text, which the preview hides.
 */
function endTouchedPreviews(layer: AnnotationLayerState, tr: Transaction): ReadonlySet<string> {
  if (layer.previewing.size === 0 || tr.annotation(agentEditAnnotation)) {
    return layer.previewing;
  }
  const kept = new Set(layer.previewing);
  for (const item of layer.items) {
    if (kept.has(item.id) && tr.changes.touchesRange(item.from, item.to) !== false) {
      kept.delete(item.id);
    }
  }
  return kept.size === layer.previewing.size ? layer.previewing : kept;
}

/**
 * Tells whether a transaction replaced (almost) the whole document with
 * different content. A replacement that only reformats it, such as Obsidian
 * padding a note that is mostly one table, is followed like any other.
 */
function isWholeDocReplacement(tr: Transaction): boolean {
  const oldLength = tr.startState.doc.length;
  if (oldLength < 40) {
    return false;
  }
  let replaced = false;
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    if (!replaced && toA - fromA >= oldLength * 0.9 && !onlyReformats(tr.startState.doc.sliceString(fromA, toA), inserted.toString())) {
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
