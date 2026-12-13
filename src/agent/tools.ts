import { getLinkpath, type App } from 'obsidian';
import { resultRanges, validateEdits, type EditRequest } from '../core/editValidator';
import { describeQuoteFailure, findQuote } from '../core/quote';
import { grantAccess, resolveHandle, scopeEntryFor } from '../core/session';
import { contentHash, shorten } from '../core/text';
import { createAnchor } from '../core/anchor';
import type { ToolSpec } from '../llm/types';
import type { AnnotationService } from '../services/AnnotationService';
import type { CursorService } from '../services/CursorService';
import type { NoteAccess } from '../services/NoteAccess';
import type { SessionManager } from '../services/SessionManager';
import type { ScopedAgentSettings } from '../settings';
import type { AccessLevel, ChatTarget, ConsentMessage, ConsentStatus, ScopeEntry, Session, ToolCall } from '../types';

/** What a tool call produced. */
export interface ToolOutcome {
  /** Text returned to the model. */
  content: string;
  /** Whether the call failed or was refused. */
  isError: boolean;
  /** Short German line for the chat. */
  summary: string;
  /** Lucide icon name. */
  icon: string;
  /** Optional link into a note. */
  target?: ChatTarget;
  /** Note whose content is embedded in `content`. */
  embeddedPath?: string;
}

/** Dependencies of the tool executor. */
export interface ToolContext {
  /** The Obsidian app (link resolution only). */
  app: App;
  /** Note reader/writer. */
  notes: NoteAccess;
  /** Annotation service. */
  annotations: AnnotationService;
  /** Agent cursor. */
  cursor: CursorService;
  /** Session storage. */
  sessions: SessionManager;
  /** Current settings. */
  settings: () => ScopedAgentSettings;
  /**
   * Shows a consent card in the chat and waits for the user's decision.
   * Resolves with `cancelled` if the run is stopped.
   */
  askConsent: (session: Session, card: Omit<ConsentMessage, 'id' | 'createdAt' | 'role' | 'status'>) => Promise<ConsentStatus>;
}

const NOTE_PARAM = { type: 'string', description: 'Handle of a shared note, e.g. "n1".' };
const QUOTE_PARAM = { type: 'string', description: 'Short passage copied exactly from the latest read_note output that occurs only once in the note (3-12 words).' };

/**
 * Returns the tools offered to the model in a session. Edit tools are only
 * offered when the mode allows edits and at least one note is writable; the
 * executor re-checks everything anyway.
 *
 * @param session - The session.
 * @returns Tool specifications.
 */
