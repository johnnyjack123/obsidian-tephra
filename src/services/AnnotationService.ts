import { Events, Notice, type EventRef } from 'obsidian';
import { createAnchor, locateStrict, mapRangeThroughHunks, resolveAnchor } from '../core/anchor';
import { pluginCodeChanged } from '../core/codeBlocks';
import type { PlannedHunk } from '../core/editValidator';
import { sameTableText } from '../core/realign';
import { newId, nextLabel } from '../core/session';
import type { RenderItem } from '../editor/state';
import { t } from '../i18n';
import type { TephraSettings } from '../settings';
import type { Annotation, ChangeAnnotation, CommentAnnotation, PingAnnotation, Session, SuggestionAnnotation } from '../types';
import type { NoteAccess, NoteWrite } from './NoteAccess';
import { asUser } from '../security/FileGuard';
import type { SessionManager } from './SessionManager';

/** An annotation together with the session that owns it. */
export interface OwnedAnnotation {
  /** Owning session. */
  session: Session;
  /** The annotation. */
  annotation: Annotation;
}

/** A position reported by an editor for an item it is tracking. */
export interface ReportedPosition {
  /** Annotation id. */
  id: string;
  /** Mapped start. */
  from: number;
  /** Mapped end. */
  to: number;
  /** Revision the editor's item had. */
  revision: number;
}

/** Outcome of accepting several suggestions at once. */
export interface BulkAcceptResult {
  /** Suggestions written into the note. */
  applied: number;
  /** Suggestions left pending because they touch plugin code; the user accepts each on its own. */
  held: number;
}

/**
 * Creates, locates and resolves annotations (comments, pings, suggestions and
 * tracked changes). Annotations are stored in the session files, never in
 * the note; this service keeps their anchors in sync with the note text.
 *
 * Events:
 * - `changed` (path): editors showing the note must redraw.
 * - `meta` (): status flags (orphaned, outdated) changed; lists should refresh.
 */
export class AnnotationService extends Events {
  private metaTimer: number | null = null;
  /** Suggestions whose acceptance is being written, with its outcome: until it is done, nothing else decides them. */
  private readonly accepting = new Map<string, Promise<unknown>>();

  /**
   * @param sessions - Session storage.
   * @param notes - Note reader/writer.
   * @param settings - Returns the current settings.
   */
  constructor(
    private readonly sessions: SessionManager,
    private readonly notes: NoteAccess,
    private readonly settings: () => TephraSettings,
  ) {
    super();
    this.notes.onWrite((write) => this.followWrite(write));
  }

  /**
   * Moves the anchors of all annotations on a note along with a write, so
   * later accepts and reverts find their text where it is now, also when the
   * note is not open in an editor (where the editor would map positions
   * itself). Annotations whose text the write touched keep their anchor.
   *
   * @param write - The completed write.
   */
  followWrite(write: NoteWrite): void {
    const dirty = new Set<Session>();
    for (const { session, annotation } of this.forPath(write.path)) {
      const anchor = annotation.anchor;
      const range = write.before.slice(anchor.start, anchor.end) === anchor.exact ? { from: anchor.start, to: anchor.end } : locateStrict(write.before, anchor, anchor.exact);
      if (!range) {
        continue;
      }
      const mapped = mapRangeThroughHunks(range.from, range.to, write.hunks);
      if (!mapped) {
        continue;
      }
      // The revision (updatedAt) stays: positions the editor reports for this annotation remain valid.
      annotation.anchor = createAnchor(write.after, mapped.from, mapped.to);
      dirty.add(session);
    }
    for (const session of dirty) {
      this.sessions.persistQuietly(session);
    }
  }

