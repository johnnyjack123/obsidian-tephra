import type { ChatMessage, FolderGrant, ScopeEntry, ScopeSource, Session, SessionMode } from '../types';

/**
 * Creates a random id with a readable prefix.
 *
 * @param prefix - Short prefix such as `s` (session) or `m` (message).
 * @returns An id like `m-3f9c2a…`.
 */
export function newId(prefix: string): string {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID().replace(/-/g, '') : Math.random().toString(16).slice(2) + Date.now().toString(16);
  return `${prefix}-${random.slice(0, 20)}`;
}

/**
 * Creates an empty session bound to a note. The note is not shared yet: the
 * user is asked for consent with the first message.
 *
 * @param originPath - Vault path of the note the session belongs to.
 * @param mode - Initial edit mode.
 * @param title - Display title.
 * @returns A new session object (not persisted yet).
 */
export function createSession(originPath: string, mode: SessionMode, title: string): Session {
  const now = Date.now();
  return {
    schema: 1,
    id: newId('s'),
    originPath,
    title,
    createdAt: now,
    updatedAt: now,
    mode,
    profileId: null,
    scope: [],
    handles: {},
    nextHandle: 1,
    labelCounters: {},
    messages: [],
    annotations: [],
    historyEpoch: 0,
    lastSeen: {},
    deniedPaths: [],
    web: false,
  };
}

/**
 * Brings a session loaded from disk up to the current shape. Older versions
 * had a per-note access level and called the direct-edit mode `permissive`.
 *
 * @param session - A parsed session file (modified in place).
 * @returns The same session.
 */
export function migrateSession(session: Session): Session {
  if ((session.mode as string) === 'permissive') {
    session.mode = 'edit';
  }
  if ((session.announcedMode as string | undefined) === 'permissive') {
    session.announcedMode = 'edit';
  }
  for (const entry of session.scope) {
    delete (entry as ScopeEntry & { access?: unknown }).access;
  }
  // Stored in the vault: anything malformed grants nothing.
  session.scope = session.scope.filter(isValidScopeEntry);
  session.handles = Object.fromEntries(
    Object.entries(typeof session.handles === 'object' && session.handles !== null ? session.handles : {}).filter(([, handle]) => typeof handle === 'string' && /^n\d+$/.test(handle)),
  );
  if (session.folders !== undefined) {
    session.folders = Array.isArray(session.folders) ? session.folders.filter(isValidFolderGrant) : undefined;
    if (!session.folders) {
      delete session.folders;
    }
  }
  for (const entry of session.scope) {
    // A note shared through a folder that is no longer shared keeps its access as an individual grant.
    if (entry.source === 'folder' && !session.folders?.some((grant) => grant.path === entry.folder)) {
      entry.source = 'user';
      delete entry.folder;
    }
  }
  if (session.optedOut !== undefined) {
    session.optedOut = Array.isArray(session.optedOut) ? session.optedOut.filter((path) => typeof path === 'string') : [];
  }
  if (typeof session.announcedFolders !== 'object' || session.announcedFolders === null || Array.isArray(session.announcedFolders)) {
    delete session.announcedFolders;
  }
  for (const message of session.messages) {
    if (message.role === 'consent') {
      const status = message.status as string;
      if (status === 'granted-read' || status === 'granted-write') {
        message.status = 'granted';
      }
      delete (message as { requestedAccess?: unknown }).requestedAccess;
    }
  }
  session.web = session.web === true;
  const efforts = ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'];
  if (session.effort !== undefined && session.effort !== null && !efforts.includes(session.effort)) {
    delete session.effort;
  }
  if (typeof session.coverage !== 'object' || session.coverage === null || Array.isArray(session.coverage)) {
    delete session.coverage;
  }
  if (typeof session.announcedModel !== 'string') {
    delete session.announcedModel;
  }
  // The model chosen in the chat; anything but a non-empty id means "the profile's model".
  if (typeof session.model !== 'string' || !session.model.trim()) {
    delete session.model;
  }
  return session;
}

function isValidScopeEntry(value: unknown): value is ScopeEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.handle === 'string' &&
    /^n\d+$/.test(entry.handle) &&
    typeof entry.path === 'string' &&
    entry.path.length > 0 &&
    typeof entry.grantedAt === 'number' &&
    ['origin', 'user', 'link-request', 'folder', 'always'].includes(entry.source as string) &&
    (entry.folder === undefined || typeof entry.folder === 'string')
  );
}

