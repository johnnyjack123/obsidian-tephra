import { Prec, type EditorState, type Extension, type Range, type SelectionRange, type Text } from '@codemirror/state';
import { Decoration, EditorView, layer, type DecorationSet, type LayerMarker } from '@codemirror/view';
import { editorLivePreviewField } from 'obsidian';
import { t, type MessageKey } from '../i18n';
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
function addedLines(blocks: NoteBlocks, part: ChangedPart, live: boolean): BlockRegion[] | null {
  // Blank lines only show as a line break in the line: as a block they would be empty. In a code block that is never
  // closed, the lines would be code.
  if (part.to > part.from || part.text.trim().length === 0 || blocks.inUnclosedCode(part.from)) {
    return null;
  }
  const regions = blocks.previewRegions(part.from, part.to, part.text, live);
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

/** What {@link pushPreviews} drew. */
interface Previews {
  /** The block previews, so cards can be placed below them. */
  blocks: BlockPreview[];
  /** The text previews inside lines, so no passage is drawn over them. */
  inline: Array<{ from: number; to: number }>;
}

/**
 * Shows the previewed suggestions as if they were applied. Only decorations
 * change: the note keeps its text until a suggestion is accepted. Text
 * inside a line of plain text is replaced in place; everything else is
 * shown as the rendered lines it would become, only the lines that change,
 * widened to the whole table, quote or fenced block, and merged where
 * previews meet.
 *
 * @returns The previews drawn.
 */
function pushPreviews(ranges: Array<Range<Decoration>>, state: EditorState, layerState: AnnotationLayerState, blocks: NoteBlocks, actions: EditorActions): Previews {
  const agentName = layerState.options.agentName;
  const path = layerState.path ?? '';
  const docLength = state.doc.length;
  const live = state.field(editorLivePreviewField, false) === true;
  const inline: Array<{ item: RenderItem; from: number; to: number }> = [];
  const shownInline: Array<{ from: number; to: number }> = [];
  const groups: BlockPreview[] = [];
  for (const item of layerState.items) {
    if (!isPreviewing(layerState, item)) {
      continue;
    }
    const from = Math.min(item.from, docLength);
    const to = Math.min(Math.max(item.to, from), docLength);
    for (const region of blocks.previewRegions(from, to, item.text, live)) {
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
      shownInline.push({ from, to });
    } else {
      ranges.push(Decoration.widget({ widget: new PreviewTextWidget(item, agentName), side: 1 }).range(from));
      shownInline.push({ from, to });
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
  return { blocks: groups, inline: shownInline };
}

/** A passage Obsidian draws itself, with the parts of the suggestions and changes hidden in it. */
interface DrawnGroup extends DrawnPassage {
  parts: Map<RenderItem, ChangedPart[]>;
}

/** Rows of a table beyond which a suggestion's version shows only the rows it changes, below the header. */
const FOLD_ROWS = 12;

/** Stands for the rows a folded version of a table leaves out. */
const FOLDED_ROWS = '| … |';

/** The Markdown of drawn passages and of their versions, per version of the note: it is asked for on every cursor move. */
const drawnMarkdownCache = new WeakMap<Text, Map<string, string>>();

/**
 * The Markdown a drawn block shows: the passage as it reads, or as a
 * suggestion would make it. A long table a suggestion changes shows, below
 * its header, only the rows the suggestion changes or adds, with `…` rows
 * for those left out: a copy of every row for each suggestion would be
 * slow to draw and to read.
 *
 * @param doc - The note.
 * @param group - The passage.
 * @param parts - The suggestion's parts in it; none for the passage as it reads.
 * @returns The Markdown.
 */
function drawnMarkdown(doc: Text, group: DrawnPassage, parts: readonly ChangedPart[]): string {
  let known = drawnMarkdownCache.get(doc);
  if (!known) {
    known = new Map();
    drawnMarkdownCache.set(doc, known);
  }
  const key = [`${group.from}-${group.to}`, ...parts.map((part) => `${part.from}-${part.to}-${part.text.length}:${part.text}`)].join('\n');
  let markdown = known.get(key);
  if (markdown === undefined) {
    markdown = foldedTable(doc, group, parts) ?? previewMarkdown(doc, group.from, group.to, parts);
    known.set(key, markdown);
  }
  return markdown;
}

/** A suggestion's version of a long table with only its header and the rows the suggestion changes; `null` for other passages. */
function foldedTable(doc: Text, group: DrawnPassage, parts: readonly ChangedPart[]): string | null {
  const first = doc.lineAt(group.from).number;
  const last = doc.lineAt(group.to).number;
  if (parts.length === 0 || last - first - 1 <= FOLD_ROWS) {
    return null;
  }
  for (let n = first; n <= last; n++) {
    if (!doc.line(n).text.startsWith('|')) {
      return null;
    }
  }
  // Rows a suggestion removes or joins, and lines it adds that are no rows, would not show among the rows left: the
  // table is shown whole then.
  if (parts.some((part) => doc.sliceString(part.from, part.to).includes('\n') || part.text.split('\n').slice(1).some((line) => !line.startsWith('|')))) {
    return null;
  }
  // The lines each part is on, merged where they meet; the header and delimiter lines always.
  const runs: Array<[number, number]> = [[first, first + 1]];
  for (const part of [...parts].sort((a, b) => a.from - b.from)) {
    const start = doc.lineAt(part.from).number;
    const end = doc.lineAt(part.to).number;
    const previous = runs[runs.length - 1];
    if (start <= previous[1] + 1) {
      previous[1] = Math.max(previous[1], end);
    } else {
      runs.push([start, end]);
    }
  }
  const pieces: string[] = [];
  for (const [start, end] of runs) {
    if (pieces.length > 0) {
      pieces.push(FOLDED_ROWS);
    }
    const from = doc.line(start).from;
    const to = doc.line(end).to;
    const rows = withParts(doc, from, to, parts.filter((part) => part.from >= from && part.to <= to));
    // A row emptied would split the table.
    if (rows.split('\n').some((row) => !row.startsWith('|'))) {
      return null;
    }
    pieces.push(rows);
  }
  if (runs[runs.length - 1][1] < last) {
    pieces.push(FOLDED_ROWS);
  }
  return pieces.join('\n');
}

/** The text between two positions with parts of a suggestion applied. */
function withParts(doc: Text, from: number, to: number, parts: readonly ChangedPart[]): string {
  let text = '';
  let pos = from;
  for (const part of [...parts].sort((a, b) => a.from - b.from)) {
    text += doc.sliceString(pos, Math.max(pos, part.from)) + part.text;
    pos = Math.max(pos, part.to);
  }
  return text + doc.sliceString(Math.min(pos, to), to);
}

/**
 * Tells whether a part lies in a drawn passage: it overlaps it, or adds or
 * removes text inside it. A block also covers its edges, so text added at
 * the end of its last line is hidden too.
 */
function touches(place: DrawnPassage, part: { from: number; to: number }): boolean {
  if (part.to > part.from) {
    return part.from < place.to && part.to > place.from;
  }
  return place.block ? place.from <= part.from && part.from <= place.to : place.from < part.from && part.from < place.to;
}

/**
 * Tells whether a passage drawn as a block covers a block widget: one at a
 * position inside it, or at an edge on its inner side.
 */
function coversBlockWidget(place: DrawnPassage, pos: number, side: number): boolean {
  return place.block && ((place.from < pos && pos < place.to) || (pos === place.from && side > 0) || (pos === place.to && side < 0));
}

/**
 * The part of a suggestion without a line break at either end: the break
 * belongs to the line it ends or starts, which the part does not otherwise
 * reach. A part that is only line breaks stays as it is.
 */
function coreOf(doc: Text, part: ChangedPart): { from: number; to: number } {
  let { from, to } = part;
  if (to > from && doc.sliceString(from, from + 1) === '\n') {
    from++;
  }
  if (to > from && doc.sliceString(to - 1, to) === '\n') {
    to--;
  }
  return to > from ? { from, to } : part;
}

/** Merges two drawn passages that overlap. A passage inside a line overlaps lines drawn as a block only within them. */
function merged(a: DrawnPassage, b: DrawnPassage): DrawnPassage {
  const from = Math.min(a.from, b.from);
  const to = Math.max(a.to, b.to);
  const block = a.block || b.block;
  // A passage taken along keeps its formulas: each is kept once.
  const reveal = block ? [{ from, to }] : [...a.reveal, ...b.reveal.filter((span) => !a.reveal.some((other) => other.from === span.from && other.to === span.to))];
  return { from, to, block, reveal };
}

/** The index of the first passage in a list sorted by position, without overlaps, that ends after a position. */
function firstEndingAfter(places: readonly DrawnPassage[], pos: number): number {
  let low = 0;
  let high = places.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (places[mid].to <= pos) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * Adds a drawn passage to a list sorted by position, without overlaps,
 * merged with the passages it overlaps. Found by halving the list: one
 * change over a long note can bring a passage for every formula in it.
 */
function mergePlace(places: DrawnPassage[], place: DrawnPassage): void {
  const start = firstEndingAfter(places, place.from);
  let result = place;
  let end = start;
  while (end < places.length && places[end].from < result.to) {
    if (places[end].to > result.from) {
      result = merged(places[end], result);
    }
    end++;
  }
  places.splice(start, end - start, result);
}

/** The passages of a list sorted by position, without overlaps, that a part lies in (see {@link touches}), in order. */
function touching<T extends DrawnPassage>(places: readonly T[], part: { from: number; to: number }): T[] {
  const found: T[] = [];
  // A block also covers its edges: one ending right at the part counts.
  for (let i = firstEndingAfter(places, part.from - 1); i < places.length && places[i].from <= part.to; i++) {
    if (touches(places[i], part)) {
      found.push(places[i]);
    }
  }
  return found;
}

/**
 * Tells whether a preview would be hidden by a passage drawn over it: a
 * preview in a line inside it or at the edges of a block, a block preview
 * inside it.
 */
function coversPreview(place: DrawnPassage, preview: { from: number; to: number }, inline: boolean): boolean {
  if (inline && place.block) {
    return preview.from <= place.to && preview.to >= place.from;
  }
  if (preview.to === preview.from) {
    return place.from < preview.from && preview.from < place.to;
  }
  return preview.from < place.to && preview.to > place.from;
}

/**
 * Tells whether a cursor or selection makes Obsidian show a passage's text:
 * anywhere in a block, or at a formula or embed inside a line, also at its
 * edge. Text drawn along with a formula counts only with the cursor inside.
 */
function revealedBy(place: DrawnPassage, range: SelectionRange): boolean {
  if (place.block) {
    return range.from <= place.to && range.to >= place.from;
  }
  return (range.from < place.to && range.to > place.from) || place.reveal.some((span) => range.from <= span.to && range.to >= span.from);
}

/**
 * Where text removed at a position sits at the edge of a block Obsidian
 * draws, which would cover a marker inside its lines.
 *
 * @returns `start` or `end` of the block, or `null` elsewhere.
 */
function removalEdge(blocks: NoteBlocks, pos: number): 'start' | 'end' | null {
  const place = blocks.drawnPassage(pos, pos);
  if (!place?.block) {
    return null;
  }
  return pos === place.from ? 'start' : pos === place.to ? 'end' : null;
}

/** What {@link pushDrawn} drew. */
interface Drawn {
  /** For each part drawn here the pieces of it still to mark as text, none for a part drawn whole. */
  leftover: Map<ChangedPart, ChangedPart[]>;
  /** The blocks drawn, so cards go below them. */
  drawnBlocks: BlockPreview[];
  /** Every passage drawn, so pings inside go next to it. */
  places: DrawnPassage[];
}

/**
 * Draws the suggestions and changes hidden behind what Obsidian draws in
 * live preview (a table, callout, formula or embed) in its place while the
 * cursor is outside it, marked as in text: the passage as it reads, struck
 * through where suggestions replace it, then each suggestion's version;
 * where only changes are, the passage marked as changed. A change is drawn
 * only where it is hidden; the text around keeps its marks. With the cursor
 * inside, Obsidian shows the text with the usual marks, and a preview there
 * shows the passage as it would read.
 *
 * @returns What was drawn.
 */
function pushDrawn(
  ranges: Array<Range<Decoration>>,
  state: EditorState,
  layerState: AnnotationLayerState,
  blocks: NoteBlocks,
  previews: Previews,
  changed: ReadonlyMap<RenderItem, ChangedPart[]>,
  addedOf: (part: ChangedPart) => BlockRegion[] | null,
  actions: EditorActions,
): Drawn {
  const drawn: Drawn = { leftover: new Map(), drawnBlocks: [], places: [] };
  // In source mode Obsidian draws nothing in place of the text: the marks show.
  if (state.field(editorLivePreviewField, false) !== true) {
    return drawn;
  }
  const { doc } = state;
  const { leftover, drawnBlocks } = drawn;
  // Where lines a suggestion only adds are drawn between the lines, or where text removed at the edge of a block is
  // marked beside it: block widgets of their own, hidden only inside a block drawn here.
  const widgetsOf = (item: RenderItem, part: ChangedPart): Array<{ pos: number; side: number }> | null => {
    if (part.from !== part.to) {
      return null;
    }
    if (item.kind === 'suggestion') {
      return addedOf(part)?.map((region) => ({ pos: region.from, side: region.above ? -2 : 1 })) ?? null;
    }
    const edge = removalEdge(blocks, part.from);
    return edge === null ? null : [{ pos: part.from, side: edge === 'start' ? -1 : 1 }];
  };
  const cores = new Map<ChangedPart, { from: number; to: number }>();
  const coreOfPart = (part: ChangedPart): { from: number; to: number } => {
    let core = cores.get(part);
    if (!core) {
      core = coreOf(doc, part);
      cores.set(part, core);
    }
    return core;
  };
  // What Obsidian draws over the parts: around a suggestion's part, or each formula, embed or block in a change's.
  // Kept in order, without overlaps.
  const places = drawn.places;
  for (const [item, parts] of changed) {
    for (const part of parts) {
      if (widgetsOf(item, part)) {
        continue;
      }
      let found: Array<DrawnPassage | null>;
      if (item.kind === 'change') {
        found = blocks.drawnPieces(part.from, part.to);
      } else if (coreOfPart(part) === part && part.to > part.from && doc.sliceString(part.from, part.to).trim().length === 0) {
        // Only line breaks: joining or splitting lines at a block takes the lines on both sides.
        found = [blocks.drawnAround(part.from, part.to)];
      } else {
        const core = coreOfPart(part);
        found = [blocks.drawnPassage(core.from, core.to)];
      }
      for (const place of found) {
        if (place) {
          mergePlace(places, place);
        }
      }
    }
  }
  // A suggestion reaching out of a drawn passage takes it along: its new text cannot be split at the passage's edge.
  // One that would take it into the frontmatter is left out, as text.
  const outside = new Set<ChangedPart>();
  let grown = places.length > 0;
  while (grown) {
    grown = false;
    for (const [item, parts] of changed) {
      for (const part of item.kind === 'suggestion' ? parts : []) {
        const core = coreOfPart(part);
        const place =
          outside.has(part) || widgetsOf(item, part) ? undefined : touching(places, core).find((candidate) => core.from < candidate.from || core.to > candidate.to);
        if (!place) {
          continue;
        }
        const from = Math.min(place.from, core.from);
        const to = Math.max(place.to, core.to);
        const wider = place.block || doc.lineAt(from).number !== doc.lineAt(to).number ? blocks.drawnLines(from, to) : { from, to, block: false, reveal: place.reveal };
        if (wider) {
          mergePlace(places, wider);
        } else {
          outside.add(part);
        }
        grown = true;
      }
    }
  }
  // With the cursor in a passage Obsidian shows its text, and where a suggestion is previewed the preview shows.
  const selection = state.selection.ranges;
  const hidden = (place: DrawnPassage): boolean =>
    selection.some((range) => revealedBy(place, range)) ||
    previews.blocks.some((preview) => coversPreview(place, preview, false)) ||
    previews.inline.some((preview) => coversPreview(place, preview, true));
  const visible: DrawnPassage[] = [];
  const hiddenPlaces: DrawnPassage[] = [];
  for (const place of places) {
    (hidden(place) ? hiddenPlaces : visible).push(place);
  }
  if (hiddenPlaces.length > 0) {
    // With the cursor or a preview in text drawn along with them, Obsidian still draws its tables, callouts and
    // formulas that do not hold it: those a part lies in are drawn on their own, and the text around keeps its marks.
    const pieces: DrawnPassage[] = [];
    for (const [item, parts] of changed) {
      for (const part of parts) {
        if (widgetsOf(item, part)) {
          continue;
        }
        const core = item.kind === 'change' ? part : coreOfPart(part);
        for (const place of touching(hiddenPlaces, core)) {
          for (const piece of blocks.drawnPieces(Math.max(core.from, place.from), Math.min(core.to, place.to))) {
            mergePlace(pieces, piece);
          }
        }
      }
    }
    for (const piece of pieces) {
      if (!hidden(piece)) {
        mergePlace(visible, piece);
      }
    }
  }
  const groups: DrawnGroup[] = visible.map((place) => ({ ...place, parts: new Map<RenderItem, ChangedPart[]>() }));
  drawn.places = groups;
  const add = (group: DrawnGroup, item: RenderItem, part: ChangedPart): void => {
    group.parts.set(item, [...(group.parts.get(item) ?? []), part]);
  };
  for (const [item, parts] of groups.length > 0 ? changed : []) {
    for (const part of parts) {
      const widgets = widgetsOf(item, part);
      if (widgets) {
        // Its own block would be covered by a block drawn here: it is drawn in that block instead.
        let group: DrawnGroup | undefined;
        for (const { pos, side } of widgets) {
          group ??= touching(groups, { from: pos, to: pos }).find((candidate) => coversBlockWidget(candidate, pos, side));
        }
        if (group) {
          add(group, item, part);
          leftover.set(part, []);
        }
        continue;
      }
      if (item.kind === 'suggestion') {
        // Also a part left out of taking a passage along, reaching into the frontmatter: its new text is drawn with
        // the passage, or the passage would cover it.
        const core = coreOfPart(part);
        // Text put in goes to one passage; text replaced is struck in each it lies in, drawn on their own beside the
        // cursor.
        const inside = core.to > core.from ? touching(groups, core) : touching(groups, core).slice(0, 1);
        if (inside.length === 0) {
          continue;
        }
        // A line break at an end outside the passages keeps a mark; the new text is drawn with the last passage. Where
        // more text after a passage in a line goes too, the new text follows that text, as where nothing is drawn.
        const last = inside[inside.length - 1];
        const after = !last.block && part.to > last.to && doc.sliceString(last.to, part.to).trim().length > 0;
        const rest: ChangedPart[] = [];
        let pos = part.from;
        for (const group of inside) {
          if (group.from > pos) {
            rest.push({ from: pos, to: group.from, text: '' });
          }
          add(group, item, { from: Math.max(part.from, group.from), to: Math.min(part.to, group.to), text: group === last && !after ? part.text : '' });
          pos = Math.max(pos, group.to);
        }
        if (pos < part.to) {
          rest.push({ from: pos, to: part.to, text: after ? part.text : '' });
        }
        leftover.set(part, rest);
        continue;
      }
      // A change is cut at the passages: the text around them keeps its marks.
      const inside = touching(groups, part);
      if (inside.length === 0) {
        continue;
      }
      const rest: ChangedPart[] = [];
      let pos = part.from;
      for (const group of inside) {
        if (group.from > pos) {
          rest.push({ from: pos, to: group.from, text: doc.sliceString(pos, group.from) });
        }
        const from = Math.max(part.from, group.from);
        const to = Math.min(part.to, group.to);
        add(group, item, { from, to, text: doc.sliceString(from, to) });
        pos = Math.max(pos, group.to);
      }
      if (pos < part.to) {
        rest.push({ from: pos, to: part.to, text: doc.sliceString(pos, part.to) });
      }
      leftover.set(part, rest);
    }
  }
  const active = activeItemId(state);
  const agentName = layerState.options.agentName;
  // A suggestion over many formulas beside the cursor draws each with the same label: it is made once.
  const labelCache = new Map<string, string>();
  for (const group of groups) {
    const members = [...group.parts];
    if (members.length === 0) {
      continue;
    }
    const suggestions = members.filter(([item]) => item.kind === 'suggestion');
    const replacing = suggestions.filter(([, parts]) => parts.some((part) => part.to > part.from));
    const adding = suggestions.filter(([, parts]) => parts.every((part) => part.to === part.from));
    const changes = members.filter(([item]) => item.kind === 'change');
    const first = (suggestions[0] ?? members[0])[0];
    const isActive = members.some(([item]) => item.id === active);
    const labels = (list: ReadonlyArray<[RenderItem, ChangedPart[]]>, one: MessageKey, many: MessageKey): string[] =>
      list.length === 0 ? [] : [t(list.length === 1 ? one : many, { label: list.map(([item]) => item.label).join(', ') })];
    const labelKey = [replacing, adding, changes].map((list) => list.map(([item]) => item.id).join(',')).join('|');
    let label = labelCache.get(labelKey);
    if (label === undefined) {
      label = [
        ...labels(replacing, 'widget.drawnOld', 'widget.drawnOldMany'),
        ...labels(adding, 'widget.drawnKept', 'widget.drawnKeptMany'),
        ...labels(changes, 'widget.change', 'widget.changes'),
      ].join('; ');
      labelCache.set(labelKey, label);
    }
    if (group.block) {
      // Where suggestions only add to the block, nothing in it goes: it is not struck through.
      const mode = suggestions.length === 0 ? 'change' : replacing.length === 0 ? 'kept' : 'old';
      const current = { mode, label, changed: suggestions.length > 0 && changes.length > 0 } as const;
      const proposals = suggestions.map(([item, parts]) => ({ item, active: item.id === active, markdown: drawnMarkdown(doc, group, parts) }));
      const widget = new DrawnBlockWidget(first, agentName, layerState.path ?? '', drawnMarkdown(doc, group, []), current, isActive, proposals, actions);
      ranges.push(Decoration.replace({ widget, block: true }).range(group.from, group.to));
      drawnBlocks.push({ from: group.from, to: group.to, above: false, items: members.map(([item]) => item), replacements: [] });
      continue;
    }
    const outdated = suggestions.length > 0 && suggestions.every(([item]) => item.outdated);
    const cls =
      suggestions.length > 0
        ? `tephra-mark tephra-mark--suggestion-old${outdated ? ' is-outdated' : ''}${changes.length > 0 ? ' has-change' : ''}`
        : 'tephra-mark tephra-mark--change';
    // A tap puts the cursor at the first formula or embed, where Obsidian shows the passage's text.
    let revealAt = group.to - group.from;
    for (const span of group.reveal) {
      revealAt = Math.min(revealAt, span.from - group.from);
    }
    const spec = { cls: isActive ? `${cls} is-active` : cls, source: doc.sliceString(group.from, group.to), label, revealAt };
    ranges.push(Decoration.replace({ widget: new DrawnTextWidget(first, agentName, spec, actions) }).range(group.from, group.to));
    for (const [item, parts] of suggestions) {
      // A passage struck as a whole, beside the cursor, has no new text of its own.
      const struck = parts.length === 1 && parts[0].text.length === 0 && parts[0].from <= group.from && parts[0].to >= group.to;
      const text = struck ? '' : withParts(doc, group.from, group.to, parts);
      if (text.length > 0) {
        ranges.push(Decoration.widget({ widget: new SuggestionTextWidget(item, agentName, item.id === active, actions, text), side: 1 }).range(group.to));
      }
    }
  }
  return drawn;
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
  const live = state.field(editorLivePreviewField, false) === true;
  // Where the lines parts of suggestions only add go, found once: drawing passages asks too.
  const addedCache = new Map<ChangedPart, BlockRegion[] | null>();
  const addedOf = (part: ChangedPart): BlockRegion[] | null => {
    let lines = addedCache.get(part);
    if (lines === undefined) {
      lines = addedLines(blocks, part, live);
      addedCache.set(part, lines);
    }
    return lines;
  };
  const { leftover, drawnBlocks, places } = pushDrawn(ranges, state, layerState, blocks, previews, changed, addedOf, actions);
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
    for (const preview of previewing ? previews.blocks : added) {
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
    for (const preview of [...previews.blocks, ...drawnBlocks]) {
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
      case 'ping': {
        if (to > from) {
          ranges.push(mark('tephra-mark tephra-mark--ping', item, false).range(from, to));
        }
        // Inside a passage drawn here the ping goes before it, as a line of its own before a block.
        const host = touching(places, { from, to: from })[0];
        const widget = new PingWidget(item, options.agentName, actions, host?.block === true);
        ranges.push(Decoration.widget({ widget, side: -1, block: host?.block === true }).range(host ? host.from : from));
        break;
      }
      case 'suggestion':
        // Previews were drawn above.
        if (!isPreviewing(layerState, item)) {
          // Only the words it changes: struck through where they go, the new words right after them.
          for (const part of (changed.get(item) ?? []).flatMap((whole) => leftover.get(whole) ?? [whole])) {
            if (part.to > part.from) {
              ranges.push(mark(`tephra-mark tephra-mark--suggestion-old${item.outdated ? ' is-outdated' : ''}`, item, isActive).range(part.from, part.to));
            }
            if (part.text.length === 0) {
              continue;
            }
            const lines = addedOf(part);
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
        for (const part of (changed.get(item) ?? []).flatMap((whole) => leftover.get(whole) ?? [whole])) {
          if (part.to > part.from) {
            ranges.push(mark('tephra-mark tephra-mark--change', item, isActive).range(part.from, part.to));
          } else if (item.text.length > 0) {
            // At the edge of a table, callout or formula Obsidian draws, the marker is a line of its own beside it.
            const edge = live ? removalEdge(blocks, part.from) : null;
            const widget = new ChangeRemovalWidget(item, options.agentName, edge !== null);
            ranges.push(Decoration.widget({ widget, side: edge === 'start' ? -1 : 1, block: edge !== null }).range(part.from));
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