export function toolSpecs(session: Session): ToolSpec[] {
  const tools: ToolSpec[] = [
    {
      name: 'read_note',
      description: 'Read the current content of a shared note, plus your open annotations on it. Call this before quoting or editing, and again whenever the context says a note changed. Long notes are returned in chunks; pass offset to continue.',
      parameters: {
        type: 'object',
        properties: { note: NOTE_PARAM, offset: { type: 'integer', description: 'Character offset to continue reading a long note. Default 0.' } },
        required: ['note'],
        additionalProperties: false,
      },
    },
    {
      name: 'request_note_access',
      description: 'Ask the user for access to a note that is linked from a shared note. Only use it when you need that note to help. The user may decline.',
      parameters: {
        type: 'object',
        properties: {
          link: { type: 'string', description: 'The link target as written in the shared note, e.g. "Project plan" for [[Project plan]].' },
          reason: { type: 'string', description: 'One short sentence telling the user why you need the note.' },
          access: { type: 'string', enum: ['read', 'write'], description: 'Requested access. Default "read". Ask for "write" only if you need to edit that note.' },
        },
        required: ['link', 'reason'],
        additionalProperties: false,
      },
    },
    {
      name: 'add_comment',
      description: 'Attach a comment to a passage of a shared note. Use it for feedback that belongs to a specific place. The comment is shown inline but never written into the file.',
      parameters: {
        type: 'object',
        properties: { note: NOTE_PARAM, quote: QUOTE_PARAM, comment: { type: 'string', description: 'The comment, plain text, at most a few sentences.' } },
        required: ['note', 'quote', 'comment'],
        additionalProperties: false,
      },
    },
    {
      name: 'add_ping',
      description: 'Place a short-lived marker on a passage to draw the user\'s attention to it, with a short label.',
      parameters: {
        type: 'object',
        properties: { note: NOTE_PARAM, quote: QUOTE_PARAM, label: { type: 'string', description: 'A few words, e.g. "Widerspruch zu oben".' } },
        required: ['note', 'quote', 'label'],
        additionalProperties: false,
      },
    },
    {
      name: 'move_cursor',
      description: 'Move your visible cursor to a passage and highlight it while you talk about it. Nothing is stored.',
      parameters: {
        type: 'object',
        properties: { note: NOTE_PARAM, quote: QUOTE_PARAM, label: { type: 'string', description: 'Optional short label next to the cursor.' } },
        required: ['note', 'quote'],
        additionalProperties: false,
      },
    },
    {
      name: 'resolve_annotation',
      description: 'Close one of your comments or pings by its label (e.g. "c2", "p1") when it is no longer relevant.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'Label of the comment or ping.' } },
        required: ['id'],
        additionalProperties: false,
      },
    },
  ];
  const canEdit = session.mode !== 'feedback' && session.scope.some((entry) => entry.access === 'write');
  if (canEdit) {
    tools.push({
      name: 'edit_note',
      description:
        'Change a shared note you have write access to by replacing exact passages. Each old_text must be copied from the latest read_note output and occur exactly once. Keep edits small and targeted. In propose mode the edits become suggestions for the user; in permissive mode they are applied and highlighted.',
      parameters: {
        type: 'object',
        properties: {
          note: NOTE_PARAM,
          edits: {
            type: 'array',
            description: 'Replacements, applied together.',
            items: {
              type: 'object',
              properties: {
                old_text: { type: 'string', description: 'Exact current text to replace (unique in the note).' },
                new_text: { type: 'string', description: 'Replacement text. To insert, repeat old_text and add the new text.' },
              },
              required: ['old_text', 'new_text'],
              additionalProperties: false,
            },
          },
          summary: { type: 'string', description: 'One short sentence describing the change for the user.' },
        },
        required: ['note', 'edits', 'summary'],
        additionalProperties: false,
      },
    });
  }
  return tools;
}

/**
 * Executes tool calls on behalf of the agent. Every call is checked against
 * the session scope here: the model only supplies handles and quotes, and a
 * handle is the only thing that can be turned into a vault path.
 */
export class ToolExecutor {
  /**
   * @param ctx - Dependencies.
   */
  constructor(private readonly ctx: ToolContext) {}

  /**
   * Runs one tool call. Never throws; failures become error results for the model.
   *
   * @param session - The session the call belongs to.
   * @param call - The tool call.
   * @returns The outcome.
   */
  async execute(session: Session, call: ToolCall): Promise<ToolOutcome> {
    try {
      if ('__invalid' in call.arguments || call.name === 'invalid_tool_call') {
        return fail(`INVALID_JSON: the arguments could not be parsed. Send valid JSON matching the tool schema.`, 'Ungültiger Werkzeugaufruf');
      }
      switch (call.name) {
        case 'read_note':
          return await this.readNote(session, call.arguments);
        case 'request_note_access':
          return await this.requestAccess(session, call.arguments);
        case 'add_comment':
          return await this.addComment(session, call.arguments);
        case 'add_ping':
          return await this.addPing(session, call.arguments);
        case 'move_cursor':
          return await this.moveCursor(session, call.arguments);
        case 'resolve_annotation':
          return this.resolveAnnotation(session, call.arguments);
        case 'edit_note':
          return await this.editNote(session, call.arguments);
        default:
          return fail(`Unknown tool "${call.name}".`, `Unbekanntes Werkzeug ${shorten(call.name, 40)}`);
      }
    } catch (error) {
      console.error('[scoped-agent] Tool failed', error);
      return fail('The tool failed unexpectedly. Try again or ask the user.', 'Werkzeugfehler');
    }
  }

  private entry(session: Session, args: Record<string, unknown>): ScopeEntry | ToolOutcome {
    const entry = resolveHandle(session, args.note);
    if (!entry) {
      const shared = session.scope.map((e) => e.handle).join(', ') || 'none';
      return fail(`Unknown or unshared note "${String(args.note)}". Shared notes: ${shared}.`, 'Zugriff verweigert: Notiz nicht freigegeben');
    }
    return entry;
  }

