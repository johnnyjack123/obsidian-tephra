/*
 * Checks and reads canvas files (JSON Canvas, https://jsoncanvas.org) without
 * Obsidian, so the rules can be tested. Tephra edits a canvas as text; these
 * checks make sure an edit leaves a canvas Obsidian can still open.
 */
import { parseErrorReason } from './text';

/** Node types of JSON Canvas 1.0. */
const NODE_TYPES = new Set(['text', 'file', 'link', 'group']);

/** Sides an edge may attach to. */
const SIDES = new Set(['top', 'right', 'bottom', 'left']);

/** Most problems listed for one canvas; the rest are summarized. */
const MAX_PROBLEMS = 8;

/**
 * Checks a canvas file's text: valid JSON, `nodes` and `edges` lists, each
 * node with a unique id, a known type, numeric position and size and the
 * field its type needs, and each edge between existing nodes.
 *
 * @param text - The canvas file's text. An empty file counts as an empty canvas.
 * @returns What is wrong, in English for the model; empty if the canvas is valid.
 */
export function canvasProblems(text: string): string[] {
  if (text.trim().length === 0) {
    return [];
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    return [`The canvas is no longer valid JSON: ${parseErrorReason(error)}`];
  }
  if (!isRecord(data)) {
    return ['A canvas must be a JSON object with "nodes" and "edges".'];
  }
  const problems: string[] = [];
  const nodes = data.nodes ?? [];
  const edges = data.edges ?? [];
  if (!Array.isArray(nodes)) {
    problems.push('"nodes" must be a list.');
  }
  if (!Array.isArray(edges)) {
    problems.push('"edges" must be a list.');
  }
  if (problems.length > 0) {
    return problems;
  }
  const ids = new Set<string>();
  for (const [index, node] of (nodes as unknown[]).entries()) {
    const where = `node ${index + 1}`;
    if (!isRecord(node)) {
      problems.push(`${where} is not an object.`);
      continue;
    }
    const id = node.id;
    if (typeof id !== 'string' || id.length === 0) {
      problems.push(`${where} needs a string "id".`);
    } else if (ids.has(id)) {
      problems.push(`The node id "${id}" is used twice.`);
    } else {
      ids.add(id);
    }
    const label = typeof id === 'string' && id ? `node "${id}"` : where;
    if (typeof node.type !== 'string' || !NODE_TYPES.has(node.type)) {
      problems.push(`${label} needs "type": "text", "file", "link" or "group".`);
    }
    for (const key of ['x', 'y', 'width', 'height']) {
      if (typeof node[key] !== 'number' || !Number.isFinite(node[key])) {
        problems.push(`${label} needs a number "${key}".`);
      }
    }
    if (node.type === 'text' && typeof node.text !== 'string') {
      problems.push(`${label} is a text node and needs a string "text".`);
    } else if (node.type === 'file' && (typeof node.file !== 'string' || node.file.length === 0)) {
      problems.push(`${label} is a file node and needs the vault path in "file".`);
    } else if (node.type === 'link' && typeof node.url !== 'string') {
      problems.push(`${label} is a link node and needs a string "url".`);
    }
  }
  const edgeIds = new Set<string>();
  for (const [index, edge] of (edges as unknown[]).entries()) {
    const where = `edge ${index + 1}`;
    if (!isRecord(edge)) {
      problems.push(`${where} is not an object.`);
      continue;
    }
    if (typeof edge.id !== 'string' || edge.id.length === 0) {
      problems.push(`${where} needs a string "id".`);
    } else if (edgeIds.has(edge.id) || ids.has(edge.id)) {
      problems.push(`The id "${edge.id}" is used twice.`);
    } else {
      edgeIds.add(edge.id);
    }
    const label = typeof edge.id === 'string' && edge.id ? `edge "${edge.id}"` : where;
    for (const key of ['fromNode', 'toNode']) {
      const target = edge[key];
      if (typeof target !== 'string' || !ids.has(target)) {
        problems.push(`${label} needs "${key}" to be the id of an existing node.`);
      }
    }
    for (const key of ['fromSide', 'toSide']) {
      if (edge[key] !== undefined && (typeof edge[key] !== 'string' || !SIDES.has(edge[key]))) {
        problems.push(`${label}: "${key}" must be "top", "right", "bottom" or "left".`);
      }
    }
  }
  if (problems.length > MAX_PROBLEMS) {
    return [...problems.slice(0, MAX_PROBLEMS), `… and ${problems.length - MAX_PROBLEMS} more problems.`];
  }
  return problems;
}

/**
 * Lists what a canvas links to: the files of its file nodes and the targets
 * of wiki links in its text nodes. Used to decide which notes the agent may
 * ask the user for, exactly like links in a note.
 *
 * @param text - The canvas file's text.
 * @returns Link paths as written (file nodes: vault paths; text nodes: link text without alias, heading or block part).
 */
export function canvasLinks(text: string): string[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(data) || !Array.isArray(data.nodes)) {
    return [];
  }
  const links: string[] = [];
  for (const node of data.nodes as unknown[]) {
    if (!isRecord(node)) {
      continue;
    }
    if (node.type === 'file' && typeof node.file === 'string' && node.file) {
      links.push(node.file);
    } else if (node.type === 'text' && typeof node.text === 'string') {
      for (const match of node.text.matchAll(/!?\[\[([^\]\n]+)\]\]/g)) {
        const target = match[1].split('|')[0].split('#')[0].split('^')[0].trim();
        if (target) {
          links.push(target);
        }
      }
    }
  }
  return [...new Set(links)];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
