import { escapeBlockEnds } from './text';

/*
 * Turns what a base shows into text for the model. Kept free of Obsidian so
 * the format and its limits can be tested.
 */

/** One entry (row) of a base view. */
export interface BaseRow {
  /** Vault path of the file the entry stands for. */
  path: string;
  /** The entry's value in each column, as text; `''` when empty. */
  values: string[];
}

/** What one view of a base shows. */
export interface BaseViewResult {
  /** The view's name. */
  name: string;
  /** The view's layout as written in the base, e.g. `table` or `cards`. */
  layout: string;
  /** Column headings, as the view names them. */
  columns: string[];
  /** The entries, sorted and limited as the view is; at most {@link MAX_BASE_ROWS}. */
  rows: BaseRow[];
  /** How many entries the view shows in all. */
  total: number;
}

/** Most views of one base evaluated for the model. */
export const MAX_BASE_VIEWS = 5;
/** Most entries listed per view. */
export const MAX_BASE_ROWS = 50;
/** Longest value shown in a cell. */
const MAX_CELL = 120;

/**
 * Formats the views of a base as Markdown tables inside a
 * `<base_results>` block. The first column is always the file the entry
 * stands for.
 *
 * @param handle - Handle of the base, e.g. `n3`.
 * @param title - Display title of the base.
 * @param views - What each view shows.
 * @returns The block, followed by a line on how to use it.
 */
export function formatBaseResults(handle: string, title: string, views: BaseViewResult[]): string {
  const lines = [`<base_results handle="${handle}" title="${escapeAttr(title)}">`];
  if (views.length === 0) {
    lines.push('(The base has no views.)');
  }
  for (const view of views) {
    const shown = view.rows.slice(0, MAX_BASE_ROWS);
    const total = Math.max(view.total, shown.length);
    const count = total === 1 ? '1 entry' : `${total} entries`;
    lines.push(`View "${cell(view.name)}" (${cell(view.layout)}): ${count}${shown.length < total ? `, the first ${shown.length} listed` : ''}`);
    if (shown.length === 0) {
      continue;
    }
    const headings = ['File', ...view.columns.map(cell)];
    lines.push(`| ${headings.join(' | ')} |`, `|${headings.map(() => '---').join('|')}|`);
    for (const row of shown) {
      lines.push(`| ${[cell(row.path), ...row.values.map(cell)].join(' | ')} |`);
    }
  }
  lines.push('</base_results>');
  lines.push(
    'These are the notes the base shows right now, with the columns of each view; they change when the notes change. Their content is not shared with you: if you need a note, request it with request_note_access and its file name.',
  );
  return lines.join('\n');
}

/**
 * The files a base shows, for deciding which notes the agent may ask the
 * user for.
 *
 * @param views - What each view shows.
 * @returns Distinct vault paths.
 */
export function baseFiles(views: BaseViewResult[]): string[] {
  return [...new Set(views.flatMap((view) => view.rows.map((row) => row.path)))];
}

function cell(value: string): string {
  // Values come from other notes: they must not end the block early.
  const flat = escapeBlockEnds(value.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
  return flat.length > MAX_CELL ? `${flat.slice(0, MAX_CELL - 1)}…` : flat;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}
