import { Prec, type EditorState, type Extension, type Range, type Text } from '@codemirror/state';
import { Decoration, EditorView, layer, type DecorationSet, type LayerMarker } from '@codemirror/view';
import { editorLivePreviewField } from 'obsidian';
import { t } from '../i18n';
import { NoteBlocks, previewMarkdown, type DrawnPassage, type PreviewRegion, type Replacement } from './previewRegion';
import { activeItemId, annotationLayerField, isExpanded, isPreviewing, setItemsEffect, type AnnotationLayerState, type RenderItem } from './state';
import {
  CardWidget,
  ChangeRemovalWidget,
  DrawnBlockWidget,
  DrawnTextWidget,
  PingWidget,
  PreviewBlockWidget,
  PreviewTextWidget,
  SuggestionBlockWidget,
  SuggestionTextWidget,
  type EditorActions,
} from './widgets';
import { wordChanges } from '../core/wordDiff';

function mark(cls: string, item: RenderItem, active: boolean): Decoration {
  return Decoration.mark({ class: active ? `${cls} is-active` : cls, attributes: { 'data-tephra-id': item.id } });
}

/** A passage of a suggestion or change that really differs, in note offsets. */
interface ChangedPart {
  from: number;
  to: number;
  /** The text that replaces the passage. */
  text: string;
}

/**
 * Splits a suggestion into the passages it really changes, so the words it
 * keeps stay unmarked. When the note no longer holds the text the suggestion
 * was made for, the whole passage is marked as before.
 */
function suggestionParts(state: EditorState, item: RenderItem, from: number, to: number): ChangedPart[] {
  const current = state.doc.sliceString(from, to);
  const changes = item.outdated || current !== item.secondary ? [] : wordChanges(current, item.text);
  if (changes.length === 0) {
    return [{ from, to, text: item.text }];
  }
  return changes.map((change) => ({ from: from + change.from, to: from + change.to, text: item.text.slice(change.newFrom, change.newTo) }));
}

/**
 * Splits a change into the passages of new text it really wrote; a removal
 * becomes an empty part where the text was. When the text was edited since,
 * the whole passage is marked as before.
 */
function changeParts(state: EditorState, item: RenderItem, from: number, to: number): ChangedPart[] {
  const current = state.doc.sliceString(from, to);
  const changes = current === item.secondary ? wordChanges(item.text, current) : [];
  if (changes.length === 0) {
    return [{ from, to, text: current }];
  }
  return changes.map((change) => ({ from: from + change.newFrom, to: from + change.newTo, text: current.slice(change.newFrom, change.newTo) }));
}

type BlockRegion = Extract<PreviewRegion, { kind: 'block' }>;

/**
 * Where the lines go that a part of a suggestion only adds, between the
 * lines of the note: as in its preview, or else right below the line or
 * block they follow, such as a table at the end of the note.
 *
 * @returns The places, or `null` when the part replaces text, adds words
 *   inside a line, adds only blank lines, or adds lines inside a table,
 *   quote or fenced block (also one never closed) or continuing a table or
 *   quote; it is then shown in the line.
 */
function addedLines(blocks: NoteBlocks, part: ChangedPart): BlockRegion[] | null {
  // Blank lines only show as a line break in the line: as a block they would be empty. In a code block that is never
  // closed, the lines would be code.
  if (part.to > part.from || part.text.trim().length === 0 || blocks.inUnclosedCode(part.from)) {
    return null;
  }
  const regions = blocks.previewRegions(part.from, part.to, part.text);
  if (regions.every((region): region is BlockRegion => region.kind === 'block' && region.from === region.to)) {
    return regions;
  }
  const at = blocks.standaloneAfter(part.from, part.text);
  return at === null ? null : [{ kind: 'block', from: at, to: at, replacement: { from: at, to: at, text: part.text }, above: false }];
}

interface BlockPreview {
  from: number;
  to: number;
  /** For a preview that hides no text: shown above the line starting at `from` instead of below the line ending there. */
  above: boolean;
  items: RenderItem[];
  replacements: Replacement[];
}

/**
 * Shows the previewed suggestions as if they were applied. Only decorations
 * change: the note keeps its text until a suggestion is accepted. Text
 * inside a line of plain text is replaced in place; everything else is
 * shown as the rendered lines it would become, only the lines that change,
 * widened to the whole table, quote or fenced block, and merged where
 * previews meet.
 *
 * @returns The block previews, so cards can be placed below them.
 */