  /**
   * Subscribes to annotation changes on a note.
   *
   * @param callback - Receives the note path.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onChanged(callback: (path: string) => void): EventRef {
    return this.on('changed', (...data: unknown[]) => callback(data[0] as string));
  }

  /**
   * Subscribes to status flag changes (orphaned, outdated).
   *
   * @param callback - Called without arguments.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onMeta(callback: () => void): EventRef {
    return this.on('meta', () => callback());
  }

  /**
   * Finds an annotation by id across all sessions.
   *
   * @param id - Annotation id.
   * @returns The annotation and its session, or `null`.
   */
  find(id: string): OwnedAnnotation | null {
    for (const session of this.sessions.all()) {
      const annotation = session.annotations.find((a) => a.id === id);
      if (annotation) {
        return { session, annotation };
      }
    }
    return null;
  }

  /**
   * Finds an annotation by its short label within one session.
   *
   * @param session - The session.
   * @param label - Label such as `c3`.
   * @returns The annotation or `undefined`.
   */
  findByLabel(session: Session, label: string): Annotation | undefined {
    const normalized = label.trim().toLowerCase();
    return session.annotations.find((a) => a.label === normalized);
  }

  /**
   * Lists every annotation on a note, from all sessions.
   *
   * @param path - Vault path.
   * @returns Annotations with their sessions.
   */
  forPath(path: string): OwnedAnnotation[] {
    const result: OwnedAnnotation[] = [];
    for (const session of this.sessions.all()) {
      for (const annotation of session.annotations) {
        if (annotation.path === path) {
          result.push({ session, annotation });
        }
      }
    }
    return result;
  }

  /**
   * Tells whether an annotation should currently be drawn in the editor.
   *
   * @param annotation - The annotation.
   * @param now - Current time.
   * @returns `true` if it is active.
   */
  isActive(annotation: Annotation, now = Date.now()): boolean {
    switch (annotation.kind) {
      case 'comment':
        return annotation.status === 'open';
      case 'ping':
        return annotation.status === 'open' && annotation.expiresAt > now;
      case 'suggestion':
        return annotation.status === 'pending';
      case 'change':
        return annotation.status === 'open';
    }
  }

  /**
   * Computes what an editor should draw for a note. Positions the editor
   * already tracks are reused when their revision is current; everything else
   * is located from its stored anchor. Annotations that cannot be located are
   * flagged as orphaned instead of being drawn at a wrong place.
   *
   * @param path - Vault path.
   * @param doc - Current editor text.
   * @param mapped - Positions the editor currently tracks, by id.
   * @returns Items to draw (without the cursor).
   */
  renderItems(path: string, doc: string, mapped: Map<string, ReportedPosition>): RenderItem[] {
    const now = Date.now();
    const items: RenderItem[] = [];
    const dirty = new Set<Session>();
    let metaChanged = false;

    for (const { session, annotation } of this.forPath(path)) {
      if (!this.isActive(annotation, now)) {
        continue;
      }
      const tracked = mapped.get(annotation.id);
      let range: { from: number; to: number } | null = tracked && tracked.revision === annotation.updatedAt ? tracked : null;
      if (!range) {
        // An insertion point has no text of its own to search for: only a place its context confirms will do.
        range = annotation.anchor.exact.length === 0 ? locateStrict(doc, annotation.anchor, '') : resolveAnchor(doc, annotation.anchor);
      }
      const collapsed = range !== null && range.from === range.to && annotation.anchor.exact.length > 0 && annotation.kind === 'comment';
      const orphaned = range === null || collapsed;
      if (annotation.orphaned !== orphaned) {
        annotation.orphaned = orphaned;
        metaChanged = true;
        dirty.add(session);
      }
      if (!range || orphaned) {
        continue;
      }
      const current = doc.slice(range.from, range.to);
      const item: RenderItem = {
        id: annotation.id,
        label: annotation.label,
        kind: annotation.kind,
        from: range.from,
        to: range.to,
        revision: annotation.updatedAt,
        text: '',
        secondary: '',
        note: '',
        outdated: false,
        revertible: false,
        idle: false,
      };
      switch (annotation.kind) {
        case 'comment':
          item.text = annotation.body;
          item.edited = annotation.editedAt !== undefined;
          break;
        case 'ping':
          item.text = annotation.text;
          break;
        case 'suggestion': {
          if (sameTableText(current, annotation.oldText)) {
            // Obsidian padded the table's columns; the suggestion now replaces the padded row.
            annotation.oldText = current;
            dirty.add(session);
          }
          item.text = annotation.newText;
          item.secondary = annotation.oldText;
          item.note = annotation.reason;
          const outdated = current !== annotation.oldText;
          item.outdated = outdated;
          if (annotation.outdated !== outdated) {
            annotation.outdated = outdated;
            metaChanged = true;
            dirty.add(session);
          }
          break;
        }
        case 'change':
          if (sameTableText(current, annotation.newText)) {
            annotation.newText = current;
            dirty.add(session);
          }
          item.text = annotation.oldText;
          item.secondary = annotation.newText;
          item.note = annotation.reason;
          item.revertible = current === annotation.newText;
          break;
      }
      items.push(item);
    }

    for (const session of dirty) {
      this.sessions.persistQuietly(session);
    }
    if (metaChanged) {
      this.scheduleMeta();
    }
    return items;
  }