function isValidFolderGrant(value: unknown): value is FolderGrant {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const grant = value as Record<string, unknown>;
  return typeof grant.path === 'string' && typeof grant.grantedAt === 'number' && Array.isArray(grant.excluded) && grant.excluded.every((path) => typeof path === 'string');
}

/**
 * Looks up a scope entry by the handle the model used. This is the only way a
 * model-supplied identifier is turned into a vault path.
 *
 * @param session - The session.
 * @param handle - Handle such as `n1`; surrounding whitespace and brackets are tolerated.
 * @returns The scope entry, or `null` if the handle is unknown or no longer shared.
 */
export function resolveHandle(session: Session, handle: unknown): ScopeEntry | null {
  if (typeof handle !== 'string') {
    return null;
  }
  const normalized = handle.trim().replace(/^\[+|\]+$/g, '').toLowerCase();
  return session.scope.find((entry) => entry.handle === normalized) ?? null;
}

/**
 * Finds the scope entry for a vault path.
 *
 * @param session - The session.
 * @param path - Vault path.
 * @returns The entry, or `null` if the note is not shared.
 */
export function scopeEntryFor(session: Session, path: string): ScopeEntry | null {
  return session.scope.find((entry) => entry.path === path) ?? null;
}

/**
 * Shares a note with the agent. What the agent may do with it follows from
 * the session mode. A note that was shared before gets its previous handle
 * back so earlier chat references stay valid.
 *
 * @param session - The session to modify.
 * @param path - Vault path of the note.
 * @param source - How the grant came about.
 * @returns The resulting scope entry (the existing one if already shared).
 */
export function grantAccess(session: Session, path: string, source: ScopeSource): ScopeEntry {
  const existing = scopeEntryFor(session, path);
  if (existing) {
    return existing;
  }
  let handle = session.handles[path];
  if (!handle) {
    handle = `n${session.nextHandle++}`;
    session.handles[path] = handle;
  }
  const entry: ScopeEntry = { handle, path, grantedAt: Date.now(), source };
  session.scope.push(entry);
  session.deniedPaths = session.deniedPaths.filter((p) => p !== path);
  if (session.optedOut) {
    session.optedOut = session.optedOut.filter((p) => p !== path);
  }
  return entry;
}

/**
 * Brings a chat in line with the notes the settings share with every chat:
 * shares those that exist and that the user did not unshare in this chat,
 * without asking, and unshares those that are no longer in the settings.
 * Notes the chat got another way keep their entry.
 *
 * @param session - The session to modify.
 * @param always - Vault paths the settings share with every chat.
 * @param exists - Tells whether a note exists.
 * @returns The entries added and the paths unshared.
 */
export function reconcileAlwaysShared(session: Session, always: readonly string[], exists: (path: string) => boolean): { added: ScopeEntry[]; revoked: string[] } {
  const added: ScopeEntry[] = [];
  for (const path of always) {
    if (exists(path) && !session.optedOut?.includes(path) && !scopeEntryFor(session, path)) {
      added.push(grantAccess(session, path, 'always'));
    }
  }
  const revoked: string[] = [];
  for (const entry of [...session.scope]) {
    if (entry.source === 'always' && !always.includes(entry.path)) {
      revokeAccess(session, entry.path);
      revoked.push(entry.path);
    }
  }
  return { added, revoked };
}

/**
 * Removes a note from the scope and redacts its content from the history, so
 * it is not sent to the model again. Bumps the history epoch because the
 * history the model saw before has changed.
 *
 * @param session - The session to modify.
 * @param path - Vault path of the note to unshare.
 * @returns `true` if the note was shared before.
 */
export function revokeAccess(session: Session, path: string): boolean {
  const before = session.scope.length;
  session.scope = session.scope.filter((entry) => entry.path !== path);
  if (session.scope.length === before) {
    return false;
  }
  redactPath(session.messages, path, session.handles[path] ?? '?');
  delete session.lastSeen[path];
  delete session.coverage?.[path];
  session.historyEpoch++;
  return true;
}

/**
 * Replaces every embedded copy of a note's content in the history with a
 * placeholder: tool results and attached context with the note, and the
 * arguments of tool calls on the note (quotes, comments, old and new text).
 * The agent's own answers are kept; they may still mention what it read.
 *
 * @param messages - Chat history to modify in place.
 * @param path - Vault path whose content must be removed.
 * @param handle - Handle of the note, used in the placeholder text.
 */
