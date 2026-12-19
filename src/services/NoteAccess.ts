import { Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { MarkdownView, TFile, type App } from 'obsidian';
import { applyHunks, type PlannedHunk } from '../core/editValidator';
import { agentEditAnnotation } from '../editor/state';

/** Outcome of a write that is only performed if the note still has the expected content. */
export type GuardedWriteResult = { ok: true; content: string } | { ok: false; reason: 'missing' | 'changed' | 'failed' };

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
 * This class does not check permissions itself: callers that act on behalf of
 * the agent must go through the scope checks in the tool executor first.
 */
export class NoteAccess {
  private readonly writeListeners: Array<(write: NoteWrite) => void> = [];

  /**
   * @param app - The Obsidian app.
   */
  constructor(private readonly app: App) {}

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
        console.error('[scoped-agent] Write listener failed', error);
      }
    }
  }

  /**
   * Returns the Markdown file at a path.
   *
   * @param path - Vault path.
   * @returns The file, or `null` if it does not exist or is not Markdown.
   */
  getFile(path: string): TFile | null {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile && file.extension === 'md' ? file : null;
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
   * Reads the current text of a note, preferring an open editor's buffer.
   *
   * @param path - Vault path.
   * @returns The text, or `null` if the note does not exist.
   */
  async readContent(path: string): Promise<string | null> {
    const cm = this.editorFor(path);
    if (cm) {
      return cm.state.doc.toString();
    }
    const file = this.getFile(path);
    if (!file) {
      return null;
    }
    return this.app.vault.read(file);
  }

  /**
   * Applies planned hunks if, and only if, the note still equals `expected`.
   * In an open editor the edit becomes one undoable transaction.
   *
   * @param path - Vault path.
   * @param expected - The exact text the hunks were planned against.
   * @param hunks - Non-overlapping replacements with offsets into `expected`.
   * @param origin - Who causes the write.
   * @returns The new content or why nothing was written.
   */
  async applyPlanned(path: string, expected: string, hunks: PlannedHunk[], origin: WriteOrigin = 'agent'): Promise<GuardedWriteResult> {
    const result = await this.writePlanned(path, expected, hunks);
    if (result.ok) {
      this.notifyWrite({ path, before: expected, after: result.content, hunks, origin });
    }
    return result;
  }

  private async writePlanned(path: string, expected: string, hunks: PlannedHunk[]): Promise<GuardedWriteResult> {
    const cm = this.editorFor(path);
    if (cm) {
      if (cm.state.doc.toString() !== expected) {
        return { ok: false, reason: 'changed' };
      }
      const changes = [...hunks].sort((a, b) => a.from - b.from).map((hunk) => ({ from: hunk.from, to: hunk.to, insert: hunk.newText }));
      cm.dispatch({ changes, annotations: [agentEditAnnotation.of(true), Transaction.userEvent.of('input.agent')] });
      return { ok: true, content: cm.state.doc.toString() };
    }
    const file = this.getFile(path);
    if (!file) {
      return { ok: false, reason: 'missing' };
    }
    let outcome: GuardedWriteResult = { ok: false, reason: 'failed' };
    try {
      await this.app.vault.process(file, (data) => {
        if (data !== expected) {
          outcome = { ok: false, reason: 'changed' };
          return data;
        }
        const next = applyHunks(data, hunks);
        outcome = { ok: true, content: next };
        return next;
      });
    } catch (error) {
      console.error('[scoped-agent] Write failed', error);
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
   * @param origin - Who causes the write.
   * @returns The new content or why nothing was written.
   */
  async replaceRange(path: string, from: number, to: number, expectedText: string, newText: string, origin: WriteOrigin): Promise<GuardedWriteResult> {
    const current = await this.readContent(path);
    if (current === null) {
      return { ok: false, reason: 'missing' };
    }
    if (current.slice(from, to) !== expectedText) {
      return { ok: false, reason: 'changed' };
    }
    return this.applyPlanned(path, current, [{ from, to, oldText: expectedText, newText }], origin);
  }
}