function pushPreviews(ranges: Array<Range<Decoration>>, state: EditorState, layerState: AnnotationLayerState, blocks: NoteBlocks, actions: EditorActions): BlockPreview[] {
  const agentName = layerState.options.agentName;
  const path = layerState.path ?? '';
  const docLength = state.doc.length;
  const inline: Array<{ item: RenderItem; from: number; to: number }> = [];
  const groups: BlockPreview[] = [];
  for (const item of layerState.items) {
    if (!isPreviewing(layerState, item)) {
      continue;
    }
    const from = Math.min(item.from, docLength);
    const to = Math.min(Math.max(item.to, from), docLength);
    for (const region of blocks.previewRegions(from, to, item.text)) {
      if (region.kind === 'inline') {
        inline.push({ item, from, to });
        continue;
      }
      let group: BlockPreview = { from: region.from, to: region.to, above: region.above, items: [item], replacements: [region.replacement] };
      for (let i = groups.length - 1; i >= 0; i--) {
        const other = groups[i];
        // Two previews that hide no text, one above a line and one below it, stay apart: merged, their lines could swap places.
        const apart = other.from === other.to && group.from === group.to && other.above !== group.above;
        if (other.from <= group.to && other.to >= group.from && !apart) {
          // Merged into the earlier group in place: many runs in one table would otherwise copy its lists again for each run.
          other.from = Math.min(other.from, group.from);
          other.to = Math.max(other.to, group.to);
          other.above = other.above && group.above;
          for (const member of group.items) {
            if (!other.items.includes(member)) {
              other.items.push(member);
            }
          }
          for (const replacement of group.replacements) {
            other.replacements.push(replacement);
          }
          groups.splice(i, 1);
          group = other;
        }
      }
      groups.push(group);
    }
  }
  for (const { item, from, to } of inline) {
    const group = groups.find((candidate) => candidate.to > candidate.from && candidate.from <= from && candidate.to >= to);
    if (group) {
      group.items.push(item);
      group.replacements.push({ from, to, text: item.text });
    } else if (to > from) {
      ranges.push(Decoration.replace({ widget: new PreviewTextWidget(item, agentName) }).range(from, to));
    } else {
      ranges.push(Decoration.widget({ widget: new PreviewTextWidget(item, agentName), side: 1 }).range(from));
    }
  }
  for (const group of groups) {
    const widget = new PreviewBlockWidget(group.items[0], agentName, path, previewMarkdown(state.doc, group.from, group.to, group.replacements), actions);
    if (group.to > group.from) {
      ranges.push(Decoration.replace({ widget, block: true }).range(group.from, group.to));
    } else {
      ranges.push(Decoration.widget({ widget, block: true, side: group.above ? -2 : 1 }).range(group.from));
    }
  }
  return groups;
}

/** A passage Obsidian draws itself, with the parts of the suggestions and changes hidden in it. */
interface DrawnGroup extends DrawnPassage {
  parts: Map<RenderItem, ChangedPart[]>;
}

/** The text between two positions with parts of a suggestion applied. */
function withParts(doc: Text, from: number, to: number, parts: readonly ChangedPart[]): string {
  let text = '';
  let pos = from;
  for (const part of [...parts].sort((a, b) => a.from - b.from)) {
    text += doc.sliceString(pos, part.from) + part.text;
    pos = part.to;
  }
  return text + doc.sliceString(pos, to);
}

/**
 * Draws the suggestions and changes hidden behind what Obsidian draws in
 * live preview (a table, callout, formula or embed) in its place while the
 * cursor is outside it, marked as in text: the passage as it reads, struck
 * through where suggestions replace it, then each suggestion's version;
 * where only changes are, the passage marked as changed. With the cursor
 * inside, Obsidian shows the text with the usual marks, and a preview there
 * shows the passage as it would read.
 *
 * @returns The parts drawn here, which get no marks of their own, and the blocks drawn, so cards go below them.
 */