export function redactPath(messages: ChatMessage[], path: string, handle: string): void {
  const placeholder = `[Content of note ${handle} removed: the user revoked access.]`;
  for (const message of messages) {
    if (message.role === 'tool' && message.embeddedPath === path) {
      message.content = placeholder;
      message.embeddedPath = undefined;
    }
    if (message.role === 'assistant') {
      for (const call of message.toolCalls) {
        if (call.arguments.note === handle) {
          call.arguments = { note: handle, redacted: true };
        }
      }
    }
    if (message.role === 'user' && message.embeddedPaths.includes(path)) {
      message.context = stripEmbeddedNote(message.context, handle, placeholder);
      message.embeddedPaths = message.embeddedPaths.filter((p) => p !== path);
    }
  }
}

function stripEmbeddedNote(context: string, handle: string, placeholder: string): string {
  const pattern = new RegExp(`<note handle="${handle}"[\\s\\S]*?</note>`, 'g');
  const outline = new RegExp(`<outline handle="${handle}"[\\s\\S]*?</outline>`, 'g');
  // Passages the user attached from this note are removed as well.
  const selection = new RegExp(`<selection [^>]*note="${handle}"[^>]*>[\\s\\S]*?</selection>`, 'g');
  // What a shared base showed names other notes; it goes with the base.
  const results = new RegExp(`<base_results handle="${handle}"[\\s\\S]*?</base_results>`, 'g');
  return context.replace(pattern, placeholder).replace(outline, placeholder).replace(selection, placeholder).replace(results, placeholder);
}

/**
 * Hands out the next short label for an annotation kind, e.g. `c4` for comments.
 *
 * @param session - The session to modify.
 * @param prefix - One-letter prefix: `c` comment, `p` ping, `s` suggestion, `e` change.
 * @returns The new label.
 */
export function nextLabel(session: Session, prefix: string): string {
  const next = (session.labelCounters[prefix] ?? 0) + 1;
  session.labelCounters[prefix] = next;
  return `${prefix}${next}`;
}

/**
 * Updates all stored paths after a note was renamed or moved.
 *
 * @param session - The session to modify.
 * @param oldPath - Previous vault path.
 * @param newPath - New vault path.
 * @returns `true` if anything in the session referred to the old path.
 */
export function renamePath(session: Session, oldPath: string, newPath: string): boolean {
  let touched = false;
  if (session.originPath === oldPath) {
    session.originPath = newPath;
    touched = true;
  }
  for (const entry of session.scope) {
    if (entry.path === oldPath) {
      entry.path = newPath;
      touched = true;
    }
  }
  if (session.handles[oldPath]) {
    session.handles[newPath] = session.handles[oldPath];
    delete session.handles[oldPath];
    touched = true;
  }
  if (session.lastSeen[oldPath]) {
    session.lastSeen[newPath] = session.lastSeen[oldPath];
    delete session.lastSeen[oldPath];
  }
  if (session.coverage?.[oldPath]) {
    session.coverage[newPath] = session.coverage[oldPath];
    delete session.coverage[oldPath];
  }
  session.deniedPaths = session.deniedPaths.map((p) => (p === oldPath ? newPath : p));
  if (session.optedOut) {
    session.optedOut = session.optedOut.map((p) => (p === oldPath ? newPath : p));
  }
  for (const annotation of session.annotations) {
    if (annotation.path === oldPath) {
      annotation.path = newPath;
      touched = true;
    }
  }
  for (const message of session.messages) {
    if (message.role === 'tool') {
      if (message.embeddedPath === oldPath) {
        message.embeddedPath = newPath;
      }
      if (message.target?.path === oldPath) {
        message.target.path = newPath;
      }
    } else if (message.role === 'user') {
      message.embeddedPaths = message.embeddedPaths.map((p) => (p === oldPath ? newPath : p));
    } else if (message.role === 'assistant') {
      for (const read of message.partialReads ?? []) {
        if (read.path === oldPath) {
          read.path = newPath;
        }
      }
    } else if (message.role === 'consent') {
      if (message.path === oldPath) {
        message.path = newPath;
      }
      if (message.fromPath === oldPath) {
        message.fromPath = newPath;
      }
    }
  }
  return touched;
}