  private title(path: string): string {
    return path.split('/').pop()?.replace(/\.md$/, '') ?? path;
  }

  private async readNote(session: Session, args: Record<string, unknown>): Promise<ToolOutcome> {
    const entry = this.entry(session, args);
    if (isOutcome(entry)) {
      return entry;
    }
    const content = await this.ctx.notes.readContent(entry.path);
    if (content === null) {
      return fail(`Note ${entry.handle} no longer exists.`, `„${this.title(entry.path)}“ existiert nicht mehr`);
    }
    const max = this.ctx.settings().maxNoteChars;
    const offset = typeof args.offset === 'number' && args.offset > 0 ? Math.min(Math.floor(args.offset), content.length) : 0;
    const chunk = content.slice(offset, offset + max);
    const end = offset + chunk.length;
    session.lastSeen[entry.path] = contentHash(content);

    const attributes = [
      `handle="${entry.handle}"`,
      `title="${escapeAttr(this.title(entry.path))}"`,
      `access="${entry.access === 'write' ? 'read+write' : 'read'}"`,
      `chars="${content.length}"`,
      offset > 0 || end < content.length ? `range="${offset}-${end}"` : '',
    ].filter(Boolean);
    const parts = [`<note ${attributes.join(' ')}>`, chunk, '</note>'];
    if (end < content.length) {
      parts.push(`(The note continues. Call read_note with offset ${end} to read more.)`);
    }
    const annotationLines = this.describeAnnotations(session, entry.path);
    if (annotationLines.length > 0) {
      parts.push('', 'Your annotations on this note:', ...annotationLines);
    }
    this.ctx.cursor.moveTo(entry.path, content, offset, offset, 'liest …', 'reading');
    return {
      content: parts.join('\n'),
      isError: false,
      summary: `Liest „${this.title(entry.path)}“`,
      icon: 'book-open',
      target: { path: entry.path },
      embeddedPath: entry.path,
    };
  }

  private describeAnnotations(session: Session, path: string): string[] {
    const lines: string[] = [];
    for (const annotation of session.annotations) {
      if (annotation.path !== path) {
        continue;
      }
      const quote = `"${shorten(annotation.anchor.exact, 60)}"`;
      const orphan = annotation.orphaned ? ' [passage no longer found]' : '';
      switch (annotation.kind) {
        case 'comment':
          if (annotation.status === 'open') {
            lines.push(`- ${annotation.label} comment on ${quote}: ${shorten(annotation.body, 120)}${orphan}`);
          }
          break;
        case 'ping':
          if (annotation.status === 'open' && annotation.expiresAt > Date.now()) {
            lines.push(`- ${annotation.label} ping on ${quote}: ${shorten(annotation.text, 60)}${orphan}`);
          }
          break;
        case 'suggestion':
          if (annotation.status === 'pending') {
            lines.push(`- ${annotation.label} pending suggestion replacing ${quote}${annotation.outdated ? ' [outdated: text changed]' : ''}`);
          }
          break;
        case 'change':
          break;
      }
    }
    return lines;
  }

