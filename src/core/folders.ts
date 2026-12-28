/**
 * Sharing whole folders. A shared folder grants every Markdown note in it
 * and its subfolders, including notes added or moved there later; each note
 * still gets its own scope entry and handle, so all checks per note stay as
 * they are. Notes the user revokes one by one are remembered as excluded, so
 * the folder does not share them again. Pure functions on the session, so
 * the rules can be unit tested; the caller lists the notes of a folder.
 */
import type { FolderGrant, ScopeEntry, Session } from '../types';
import { grantAccess, revokeAccess, scopeEntryFor } from './session';

/**
 * Normalizes a folder path: no leading or trailing slash, `''` for the vault root.
 *
 * @param folder - Folder path as Obsidian gives it (`/` for the root).
 * @returns The normalized path.
 */
export function normalizeFolder(folder: string): string {
  return folder.replace(/^\/+|\/+$/g, '');
}

/**
 * Tells in which subfolder of a shared folder a note lies.
 *
 * @param path - Vault path of the note.
 * @param folder - Normalized folder path (`''` = vault root).
 * @returns The subfolder relative to `folder`, e.g. `Week 1`, or `''` if the note lies directly in it.
 */
export function subfolderOf(path: string, folder: string): string {
  const relative = folder === '' ? path : path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path;
  const slash = relative.lastIndexOf('/');
  return slash === -1 ? '' : relative.slice(0, slash);
}

/**
 * Tells whether a path lies inside a folder (at any depth).
 *
 * @param path - Vault path of a file or folder.
 * @param folder - Normalized folder path (`''` = vault root).
 * @returns `true` if `path` is inside `folder`.
 */
export function isInFolder(path: string, folder: string): boolean {
  return folder === '' ? path.length > 0 : path.startsWith(`${folder}/`);
}

/**
 * Finds the shared folder that grants a note: the innermost one that
 * contains it and does not exclude it.
 *
 * @param session - The session.
 * @param path - Vault path of a note.
 * @returns The folder grant, or `null`.
 */
export function grantingFolder(session: Session, path: string): FolderGrant | null {
  let best: FolderGrant | null = null;
  for (const grant of session.folders ?? []) {
    if (isInFolder(path, grant.path) && !grant.excluded.includes(path) && (!best || grant.path.length > best.path.length)) {
      best = grant;
    }
  }
  return best;
}

/**
 * Shares a folder and every note currently in it.
 *
 * @param session - The session to modify.
 * @param folder - Folder path.
 * @param notes - Vault paths of all Markdown notes in the folder and its subfolders.
 * @returns The scope entries that were added.
 */
export function shareFolder(session: Session, folder: string, notes: string[]): ScopeEntry[] {
  const path = normalizeFolder(folder);
  const folders = (session.folders ??= []);
  if (!folders.some((grant) => grant.path === path)) {
    folders.push({ path, grantedAt: Date.now(), excluded: [] });
  }
  return reconcileFolder(session, path, notes).added;
}

/**
 * Brings the scope in line with a shared folder's current notes: adds notes
 * that are new in it and revokes notes it shared that are no longer in it
 * (moved away or deleted while the plugin was off). Revoking removes their
 * content from the history like any revoke.
 *
 * @param session - The session to modify.
 * @param folder - Normalized folder path of a shared folder.
 * @param notes - Vault paths of all Markdown notes in the folder and its subfolders.
 * @returns Added entries and revoked paths.
 */
export function reconcileFolder(session: Session, folder: string, notes: string[]): { added: ScopeEntry[]; revoked: string[] } {
  const added: ScopeEntry[] = [];
  const revoked: string[] = [];
  const grant = session.folders?.find((candidate) => candidate.path === folder);
  if (!grant) {
    return { added, revoked };
  }
  const present = new Set(notes.filter((note) => note.endsWith('.md') && isInFolder(note, folder)));
  for (const note of present) {
    if (scopeEntryFor(session, note) || grantingFolder(session, note) !== grant) {
      continue;
    }
    added.push(grantFromFolder(session, note, grant));
  }
  for (const entry of [...session.scope]) {
    if (entry.source === 'folder' && entry.folder === folder && !present.has(entry.path)) {
      // Not in this folder any more: only another shared folder can keep it.
      if (!moveToOtherFolder(session, entry, folder)) {
        revokeAccess(session, entry.path);
        revoked.push(entry.path);
      }
    }
  }
  return { added, revoked };
}