function pushDrawn(
  ranges: Array<Range<Decoration>>,
  state: EditorState,
  layerState: AnnotationLayerState,
  blocks: NoteBlocks,
  previews: readonly BlockPreview[],
  changed: ReadonlyMap<RenderItem, ChangedPart[]>,
  actions: EditorActions,
): { drawnParts: Set<ChangedPart>; drawnBlocks: BlockPreview[] } {
  const drawnParts = new Set<ChangedPart>();
  const drawnBlocks: BlockPreview[] = [];
  // In source mode Obsidian draws nothing in place of the text: the marks show.
  if (state.field(editorLivePreviewField, false) !== true) {
    return { drawnParts, drawnBlocks };
  }
  const selection = state.selection.ranges;
  const groups: DrawnGroup[] = [];
  for (const [item, parts] of changed) {
    for (const part of parts) {
      const place = blocks.drawnPassage(part.from, part.to);
      if (
        !place ||
        selection.some((range) => range.from <= place.to && range.to >= place.from) ||
        previews.some((preview) => preview.from < place.to && preview.to > place.from)
      ) {
        continue;
      }
      drawnParts.add(part);
      let group: DrawnGroup = { ...place, parts: new Map([[item, [part]]]) };
      for (let i = groups.length - 1; i >= 0; i--) {
        const other = groups[i];
        if (other.from < group.to && other.to > group.from) {
          // A passage inside a line overlaps lines drawn as a block only within them.
          other.from = Math.min(other.from, group.from);
          other.to = Math.max(other.to, group.to);
          other.block = other.block || group.block;
          for (const [member, memberParts] of group.parts) {
            other.parts.set(member, [...(other.parts.get(member) ?? []), ...memberParts]);
          }
          groups.splice(i, 1);
          group = other;
        }
      }
      groups.push(group);
    }
  }
  const { doc } = state;
  const active = activeItemId(state);
  const agentName = layerState.options.agentName;
  for (const group of groups) {
    const members = [...group.parts];
    const suggestions = members.filter(([item]) => item.kind === 'suggestion');
    const first = (suggestions[0] ?? members[0])[0];
    const isActive = members.some(([item]) => item.id === active);
    if (group.block) {
      const proposals = suggestions.map(([item, parts]) => ({ item, active: item.id === active, markdown: previewMarkdown(doc, group.from, group.to, parts) }));
      const mode = suggestions.length > 0 ? 'old' : 'change';
      const widget = new DrawnBlockWidget(first, agentName, layerState.path ?? '', previewMarkdown(doc, group.from, group.to, []), mode, isActive, proposals, actions);
      ranges.push(Decoration.replace({ widget, block: true }).range(group.from, group.to));
      drawnBlocks.push({ from: group.from, to: group.to, above: false, items: members.map(([item]) => item), replacements: [] });
      continue;
    }
    const outdated = suggestions.some(([item]) => item.outdated);
    const cls = suggestions.length > 0 ? `tephra-mark tephra-mark--suggestion-old${outdated ? ' is-outdated' : ''}` : 'tephra-mark tephra-mark--change';
    const widget = new DrawnTextWidget(first, agentName, isActive ? `${cls} is-active` : cls, doc.sliceString(group.from, group.to), actions);
    ranges.push(Decoration.replace({ widget }).range(group.from, group.to));
    for (const [item, parts] of suggestions) {
      const text = withParts(doc, group.from, group.to, parts);
      if (text.length > 0) {
        ranges.push(Decoration.widget({ widget: new SuggestionTextWidget(item, agentName, item.id === active, actions, text), side: 1 }).range(group.to));
      }
    }
  }
  return { drawnParts, drawnBlocks };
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
  const blocks = NoteBlocks.of(state.doc);
  const previews = pushPreviews(ranges, state, layerState, blocks, actions);
  // The passages each suggestion and change really changes, found once.
  const changed = new Map<RenderItem, ChangedPart[]>();
  for (const item of layerState.items) {
    const from = Math.min(item.from, docLength);
    const to = Math.min(Math.max(item.to, from), docLength);
    if (item.kind === 'suggestion' && !isPreviewing(layerState, item)) {
      changed.set(item, suggestionParts(state, item, from, to));
    } else if (item.kind === 'change' && options.showChanges) {
      changed.set(item, changeParts(state, item, from, to));
    }
  }
  const { drawnParts, drawnBlocks } = pushDrawn(ranges, state, layerState, blocks, previews, changed, actions);
  // Lines suggestions add, drawn as blocks outside a preview, and the blocks drawn with the suggestions and changes in them.
  const added: BlockPreview[] = [...drawnBlocks];

  const pushCard = (item: RenderItem, to: number): void => {
    if (layerState.layout !== 'inline' || !isExpanded(layerState, item)) {
      return;
    }
    const previewing = isPreviewing(layerState, item);
    const widget = new CardWidget(item, options.agentName, actions, previewing);
    // A previewed suggestion's card follows its last preview, which can end above lines the suggestion keeps.
    // Last in the note, not in the list: merging moves groups to its end. At the same position, below comes after above.
    let own: BlockPreview | undefined;
    for (const preview of previewing ? previews : added) {
      if (preview.items.includes(item) && (!own || preview.to > own.to || (preview.to === own.to && own.above && !preview.above))) {
        own = preview;
      }
    }
    if (!previewing && own && own.to < blocks.blockEnd(to)) {
      // Added lines come before other changes of the suggestion further down: the card goes below those.
      own = undefined;
    }
    if (own && own.from === own.to && own.above) {
      ranges.push(Decoration.widget({ widget, side: -1, block: true }).range(own.from));
      return;
    }
    // Below the whole table, callout or preview: inside it the card would be hidden.
    let at = own ? own.to : blocks.blockEnd(to);
    for (const preview of [...previews, ...drawnBlocks]) {
      if (preview.from <= at && preview.to >= at) {
        at = Math.max(at, preview.to);
      }
    }
    ranges.push(Decoration.widget({ widget, side: 2, block: true }).range(at));
  };

  for (const item of layerState.items) {
    const from = Math.min(item.from, docLength);
    const to = Math.min(Math.max(item.to, from), docLength);
    const isActive = item.id === active;
    switch (item.kind) {
      case 'comment':
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--comment', item, isActive).range(from, to));
        }
        pushCard(item, to);
        break;
      case 'ping':
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--ping', item, false).range(from, to));
        }
        ranges.push(Decoration.widget({ widget: new PingWidget(item, options.agentName, actions), side: -1 }).range(from));
        break;
      case 'suggestion':
        // Previews were drawn above.
        if (!isPreviewing(layerState, item)) {
          // Only the words it changes: struck through where they go, the new words right after them.
          for (const part of changed.get(item) ?? []) {
            if (drawnParts.has(part)) {
              continue;
            }
            if (part.to > part.from) {
              ranges.push(mark(`tephra-mark tephra-mark--suggestion-old${item.outdated ? ' is-outdated' : ''}`, item, isActive).range(part.from, part.to));
            }
            if (part.text.length === 0) {
              continue;
            }
            const lines = addedLines(blocks, part);
            if (!lines) {
              ranges.push(Decoration.widget({ widget: new SuggestionTextWidget(item, options.agentName, isActive, actions, part.text), side: 1 }).range(part.to));
              continue;
            }
            // New lines as a block between the lines: as text at the end of a formula, table or callout, Obsidian's rendering could cover them.
            const drawnLines = lines.map((region) => ({ region, markdown: previewMarkdown(state.doc, region.from, region.to, [region.replacement]) }));
            if (drawnLines.some(({ markdown }) => markdown.trim().length === 0)) {
              ranges.push(Decoration.widget({ widget: new SuggestionTextWidget(item, options.agentName, isActive, actions, part.text), side: 1 }).range(part.to));
              continue;
            }
            for (const { region, markdown } of drawnLines) {
              const widget = new SuggestionBlockWidget(item, options.agentName, isActive, layerState.path ?? '', markdown, actions);
              ranges.push(Decoration.widget({ widget, block: true, side: region.above ? -2 : 1 }).range(region.from));
              // Its card goes below the lines, as below a preview.
              added.push({ from: region.from, to: region.to, above: region.above, items: [item], replacements: [region.replacement] });
            }
          }
        }
        pushCard(item, to);
        break;
      case 'change':
        if (!options.showChanges) {
          break;
        }
        for (const part of changed.get(item) ?? []) {
          if (drawnParts.has(part)) {
            continue;
          }
          if (part.to > part.from) {
            ranges.push(mark('tephra-mark tephra-mark--change', item, isActive).range(part.from, part.to));
          } else if (item.text.length > 0) {
            ranges.push(Decoration.widget({ widget: new ChangeRemovalWidget(item, options.agentName), side: 1 }).range(part.from));
          }
        }
        pushCard(item, to);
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
 * annotation items. Computed from state so block widgets are allowed, and
 * with the highest precedence so a preview, or a passage drawn with the
 * suggestions in it, covers the table, callout or formula Obsidian draws in
 * the same place.
 *
 * @param actions - Callbacks for the widgets' buttons.
 * @returns The CodeMirror extension.
 */
export function annotationDecorations(actions: EditorActions): Extension {
  return Prec.highest(EditorView.decorations.compute([annotationLayerField, 'selection', editorLivePreviewField], (state) => buildDecorations(state, actions)));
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