  private async requestAccess(session: Session, args: Record<string, unknown>): Promise<ToolOutcome> {
    const link = typeof args.link === 'string' ? normalizeLinktext(args.link) : '';
    const reason = typeof args.reason === 'string' ? shorten(args.reason, 300) : '';
    const access: AccessLevel = args.access === 'write' ? 'write' : 'read';
    if (!link) {
      return fail('link is required.', 'Zugriffsanfrage ohne Link');
    }

    // Only links that literally appear in a shared note may be requested.
    let sourcePath: string | null = null;
    let targetPath: string | null = null;
    for (const entry of session.scope) {
      const file = this.ctx.notes.getFile(entry.path);
      if (!file) {
        continue;
      }
      const cache = this.ctx.app.metadataCache.getFileCache(file);
      const links = [...(cache?.links ?? []), ...(cache?.embeds ?? []), ...(cache?.frontmatterLinks ?? [])];
      for (const candidate of links) {
        const linkpath = getLinkpath(candidate.link);
        if (linkpath.toLowerCase() !== link.toLowerCase()) {
          continue;
        }
        const dest = this.ctx.app.metadataCache.getFirstLinkpathDest(linkpath, entry.path);
        sourcePath = entry.path;
        targetPath = dest && dest.extension === 'md' ? dest.path : null;
        break;
      }
      if (sourcePath) {
        break;
      }
    }
    if (!sourcePath) {
      return fail(
        'You can only request notes that are linked from a shared note. If you need another note, ask the user to share it.',
        `Zugriffsanfrage abgelehnt: „${shorten(link, 40)}“ ist in keiner freigegebenen Notiz verlinkt`,
      );
    }
    if (!targetPath) {
      return fail('That link does not point to an existing Markdown note.', `Link „${shorten(link, 40)}“ führt zu keiner Notiz`);
    }

    const existing = scopeEntryFor(session, targetPath);
    if (existing && (existing.access === 'write' || access === 'read')) {
      return ok(`Already shared as ${existing.handle} (${existing.access === 'write' ? 'read+write' : 'read only'}). Call read_note to read it.`, `„${this.title(targetPath)}“ ist bereits freigegeben`, 'key-round');
    }
    if (session.deniedPaths.includes(targetPath)) {
      return fail('The user already declined access to this note in this session. Do not ask again.', `Zugriff auf „${this.title(targetPath)}“ wurde bereits abgelehnt`);
    }

    const decision = await this.ctx.askConsent(session, { kind: 'link', path: targetPath, fromPath: sourcePath, reason, requestedAccess: access });
    if (decision === 'granted-read' || decision === 'granted-write') {
      const granted = grantAccess(session, targetPath, decision === 'granted-write' ? 'write' : 'read', 'link-request');
      this.ctx.sessions.touch(session);
      return ok(
        `Access granted: the note is shared as ${granted.handle} (${granted.access === 'write' ? 'read+write' : 'read only'}). Call read_note to read it.`,
        `Zugriff auf „${this.title(targetPath)}“ erhalten (${granted.access === 'write' ? 'lesen & bearbeiten' : 'nur lesen'})`,
        'key-round',
        { path: targetPath },
      );
    }
    if (decision === 'denied') {
      session.deniedPaths.push(targetPath);
      this.ctx.sessions.touch(session);
      return fail('The user declined access to this note. Continue without it and do not ask again.', `Zugriff auf „${this.title(targetPath)}“ abgelehnt`);
    }
    return fail('The request was cancelled.', 'Zugriffsanfrage abgebrochen');
  }

  private async locateQuote(session: Session, args: Record<string, unknown>): Promise<{ entry: ScopeEntry; content: string; from: number; to: number } | ToolOutcome> {
    const entry = this.entry(session, args);
    if (isOutcome(entry)) {
      return entry;
    }
    const content = await this.ctx.notes.readContent(entry.path);
    if (content === null) {
      return fail(`Note ${entry.handle} no longer exists.`, `„${this.title(entry.path)}“ existiert nicht mehr`);
    }
    const quote = typeof args.quote === 'string' ? args.quote : '';
    const match = findQuote(content, quote);
    if (!match.ok) {
      return fail(describeQuoteFailure(match, 'quote'), `Stelle „${shorten(quote, 40)}“ nicht eindeutig gefunden`);
    }
    return { entry, content, from: match.from, to: match.to };
  }

  private async addComment(session: Session, args: Record<string, unknown>): Promise<ToolOutcome> {
    const located = await this.locateQuote(session, args);
    if (isOutcome(located)) {
      return located;
    }
    const body = typeof args.comment === 'string' ? args.comment.trim().slice(0, 2000) : '';
    if (!body) {
      return fail('comment must not be empty.', 'Leerer Kommentar');
    }
    const comment = this.ctx.annotations.addComment(session, located.entry.path, located.content, located.from, located.to, body);
    this.ctx.cursor.moveTo(located.entry.path, located.content, located.from, located.to, 'kommentiert', 'commenting');
    return ok(
      `Comment ${comment.label} added.`,
      `Kommentar ${comment.label} zu „${shorten(comment.anchor.exact, 40)}“`,
      'message-square',
      { path: located.entry.path, annotationId: comment.id },
    );
  }

