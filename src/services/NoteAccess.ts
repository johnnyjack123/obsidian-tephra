import { Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { MarkdownView, parseYaml, TextFileView, TFile, type App, type WorkspaceLeaf } from 'obsidian';
import { applyHunks, type PlannedHunk } from '../core/editValidator';
import { NOTE_VIEW_TYPES, noteKindOf, noteProblems } from '../core/noteFiles';
import { agentEditAnnotation } from '../editor/state';
import { NoteGate, type NoteRequester } from '../security/FileGuard';

/**
 * Outcome of a write that is only performed if the note still has the
 * expected content. `invalid`: the result would not be a valid canvas or
 * base, so nothing was written; `problems` says why.
 */
export type GuardedWriteResult = { ok: true; content: string } | { ok: false; reason: 'missing' | 'changed' | 'failed' } | { ok: false; reason: 'invalid'; problems: string[] };

/**
 * Who caused a write: an edit by the agent, a suggestion of the agent the
 * user accepted, or the user reverting a change.
 */
export type WriteOrigin = 'agent' | 'accept' | 'revert';

/** A completed write, as reported to {@link NoteAccess.onWrite} listeners. */
export interface NoteWrite {
  /** Vault path of the note. */
  path: string;
  /** Note text before the write. */
  before: string;
  /** Note text after the write. */
  after: string;
  /** The replacements, with offsets into `before`. */
  hunks: PlannedHunk[];
  /** Who caused the write. */
  origin: WriteOrigin;
}

/**
 * The only place that reads or writes note content. Reads prefer the live
 * editor buffer (which may be ahead of the file on disk); writes are always
 * conditional on the note still containing exactly what the edit was planned
 * against, so a stale plan can never overwrite newer text.
 *
 * Every read and write passes the {@link NoteGate} first, which allows only
 * notes shared with the asking chat. The scope checks in the tool executor
 * stay in front of it; the gate holds even if one of them has a bug.
 */
export class NoteAccess {
  private readonly writeListeners: Array<(write: NoteWrite) => void> = [];
  private readonly gate: NoteGate;

  /**
   * @param app - The Obsidian app.
   */
  constructor(private readonly app: App) {
    this.gate = new NoteGate(app);
  }

  /**
   * Registers a listener that runs after every successful write, before the
   * write's caller continues. Lets annotations follow the text and remembers
   * what the agent wrote.
   *
   * @param listener - Called with the completed write.
   * @returns A function that removes the listener.
   */
  onWrite(listener: (write: NoteWrite) => void): () => void {
    this.writeListeners.push(listener);
    return () => {
      const index = this.writeListeners.indexOf(listener);
      if (index !== -1) {
        this.writeListeners.splice(index, 1);
      }
    };
  }

  private notifyWrite(write: NoteWrite): void {
    for (const listener of [...this.writeListeners]) {
      try {
        listener(write);
      } catch (error) {
        console.error('[tephra] Write listener failed', error);
      }
    }
  }

  /**
   * Returns the note file at a path: a Markdown note, a canvas or a base.
   * Only looks the file up (to check that it exists or to open it); its
   * content is read through the gate.
   *
   * @param path - Vault path.
   * @returns The file, or `null` if it does not exist or is no note.
   */
  getFile(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile && noteKindOf(file.path) !== null ? file : null;
  }

  /**
   * Returns a tab that shows a note, in any of the views notes open in
   * (editor, canvas, base).
   *
   * @param path - Vault path.
   * @returns The first such tab, or `null` if the note is not open.
   */
  leafFor(path: string): WorkspaceLeaf | null {
    for (const type of NOTE_VIEW_TYPES) {
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        const file = (leaf.view as { file?: TFile | null }).file;
        if (file?.path === path) {
          return leaf;
        }
      }
    }
    return null;
  }

  /**
   * Lists the canvas and base views that show a file. They keep the file's
   * state in memory and save it a moment after each change.
   *
   * @param path - Vault path of a canvas or base.
   * @returns Matching views.
   */
  private fileViewsFor(path: string): TextFileView[] {
    const views: TextFileView[] = [];
    for (const type of NOTE_VIEW_TYPES) {
      if (type === 'markdown') {
        continue;
      }
      for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        if (leaf.view instanceof TextFileView && leaf.view.file?.path === path) {
          views.push(leaf.view);
        }
      }
    }
    return views;
  }

  /**
   * Lists all Markdown views that currently show a note.
   *
   * @param path - Vault path.
   * @returns Matching views (possibly several split panes).
   */
  viewsFor(path: string): MarkdownView[] {
    return this.app.workspace
      .getLeavesOfType('markdown')
      .map((leaf) => leaf.view)
      .filter((view): view is MarkdownView => view instanceof MarkdownView && view.file?.path === path);
  }

  /**
   * Returns the CodeMirror instance behind a Markdown view.
   *
   * @param view - A Markdown view.
   * @returns The editor view, or `null` (e.g. in reading mode).
   */
  codeMirrorOf(view: MarkdownView): EditorView | null {
    const cm = (view.editor as unknown as { cm?: EditorView }).cm;
    return cm ?? null;
  }

  /**
   * Returns the first editor that shows a note in editing mode.
   *
   * @param path - Vault path.
   * @returns The editor view, or `null` if the note is not open for editing.
   */
  editorFor(path: string): EditorView | null {
    for (const view of this.viewsFor(path)) {
      const cm = this.codeMirrorOf(view);
      if (cm) {
        return cm;
      }
    }
    return null;
  }

  /**
   * Reads the current text of a note, preferring what an open editor, canvas
   * or base shows (it may be ahead of the file on disk).
   *
   * @param path - Vault path.
   * @param requester - Who asks, for which chat.
   * @returns The text, or `null` if the note does not exist.
   * @throws {GuardError} If the note is not shared with the chat.
   */
  async readContent(path: string, requester: NoteRequester): Promise<string | null> {
    this.gate.check(path, requester);
    const cm = this.editorFor(path);
    if (cm) {
      return cm.state.doc.toString();
    }
    const view = this.fileViewsFor(path)[0];
    if (view && this.gate.file(path, requester)) {
      return view.getViewData();
    }
    return this.gate.read(path, requester);
  }

  /**
   * Applies planned hunks if, and only if, the note still equals `expected`.
   * In an open editor the edit becomes one undoable transaction.
   *
   * @param path - Vault path.
   * @param expected - The exact text the hunks were planned against.
   * @param hunks - Non-overlapping replacements with offsets into `expected`.
   * @param requester - Who asks, for which chat.
   * @param origin - Who causes the write.
   * @returns The new content or why nothing was written.
   * @throws {GuardError} If the note is not shared with the chat.
   */
  async applyPlanned(path: string, expected: string, hunks: PlannedHunk[], requester: NoteRequester, origin: WriteOrigin = 'agent'): Promise<GuardedWriteResult> {
    this.gate.check(path, requester);
    const result = await this.writePlanned(path, expected, hunks, requester);
    if (result.ok) {
      this.notifyWrite({ path, before: expected, after: result.content, hunks, origin });
    }
    return result;
  }

  private async writePlanned(path: string, expected: string, hunks: PlannedHunk[], requester: NoteRequester): Promise<GuardedWriteResult> {
    if (noteKindOf(path) !== 'markdown') {
      return this.writeFilePlanned(path, expected, hunks, requester);
    }
    const cm = this.editorFor(path);
    if (cm) {
      if (cm.state.doc.toString() !== expected) {
        return { ok: false, reason: 'changed' };
      }
      const changes = [...hunks].sort((a, b) => a.from - b.from).map((hunk) => ({ from: hunk.from, to: hunk.to, insert: hunk.newText }));
      cm.dispatch({ changes, annotations: [agentEditAnnotation.of(true), Transaction.userEvent.of('input.agent')] });
      return { ok: true, content: cm.state.doc.toString() };
    }
    let outcome: GuardedWriteResult = { ok: false, reason: 'failed' };
    try {
      const found = await this.gate.process(path, requester, (data) => {
        if (data !== expected) {
          outcome = { ok: false, reason: 'changed' };
          return data;
        }
        const next = applyHunks(data, hunks);
        outcome = { ok: true, content: next };
        return next;
      });
      if (!found) {
        return { ok: false, reason: 'missing' };
      }
    } catch (error) {
      console.error('[tephra] Write failed', error);
      return { ok: false, reason: 'failed' };
    }
    return outcome;
  }

  /**
   * Writes a canvas or base. The result must be a valid file of its kind.
   * An open view first saves what the user changed in it, so the check
   * against `expected` sees that change and the view loads the new text
   * afterwards instead of overwriting it.
   */
  private async writeFilePlanned(path: string, expected: string, hunks: PlannedHunk[], requester: NoteRequester): Promise<GuardedWriteResult> {
    const next = applyHunks(expected, hunks);
    const problems = noteProblems(path, next, parseYaml);
    if (problems.length > 0) {
      return { ok: false, reason: 'invalid', problems };
    }
    let outcome: GuardedWriteResult = { ok: false, reason: 'failed' };
    try {
      if (!this.gate.file(path, requester)) {
        return { ok: false, reason: 'missing' };
      }
      for (const view of this.fileViewsFor(path)) {
        // An open canvas may hold moves not saved yet; a bases view is left alone, as it might rewrite the YAML.
        if (view.getViewType() === 'canvas') {
          await view.save();
        }
      }
      const found = await this.gate.process(path, requester, (data) => {
        if (data !== expected) {
          outcome = { ok: false, reason: 'changed' };
          return data;
        }
        outcome = { ok: true, content: next };
        return next;
      });
      if (!found) {
        return { ok: false, reason: 'missing' };
      }
    } catch (error) {
      console.error('[tephra] Write failed', error);
      return { ok: false, reason: 'failed' };
    }
    return outcome;
  }

  /**
   * Replaces one range if it still contains `expectedText`. Used when the
   * user accepts a suggestion or reverts a change.
   *
   * @param path - Vault path.
   * @param from - Start offset in the current text.
   * @param to - End offset in the current text.
   * @param expectedText - Text that must currently be in `[from, to)`.
   * @param newText - Replacement.
   * @param requester - Who asks, for which chat.
   * @param origin - Who causes the write.
   * @returns The new content or why nothing was written.
   * @throws {GuardError} If the note is not shared with the chat.
   */
  async replaceRange(path: string, from: number, to: number, expectedText: string, newText: string, requester: NoteRequester, origin: WriteOrigin): Promise<GuardedWriteResult> {
    const current = await this.readContent(path, requester);
    if (current === null) {
      return { ok: false, reason: 'missing' };
    }
    if (current.slice(from, to) !== expectedText) {
      return { ok: false, reason: 'changed' };
    }
    return this.applyPlanned(path, current, [{ from, to, oldText: expectedText, newText }], requester, origin);
  }
}