  /**
   * Stores positions an editor mapped through user edits, so the anchors stay
   * accurate even if the note is changed outside Obsidian later.
   *
   * @param path - Vault path.
   * @param doc - Current editor text.
   * @param positions - Mapped positions.
   */
  reportPositions(path: string, doc: string, positions: ReportedPosition[]): void {
    const dirty = new Set<Session>();
    for (const position of positions) {
      const owned = this.find(position.id);
      if (!owned || owned.annotation.path !== path || owned.annotation.updatedAt !== position.revision) {
        continue;
      }
      const { annotation } = owned;
      if (annotation.anchor.start === position.from && annotation.anchor.end === position.to && doc.slice(position.from, position.to) === annotation.anchor.exact) {
        continue;
      }
      // A passage whose text is gone keeps its last anchor: an empty one could never be found again.
      if (position.from === position.to && annotation.anchor.exact.length > 0) {
        continue;
      }
      annotation.anchor = createAnchor(doc, position.from, position.to);
      dirty.add(owned.session);
    }
    for (const session of dirty) {
      this.sessions.persistQuietly(session);
    }
  }

  /**
   * Adds a comment.
   *
   * @param session - Owning session.
   * @param path - Vault path.
   * @param doc - Current note text.
   * @param from - Start of the commented passage.
   * @param to - End of the commented passage.
   * @param body - Plain-text comment.
   * @returns The new comment.
   */
  addComment(session: Session, path: string, doc: string, from: number, to: number, body: string): CommentAnnotation {
    const now = Date.now();
    const comment: CommentAnnotation = {
      id: newId('a'),
      label: nextLabel(session, 'c'),
      sessionId: session.id,
      path,
      anchor: createAnchor(doc, from, to),
      createdAt: now,
      updatedAt: now,
      orphaned: false,
      kind: 'comment',
      body,
      status: 'open',
    };
    this.add(session, comment);
    return comment;
  }

  /**
   * Adds a ping that is visible for the configured duration.
   *
   * @param session - Owning session.
   * @param path - Vault path.
   * @param doc - Current note text.
   * @param from - Start of the marked passage.
   * @param to - End of the marked passage.
   * @param text - Short label.
   * @returns The new ping.
   */
  addPing(session: Session, path: string, doc: string, from: number, to: number, text: string): PingAnnotation {
    const now = Date.now();
    const ping: PingAnnotation = {
      id: newId('a'),
      label: nextLabel(session, 'p'),
      sessionId: session.id,
      path,
      anchor: createAnchor(doc, from, to),
      createdAt: now,
      updatedAt: now,
      orphaned: false,
      kind: 'ping',
      text,
      expiresAt: now + this.settings().pingSeconds * 1000,
      status: 'open',
    };
    this.add(session, ping);
    return ping;
  }