  private async addPing(session: Session, args: Record<string, unknown>): Promise<ToolOutcome> {
    const located = await this.locateQuote(session, args);
    if (isOutcome(located)) {
      return located;
    }
    const label = typeof args.label === 'string' ? shorten(args.label, 120) : '';
    const ping = this.ctx.annotations.addPing(session, located.entry.path, located.content, located.from, located.to, label || 'Hier');
    this.ctx.cursor.moveTo(located.entry.path, located.content, located.from, located.to, label || 'hier', 'pointing');
    return ok(`Ping ${ping.label} placed.`, `Ping ${ping.label}: ${label || shorten(ping.anchor.exact, 40)}`, 'map-pin', {
      path: located.entry.path,
      annotationId: ping.id,
    });
  }

  private async moveCursor(session: Session, args: Record<string, unknown>): Promise<ToolOutcome> {
    const located = await this.locateQuote(session, args);
    if (isOutcome(located)) {
      return located;
    }
    const label = typeof args.label === 'string' && args.label.trim() ? shorten(args.label, 60) : 'hier';
    this.ctx.cursor.moveTo(located.entry.path, located.content, located.from, located.to, label, 'pointing');
    return ok('Cursor moved.', `Zeigt auf „${shorten(located.content.slice(located.from, located.to), 40)}“`, 'mouse-pointer-2', {
      path: located.entry.path,
      anchor: createAnchor(located.content, located.from, located.to),
    });
  }

  private resolveAnnotation(session: Session, args: Record<string, unknown>): ToolOutcome {
    const label = typeof args.id === 'string' ? args.id : '';
    const annotation = this.ctx.annotations.findByLabel(session, label);
    if (!annotation) {
      return fail(`No annotation "${label}" in this session.`, `Anmerkung ${shorten(label, 10)} nicht gefunden`);
    }
    if (!scopeEntryFor(session, annotation.path)) {
      return fail('That annotation belongs to a note that is no longer shared.', 'Notiz nicht mehr freigegeben');
    }
    if (annotation.kind === 'comment') {
      this.ctx.annotations.resolveComment(annotation.id);
    } else if (annotation.kind === 'ping') {
      this.ctx.annotations.dismissPing(annotation.id);
    } else {
      return fail('Only comments and pings can be resolved by you. Suggestions and changes are decided by the user.', 'Nur Kommentare und Pings können erledigt werden');
    }
    return ok(`${annotation.label} resolved.`, `${annotation.label} erledigt`, 'check');
  }