/**
 * Stops sharing a folder. Its notes are revoked (and removed from the
 * history), except notes the user also shared on their own and notes another
 * shared folder still covers.
 *
 * @param session - The session to modify.
 * @param folder - Folder path.
 * @returns The revoked note paths.
 */
export function unshareFolder(session: Session, folder: string): string[] {
  const path = normalizeFolder(folder);
  session.folders = (session.folders ?? []).filter((grant) => grant.path !== path);
  if (session.announcedFolders) {
    delete session.announcedFolders[path];
  }
  const revoked: string[] = [];
  for (const entry of [...session.scope]) {
    if (entry.source === 'folder' && entry.folder === path && !moveToOtherFolder(session, entry)) {
      revokeAccess(session, entry.path);
      revoked.push(entry.path);
    }
  }
  return revoked;
}

/**
 * Revokes one note on the user's request. If a shared folder contains it, the
 * note is excluded from that folder, so the folder does not share it again.
 * It is also kept out of this chat if the settings share it with every chat.
 *
 * @param session - The session to modify.
 * @param path - Vault path of the note.
 * @returns `true` if the note was shared before.
 */
export function revokeNote(session: Session, path: string): boolean {
  for (const grant of session.folders ?? []) {
    if (isInFolder(path, grant.path) && !grant.excluded.includes(path)) {
      grant.excluded.push(path);
    }
  }
  const revoked = revokeAccess(session, path);
  if (revoked && !session.optedOut?.includes(path)) {
    (session.optedOut ??= []).push(path);
  }
  return revoked;
}

/**
 * Shares a note the user picked or dropped. It is no longer excluded from a
 * shared folder that contains it.
 *
 * @param session - The session to modify.
 * @param path - Vault path of the note.
 * @returns The scope entry.
 */
export function shareNote(session: Session, path: string): ScopeEntry {
  for (const grant of session.folders ?? []) {
    grant.excluded = grant.excluded.filter((excluded) => excluded !== path);
  }
  const entry = grantAccess(session, path, 'user');
  if (entry.source === 'folder' || entry.source === 'always') {
    // Shared on purpose now: stays when the folder is unshared or the note leaves the settings list.
    entry.source = 'user';
    delete entry.folder;
  }
  return entry;
}

/**
 * Handles a note that appeared in the vault (created, restored or synced):
 * shares it if it lies in a shared folder.
 *
 * @param session - The session to modify.
 * @param path - Vault path of the new note.
 * @returns `true` if the note was shared.
 */
export function noteCreated(session: Session, path: string): boolean {
  if (!path.endsWith('.md') || scopeEntryFor(session, path)) {
    return false;
  }
  const grant = grantingFolder(session, path);
  if (!grant) {
    return false;
  }
  grantFromFolder(session, path, grant);
  return true;
}

/**
 * Handles a note that was renamed or moved, after its scope entry was
 * renamed: a note that left its shared folder is revoked (and removed from
 * the history), a note that moved into a shared folder is shared.
 *
 * @param session - The session to modify.
 * @param oldPath - Previous vault path.
 * @param newPath - New vault path.
 * @returns What happened.
 */
export function noteMoved(session: Session, oldPath: string, newPath: string): 'added' | 'revoked' | 'none' {
  for (const grant of session.folders ?? []) {
    grant.excluded = grant.excluded.map((excluded) => (excluded === oldPath ? newPath : excluded));
  }
  const entry = scopeEntryFor(session, newPath);
  if (entry?.source === 'folder') {
    if (moveToOtherFolder(session, entry)) {
      return 'none';
    }
    revokeAccess(session, newPath);
    return 'revoked';
  }
  return !entry && noteCreated(session, newPath) ? 'added' : 'none';
}

/**
 * Updates folder grants after a folder was renamed or moved. The notes'
 * own scope entries are renamed separately, note by note.
 *
 * @param session - The session to modify.
 * @param oldFolder - Previous folder path.
 * @param newFolder - New folder path.
 * @returns `true` if a shared folder or an excluded note was affected.
 */