  /**
   * Turns validated hunks into pending suggestions (mode `propose`).
   *
   * @param session - Owning session.
   * @param path - Vault path.
   * @param doc - Note text the hunks were planned against.
   * @param hunks - Validated hunks.
   * @param reason - The agent's summary, shown on the cards of hunks without an explanation of their own.
   * @param warnings - What the user should check before accepting (canvases and bases, whose raw text hides it).
   * @returns The new suggestions in document order.
   */
  addSuggestions(session: Session, path: string, doc: string, hunks: PlannedHunk[], reason: string, warnings: string[] = []): SuggestionAnnotation[] {
    const now = Date.now();
    const batchId = newId('b');
    const created = [...hunks]
      .sort((a, b) => a.from - b.from)
      .map(
        (hunk): SuggestionAnnotation => ({
          id: newId('a'),
          label: nextLabel(session, 's'),
          sessionId: session.id,
          path,
          anchor: createAnchor(doc, hunk.from, hunk.to),
          createdAt: now,
          updatedAt: now,
          orphaned: false,
          kind: 'suggestion',
          oldText: hunk.oldText,
          newText: hunk.newText,
          reason: hunk.explanation || reason,
          batchId,
          status: 'pending',
          outdated: false,
          ...(warnings.length > 0 ? { warnings } : {}),
        }),
      );
    for (const suggestion of created) {
      session.annotations.push(suggestion);
    }
    this.sessions.touch(session);
    this.trigger('changed', path);
    return created;
  }

  /**
   * Records edits that were already applied, so they can be highlighted and reverted.
   *
   * @param session - Owning session.
   * @param path - Vault path.
   * @param newDoc - Note text after the edit.
   * @param applied - Each hunk with the range of its new text in `newDoc`.
   * @param reason - The agent's summary, shown on the cards of hunks without an explanation of their own.
   * @returns The new change records in document order.
   */
  addChanges(session: Session, path: string, newDoc: string, applied: Array<{ hunk: PlannedHunk; from: number; to: number }>, reason: string): ChangeAnnotation[] {
    const now = Date.now();
    const batchId = newId('b');
    const created = applied.map(
      ({ hunk, from, to }): ChangeAnnotation => ({
        id: newId('a'),
        label: nextLabel(session, 'e'),
        sessionId: session.id,
        path,
        anchor: createAnchor(newDoc, from, to),
        createdAt: now,
        updatedAt: now,
        orphaned: false,
        kind: 'change',
        oldText: hunk.oldText,
        newText: hunk.newText,
        reason: hunk.explanation || reason,
        batchId,
        status: 'open',
      }),
    );
    for (const change of created) {
      session.annotations.push(change);
    }
    this.sessions.touch(session);
    this.trigger('changed', path);
    return created;
  }

  /**
   * Returns the current ranges of pending suggestions on a note, used to keep
   * new edits from overlapping them.
   *
   * @param path - Vault path.
   * @param doc - Current note text.
   * @param except - Ids of suggestions to leave out, such as those a revision replaces.
   * @param sessionId - The chat that asks: its own suggestions are marked as such, since labels repeat across chats.
   * @returns Located ranges with id and label.
   */
  pendingRanges(path: string, doc: string, except: ReadonlySet<string> = new Set(), sessionId?: string): Array<{ from: number; to: number; label: string; id: string; own: boolean }> {
    const ranges: Array<{ from: number; to: number; label: string; id: string; own: boolean }> = [];
    for (const { session, annotation } of this.forPath(path)) {
      if (annotation.kind === 'suggestion' && annotation.status === 'pending' && !except.has(annotation.id)) {
        const range = resolveAnchor(doc, annotation.anchor);
        if (range) {
          ranges.push({ from: range.from, to: range.to, label: annotation.label, id: annotation.id, own: session.id === sessionId });
        }
      }
    }
    return ranges;
  }