  private async editNote(session: Session, args: Record<string, unknown>): Promise<ToolOutcome> {
    if (session.mode === 'feedback') {
      return fail('This session is in feedback mode (read-only). Describe changes in the chat or with add_comment instead.', 'Bearbeiten im Feedback-Modus nicht erlaubt');
    }
    const entry = this.entry(session, args);
    if (isOutcome(entry)) {
      return entry;
    }
    if (entry.access !== 'write') {
      return fail(`Note ${entry.handle} is shared read-only. Ask the user for write access if you need to edit it.`, `„${this.title(entry.path)}“ ist nur lesend freigegeben`);
    }
    const edits = parseEdits(args.edits);
    if (!edits) {
      return fail('edits must be an array of {old_text, new_text} objects.', 'Ungültige Änderungsliste');
    }
    const summary = typeof args.summary === 'string' ? shorten(args.summary, 300) : '';
    const content = await this.ctx.notes.readContent(entry.path);
    if (content === null) {
      return fail(`Note ${entry.handle} no longer exists.`, `„${this.title(entry.path)}“ existiert nicht mehr`);
    }
    const settings = this.ctx.settings();
    let plan = validateEdits(content, edits, settings.guard, this.ctx.annotations.pendingRanges(entry.path, content));
    if (!plan.ok) {
      return fail(plan.errors.join('\n'), `Änderung an „${this.title(entry.path)}“ abgelehnt (ungültig)`);
    }

    let planned = content;
    if (plan.risks.length > 0) {
      const decision = await this.ctx.askConsent(session, {
        kind: 'risky-edit',
        path: entry.path,
        edit: {
          path: entry.path,
          reasons: plan.risks.map((risk) => risk.message),
          hunks: plan.hunks.map((hunk) => ({ oldText: hunk.oldText, newText: hunk.newText })),
          summary,
        },
      });
      if (decision !== 'approved') {
        const why = plan.risks.map((risk) => risk.code).join(', ');
        return fail(
          decision === 'denied' ? `The user rejected this edit (${why}). Do not retry it; ask the user how to proceed.` : 'The edit was cancelled.',
          `Riskante Änderung an „${this.title(entry.path)}“ ${decision === 'denied' ? 'abgelehnt' : 'abgebrochen'}`,
        );
      }
      // The user may have typed while the card was open: plan again on the current text.
      const current = await this.ctx.notes.readContent(entry.path);
      if (current === null) {
        return fail(`Note ${entry.handle} no longer exists.`, `„${this.title(entry.path)}“ existiert nicht mehr`);
      }
      if (current !== content) {
        plan = validateEdits(current, edits, settings.guard, this.ctx.annotations.pendingRanges(entry.path, current));
        if (!plan.ok) {
          return fail(`The note changed while waiting for confirmation: ${plan.errors.join(' ')} Read it again.`, `„${this.title(entry.path)}“ hat sich zwischenzeitlich geändert`);
        }
      }
      planned = current;
    }

    if (session.mode === 'propose') {
      const suggestions = this.ctx.annotations.addSuggestions(session, entry.path, planned, plan.hunks, summary);
      const first = suggestions[0];
      this.ctx.cursor.moveTo(entry.path, planned, first.anchor.start, first.anchor.end, 'schlägt vor', 'editing');
      const labels = suggestions.map((s) => s.label).join(', ');
      return ok(
        `Created suggestion(s) ${labels}. They are shown inline; the user will accept or reject them. They are NOT applied yet.`,
        `${suggestions.length === 1 ? 'Vorschlag' : `${suggestions.length} Vorschläge`} für „${this.title(entry.path)}“${summary ? `: ${summary}` : ''}`,
        'git-pull-request-draft',
        { path: entry.path, annotationId: first.id },
      );
    }

    const written = await this.ctx.notes.applyPlanned(entry.path, planned, plan.hunks);
    if (!written.ok) {
      return fail(
        written.reason === 'changed' ? 'The note changed before the edit could be applied. Call read_note and try again.' : 'The edit could not be written.',
        `Änderung an „${this.title(entry.path)}“ nicht geschrieben`,
      );
    }
    const changes = this.ctx.annotations.addChanges(session, entry.path, written.content, resultRanges(plan.hunks), summary);
    session.lastSeen[entry.path] = contentHash(written.content);
    const first = changes[0];
    this.ctx.cursor.moveTo(entry.path, written.content, first.anchor.start, first.anchor.end, 'hat geändert', 'editing');
    return ok(
      `Applied ${changes.length} edit(s) (${changes.map((c) => c.label).join(', ')}). They are highlighted for the user, who can revert them.`,
      `Hat „${this.title(entry.path)}“ geändert (${changes.length} ${changes.length === 1 ? 'Stelle' : 'Stellen'})${summary ? `: ${summary}` : ''}`,
      'pencil',
      { path: entry.path, annotationId: first.id },
    );
  }
}

/**
 * Normalizes link text: strips brackets, aliases, headings and block references.
 *
 * @param raw - Link as the model wrote it.
 * @returns The bare link path.
 */
export function normalizeLinktext(raw: string): string {
  let link = raw.trim();
  link = link.replace(/^!?\[\[/, '').replace(/\]\]$/, '');
  link = link.split('|')[0];
  return getLinkpath(link).trim();
}

function parseEdits(raw: unknown): EditRequest[] | null {
  if (!Array.isArray(raw)) {
    return null;
  }
  const edits: EditRequest[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) {
      return null;
    }
    const record = item as Record<string, unknown>;
    const oldText = record.old_text ?? record.oldText;
    const newText = record.new_text ?? record.newText;
    if (typeof oldText !== 'string' || typeof newText !== 'string') {
      return null;
    }
    edits.push({ oldText, newText });
  }
  return edits;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

function ok(content: string, summary: string, icon: string, target?: ChatTarget): ToolOutcome {
  return { content, isError: false, summary, icon, target };
}

function fail(content: string, summary: string): ToolOutcome {
  return { content, isError: true, summary, icon: 'circle-alert' };
}

function isOutcome(value: unknown): value is ToolOutcome {
  return typeof value === 'object' && value !== null && 'isError' in value && 'summary' in value;
}