export function folderRenamed(session: Session, oldFolder: string, newFolder: string): boolean {
  const from = normalizeFolder(oldFolder);
  const to = normalizeFolder(newFolder);
  const move = (path: string): string => (path === from ? to : isInFolder(path, from) ? `${to}/${path.slice(from.length + 1)}` : path);
  let touched = false;
  for (const grant of session.folders ?? []) {
    const path = move(grant.path);
    const excluded = grant.excluded.map(move);
    if (path !== grant.path || excluded.some((value, i) => value !== grant.excluded[i])) {
      touched = true;
    }
    grant.path = path;
    grant.excluded = excluded;
  }
  for (const entry of session.scope) {
    if (entry.folder !== undefined && move(entry.folder) !== entry.folder) {
      entry.folder = move(entry.folder);
      touched = true;
    }
  }
  if (session.announcedFolders) {
    session.announcedFolders = Object.fromEntries(Object.entries(session.announcedFolders).map(([key, value]) => [move(key), value]));
  }
  return touched;
}

/**
 * Removes the grants of a deleted folder (its notes are removed one by one
 * as they are deleted).
 *
 * @param session - The session to modify.
 * @param folder - Path of the deleted folder.
 * @returns `true` if a shared folder was removed.
 */
export function folderDeleted(session: Session, folder: string): boolean {
  const path = normalizeFolder(folder);
  const before = session.folders?.length ?? 0;
  session.folders = (session.folders ?? []).filter((grant) => grant.path !== path && !isInFolder(grant.path, path));
  return session.folders.length !== before;
}

/**
 * Groups the scope for display: notes shared on their own, and per shared
 * folder the notes it shares.
 *
 * @param session - The session.
 * @returns Individual entries and folders with their entries, sorted by path.
 */
export function groupScope(session: Session): { notes: ScopeEntry[]; folders: Array<{ grant: FolderGrant; entries: ScopeEntry[] }> } {
  const folders = (session.folders ?? []).map((grant) => ({ grant, entries: [] as ScopeEntry[] }));
  const notes: ScopeEntry[] = [];
  for (const entry of session.scope) {
    const group = entry.source === 'folder' ? folders.find((candidate) => candidate.grant.path === entry.folder) : undefined;
    if (group) {
      group.entries.push(entry);
    } else {
      notes.push(entry);
    }
  }
  for (const group of folders) {
    group.entries.sort((a, b) => a.path.localeCompare(b.path));
  }
  folders.sort((a, b) => a.grant.path.localeCompare(b.grant.path));
  return { notes, folders };
}

function grantFromFolder(session: Session, path: string, grant: FolderGrant): ScopeEntry {
  const entry = grantAccess(session, path, 'folder');
  if (entry.source === 'folder') {
    entry.folder = grant.path;
  }
  return entry;
}

/** Hands a folder-shared entry to a shared folder that still covers it (other than `except`). */
function moveToOtherFolder(session: Session, entry: ScopeEntry, except?: string): boolean {
  const other = grantingFolder(session, entry.path);
  if (!other || other.path === except) {
    return false;
  }
  entry.folder = other.path;
  return true;
}

/** A note or folder named in dropped text. */
export type DroppedReference = { kind: 'path'; path: string } | { kind: 'link'; link: string };

/**
 * Reads what was dragged in from the text Obsidian puts on the clipboard of a
 * drag: `obsidian://open?vault=…&file=…` addresses (one per line) and
 * wiki links. Used when Obsidian's drag manager does not tell which file is
 * dragged. Addresses of other vaults and anything else are ignored.
 *
 * @param text - The drag's `text/plain` data.
 * @param vaultName - Name of the open vault.
 * @returns Vault paths (without extension check) and link texts.
 */
export function parseDroppedText(text: string, vaultName: string): DroppedReference[] {
  const references: DroppedReference[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('obsidian://')) {
      let url: URL;
      try {
        url = new URL(line);
      } catch {
        continue;
      }
      const file = url.searchParams.get('file');
      const vault = url.searchParams.get('vault');
      if (url.hostname === 'open' && file && (!vault || vault === vaultName)) {
        references.push({ kind: 'path', path: file.replace(/^\/+/, '') });
      }
      continue;
    }
    for (const match of line.matchAll(/!?\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g)) {
      references.push({ kind: 'link', link: match[1].trim() });
    }
  }
  return references;
}