  /**
   * Tells whether a suggestion still waits for the user: pending, and not
   * being accepted right now.
   *
   * @param id - Suggestion id.
   * @returns `true` if nobody decided it yet.
   */
  isUndecided(id: string): boolean {
    const owned = this.find(id);
    return owned !== null && owned.annotation.kind === 'suggestion' && owned.annotation.status === 'pending' && !this.accepting.has(id);
  }

  /**
   * Applies a pending suggestion after verifying the note still contains the
   * exact text it was made for.
   *
   * @param id - Suggestion id.
   * @param hint - Position the editor currently shows, if known.
   * @returns `true` if the suggestion was applied.
   */
  async acceptSuggestion(id: string, hint?: { from: number; to: number }): Promise<boolean> {
    return (await this.tryAccept(id, hint, false)) === 'accepted';
  }

  /**
   * Applies a suggestion. Accepted in bulk, a suggestion that touches plugin
   * code is held back: the user accepts it on its own, after seeing it.
   */
  private async tryAccept(id: string, hint: { from: number; to: number } | undefined, bulk: boolean): Promise<'accepted' | 'held' | 'failed'> {
    if (!this.isUndecided(id)) {
      return 'failed';
    }
    // While the note is read and written, a reject or the agent's revision must not decide it a second time.
    const run = this.acceptNow(id, hint, bulk);
    this.accepting.set(id, run);
    try {
      return await run;
    } finally {
      this.accepting.delete(id);
    }
  }

  /**
   * Waits until the user's acceptances in progress of these suggestions are
   * done, successful or not.
   *
   * @param ids - Suggestion ids.
   */
  async settled(ids: Iterable<string>): Promise<void> {
    for (const id of ids) {
      await this.accepting.get(id)?.catch(() => undefined);
    }
  }

  private async acceptNow(id: string, hint: { from: number; to: number } | undefined, bulk: boolean): Promise<'accepted' | 'held' | 'failed'> {
    const owned = this.find(id);
    if (!owned || owned.annotation.kind !== 'suggestion') {
      return 'failed';
    }
    const { session, annotation } = owned;
    const content = await this.notes.readContent(annotation.path, asUser(session));
    const range = content === null ? null : this.locate(content, annotation, annotation.oldText, hint);
    if (content === null || !range) {
      annotation.outdated = true;
      this.sessions.touch(session);
      this.trigger('changed', annotation.path);
      new Notice(t('notice.suggestionOutdated', { label: annotation.label }));
      return 'failed';
    }
    if (bulk && pluginCodeChanged(content, content.slice(0, range.from) + annotation.newText + content.slice(range.to))) {
      return 'held';
    }
    const result = await this.notes.replaceRange(annotation.path, range.from, range.to, annotation.oldText, annotation.newText, asUser(session), 'accept');
    if (!result.ok) {
      new Notice(
        result.reason === 'changed'
          ? t('notice.suggestionChanged', { label: annotation.label })
          : result.reason === 'invalid'
            ? t('notice.fileInvalid', { label: annotation.label })
            : t('notice.suggestionWriteFailed', { label: annotation.label }),
      );
      return 'failed';
    }
    const now = Date.now();
    annotation.status = 'accepted';
    annotation.updatedAt = now;
    const change: ChangeAnnotation = {
      id: newId('a'),
      label: nextLabel(session, 'e'),
      sessionId: session.id,
      path: annotation.path,
      anchor: createAnchor(result.content, range.from, range.from + annotation.newText.length),
      createdAt: now,
      updatedAt: now,
      orphaned: false,
      kind: 'change',
      oldText: annotation.oldText,
      newText: annotation.newText,
      reason: annotation.reason,
      batchId: annotation.batchId,
      status: 'open',
    };
    session.annotations.push(change);
    this.sessions.touch(session);
    this.trigger('changed', annotation.path);
    return 'accepted';
  }

  /**
   * Rejects a pending suggestion. The note is not touched. One that is being
   * accepted right now stays with the acceptance.
   *
   * @param id - Suggestion id.
   * @returns `true` if the suggestion was rejected.
   */
  rejectSuggestion(id: string): boolean {
    const owned = this.find(id);
    if (!owned || owned.annotation.kind !== 'suggestion' || !this.isUndecided(id)) {
      return false;
    }
    owned.annotation.status = 'rejected';
    owned.annotation.updatedAt = Date.now();
    this.sessions.touch(owned.session);
    this.trigger('changed', owned.annotation.path);
    return true;
  }

  /**
   * Withdraws pending suggestions the agent replaced with a revised version.
   * Suggestions the user decided in the meantime, or is accepting right now,
   * stay as they are.
   *
   * @param ids - Suggestion ids.
   * @param by - Labels of the suggestions or changes that replace them.
   * @returns Labels of the suggestions withdrawn.
   */
  replaceSuggestions(ids: readonly string[], by: readonly string[]): string[] {
    const now = Date.now();
    const withdrawn: string[] = [];
    for (const id of ids) {
      const owned = this.find(id);
      if (!owned || owned.annotation.kind !== 'suggestion' || !this.isUndecided(id)) {
        continue;
      }
      owned.annotation.status = 'replaced';
      owned.annotation.replacedBy = [...by];
      owned.annotation.updatedAt = now;
      withdrawn.push(owned.annotation.label);
      this.sessions.touch(owned.session);
      this.trigger('changed', owned.annotation.path);
    }
    return withdrawn;
  }

  /**
   * Accepts every pending, applicable suggestion on a note.
   *
   * @param path - Vault path.
   * @param sessionId - Only suggestions of this chat; all chats if omitted (the command for the whole note).
   * @returns Applied suggestions, and those held back because they touch plugin code.
   */
  async acceptAll(path: string, sessionId?: string): Promise<BulkAcceptResult> {
    const pending = this.forPath(path).filter(
      ({ session, annotation }) => annotation.kind === 'suggestion' && annotation.status === 'pending' && (sessionId === undefined || session.id === sessionId),
    );
    return this.acceptMany(pending.map(({ annotation }) => annotation.id));
  }

  private async acceptMany(ids: string[]): Promise<BulkAcceptResult> {
    const result: BulkAcceptResult = { applied: 0, held: 0 };
    for (const id of ids) {
      const outcome = await this.tryAccept(id, undefined, true);
      if (outcome === 'accepted') {
        result.applied++;
      } else if (outcome === 'held') {
        result.held++;
      }
    }
    return result;
  }

  /**
   * Summarizes the suggestions created by one edit_note call.
   *
   * @param batchId - Batch id shared by the suggestions.
   * @returns Counts per status.
   */
  batchStatus(batchId: string): { pending: number; accepted: number; rejected: number; replaced: number; outdated: number } {
    const counts = { pending: 0, accepted: 0, rejected: 0, replaced: 0, outdated: 0 };
    for (const session of this.sessions.all()) {
      for (const annotation of session.annotations) {
        if (annotation.kind === 'suggestion' && annotation.batchId === batchId) {
          counts[annotation.status]++;
          if (annotation.status === 'pending' && annotation.outdated) {
            counts.outdated++;
          }
        }
      }
    }
    return counts;
  }

  /**
   * Accepts every pending suggestion of one edit_note call.
   *
   * @param batchId - Batch id.
   * @returns Applied suggestions, and those held back because they touch plugin code.
   */
  async acceptBatch(batchId: string): Promise<BulkAcceptResult> {
    const ids: string[] = [];
    for (const session of this.sessions.all()) {
      ids.push(...session.annotations.filter((a): a is SuggestionAnnotation => a.kind === 'suggestion' && a.batchId === batchId && a.status === 'pending').map((a) => a.id));
    }
    return this.acceptMany(ids);
  }

  /**
   * Rejects every pending suggestion of one edit_note call.
   *
   * @param batchId - Batch id.
   */
  rejectBatch(batchId: string): void {
    for (const session of this.sessions.all()) {
      for (const annotation of session.annotations) {
        if (annotation.kind === 'suggestion' && annotation.batchId === batchId && annotation.status === 'pending') {
          this.rejectSuggestion(annotation.id);
        }
      }
    }
  }

  /**
   * Rejects every pending suggestion on a note.
   *
   * @param path - Vault path.
   * @returns Number of rejected suggestions.
   */
  rejectAll(path: string): number {
    const pending = this.forPath(path).filter(({ annotation }) => annotation.kind === 'suggestion' && annotation.status === 'pending');
    return pending.filter(({ annotation }) => this.rejectSuggestion(annotation.id)).length;
  }

  /**
   * Restores the text from before an agent change, if the changed text is still untouched.
   *
   * @param id - Change id.
   * @param hint - Position the editor currently shows, if known.
   * @returns `true` if the change was reverted.
   */
  async revertChange(id: string, hint?: { from: number; to: number }): Promise<boolean> {
    const owned = this.find(id);
    if (!owned || owned.annotation.kind !== 'change' || owned.annotation.status !== 'open') {
      return false;
    }
    const { session, annotation } = owned;
    const content = await this.notes.readContent(annotation.path, asUser(session));
    const range = content === null ? null : this.locate(content, annotation, annotation.newText, hint);
    if (!range) {
      new Notice(t('notice.revertOutdated', { label: annotation.label }));
      return false;
    }
    const result = await this.notes.replaceRange(annotation.path, range.from, range.to, annotation.newText, annotation.oldText, asUser(session), 'revert');
    if (!result.ok) {
      new Notice(result.reason === 'invalid' ? t('notice.fileInvalid', { label: annotation.label }) : t('notice.revertFailed', { label: annotation.label }));
      return false;
    }
    annotation.status = 'reverted';
    annotation.updatedAt = Date.now();
    this.restoreReplaced(session, annotation.path);
    this.sessions.touch(session);
    this.trigger('changed', annotation.path);
    return true;
  }

  /**
   * Brings back suggestions an applied revision withdrew, once the user
   * reverted every change of that revision: the note reads as it did when
   * they were made.
   */
  private restoreReplaced(session: Session, path: string): void {
    const changes = new Map<string, ChangeAnnotation>();
    for (const annotation of session.annotations) {
      if (annotation.kind === 'change' && annotation.path === path) {
        changes.set(annotation.label, annotation);
      }
    }
    for (const annotation of session.annotations) {
      if (annotation.kind !== 'suggestion' || annotation.status !== 'replaced' || annotation.path !== path || !annotation.replacedBy) {
        continue;
      }
      const by = annotation.replacedBy.map((label) => changes.get(label));
      if (by.length > 0 && by.every((change) => change?.status === 'reverted')) {
        annotation.status = 'pending';
        delete annotation.replacedBy;
        annotation.updatedAt = Date.now();
      }
    }
  }

  /**
   * Acknowledges a change: it stays in the note and is no longer highlighted.
   *
   * @param id - Change id.
   */
  keepChange(id: string): void {
    this.setStatus(id, 'change', 'kept');
  }

  /**
   * Acknowledges all open changes on a note.
   *
   * @param path - Vault path.
   */
  keepAll(path: string): void {
    for (const { annotation } of this.forPath(path)) {
      if (annotation.kind === 'change' && annotation.status === 'open') {
        this.keepChange(annotation.id);
      }
    }
  }

  /**
   * Replaces the text of an open comment with the agent's revision. Its place
   * in the note stays the same.
   *
   * @param id - Comment id.
   * @param body - The new text.
   * @returns `false` if the comment is gone or no longer open.
   */
  editComment(id: string, body: string): boolean {
    const owned = this.find(id);
    if (!owned || owned.annotation.kind !== 'comment' || owned.annotation.status !== 'open') {
      return false;
    }
    if (owned.annotation.body === body) {
      return true;
    }
    const now = Date.now();
    owned.annotation.body = body;
    owned.annotation.editedAt = now;
    owned.annotation.updatedAt = now;
    this.sessions.touch(owned.session);
    this.trigger('changed', owned.annotation.path);
    return true;
  }

  /**
   * Marks a comment as resolved.
   *
   * @param id - Comment id.
   */
  resolveComment(id: string): void {
    this.setStatus(id, 'comment', 'resolved');
  }

  /**
   * Re-opens a resolved comment.
   *
   * @param id - Comment id.
   */
  reopenComment(id: string): void {
    this.setStatus(id, 'comment', 'open');
  }

  /**
   * Hides a ping.
   *
   * @param id - Ping id.
   */
  dismissPing(id: string): void {
    this.setStatus(id, 'ping', 'dismissed');
  }

  /**
   * Shows an expired or dismissed ping again for the configured duration.
   *
   * @param id - Ping id.
   */
  reshowPing(id: string): void {
    const owned = this.find(id);
    if (!owned || owned.annotation.kind !== 'ping') {
      return;
    }
    owned.annotation.status = 'open';
    owned.annotation.expiresAt = Date.now() + this.settings().pingSeconds * 1000;
    owned.annotation.updatedAt = Date.now();
    this.sessions.touch(owned.session);
    this.trigger('changed', owned.annotation.path);
  }

  /**
   * Deletes a comment or ping (suggestions and changes are kept as history).
   *
   * @param id - Annotation id.
   */
  deleteAnnotation(id: string): void {
    const owned = this.find(id);
    if (!owned || (owned.annotation.kind !== 'comment' && owned.annotation.kind !== 'ping')) {
      return;
    }
    owned.session.annotations = owned.session.annotations.filter((a) => a.id !== id);
    this.sessions.touch(owned.session);
    this.trigger('changed', owned.annotation.path);
  }

  /**
   * Re-attaches an orphaned annotation to a new passage.
   *
   * @param id - Annotation id.
   * @param doc - Current note text.
   * @param from - New start.
   * @param to - New end.
   */
  reattach(id: string, doc: string, from: number, to: number): void {
    const owned = this.find(id);
    if (!owned) {
      return;
    }
    owned.annotation.anchor = createAnchor(doc, from, to);
    owned.annotation.orphaned = false;
    owned.annotation.updatedAt = Date.now();
    this.sessions.touch(owned.session);
    this.trigger('changed', owned.annotation.path);
  }

  private add(session: Session, annotation: Annotation): void {
    session.annotations.push(annotation);
    this.sessions.touch(session);
    this.trigger('changed', annotation.path);
  }

  private setStatus<K extends Annotation['kind']>(id: string, kind: K, status: Extract<Annotation, { kind: K }>['status']): void {
    const owned = this.find(id);
    if (!owned || owned.annotation.kind !== kind) {
      return;
    }
    (owned.annotation as Extract<Annotation, { kind: K }>).status = status;
    owned.annotation.updatedAt = Date.now();
    this.sessions.touch(owned.session);
    this.trigger('changed', owned.annotation.path);
  }

  /**
   * Where to write: the editor's position if it holds the expected text,
   * otherwise only a place confirmed by its context. An empty text is found
   * everywhere, so for an insertion point the editor's position must be
   * confirmed by its context too.
   */
  private locate(content: string, annotation: Annotation, expected: string, hint?: { from: number; to: number }): { from: number; to: number } | null {
    if (hint && expected.length > 0 && content.slice(hint.from, hint.to) === expected) {
      return hint;
    }
    if (hint && expected.length === 0) {
      return locateStrict(content, { ...annotation.anchor, start: hint.from, end: hint.from }, expected);
    }
    return locateStrict(content, annotation.anchor, expected);
  }

  private scheduleMeta(): void {
    if (this.metaTimer !== null) {
      return;
    }
    this.metaTimer = window.setTimeout(() => {
      this.metaTimer = null;
      this.trigger('meta');
    }, 300);
  }
}
