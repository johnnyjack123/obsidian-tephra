import { FuzzySuggestModal, Modal, type App, type TFile } from 'obsidian';
import { noteKindOf } from '../core/noteFiles';
import { t } from '../i18n';
import { button } from './dom';

/** Lets the user pick a note, canvas or base to share with the agent. */
export class NotePickerModal extends FuzzySuggestModal<TFile> {
  /**
   * @param app - The Obsidian app.
   * @param exclude - Paths that are already shared.
   * @param onChoose - Called with the chosen note.
   */
  constructor(app: App, private readonly exclude: Set<string>, private readonly onChoose: (file: TFile) => void) {
    super(app);
    this.setPlaceholder(t('picker.placeholder'));
  }

  /**
   * Lists all notes, canvases and bases that are not shared yet.
   *
   * @returns Candidate notes.
   */
  getItems(): TFile[] {
    return this.app.vault.getFiles().filter((file) => noteKindOf(file.path) !== null && !this.exclude.has(file.path));
  }

  /**
   * Text used for fuzzy matching and display.
   *
   * @param file - A note.
   * @returns Its vault path.
   */
  getItemText(file: TFile): string {
    return file.path;
  }

  /**
   * Hands the chosen note to the callback.
   *
   * @param file - The chosen note.
   */
  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}

/** Simple yes/no confirmation dialog. */
export class ConfirmModal extends Modal {
  /**
   * @param app - The Obsidian app.
   * @param heading - Dialog title.
   * @param message - Explanation.
   * @param confirmLabel - Label of the confirming button.
   * @param onConfirm - Called when the user confirms.
   */
  constructor(
    app: App,
    private readonly heading: string,
    private readonly message: string,
    private readonly confirmLabel: string,
    private readonly onConfirm: () => void,
  ) {
    super(app);
  }

  /** Builds the dialog content. */
  onOpen(): void {
    this.titleEl.setText(this.heading);
    this.contentEl.addClass('tephra-modal');
    this.contentEl.createEl('p', { text: this.message });
    const actions = this.contentEl.createDiv({ cls: 'tephra-modal__actions' });
    button(actions, { label: t('common.cancel'), variant: 'secondary' }, () => this.close());
    button(actions, { label: this.confirmLabel, variant: 'danger' }, () => {
      this.close();
      this.onConfirm();
    });
  }

  /** Clears the dialog content. */
  onClose(): void {
    this.contentEl.empty();
  }
}

/** Dialog with one text field, e.g. to rename something. */
export class TextInputModal extends Modal {
  /**
   * @param app - The Obsidian app.
   * @param heading - Dialog title.
   * @param value - Initial text.
   * @param confirmLabel - Label of the confirming button.
   * @param onConfirm - Receives the entered text (trimmed, not empty).
   */
  constructor(
    app: App,
    private readonly heading: string,
    private readonly value: string,
    private readonly confirmLabel: string,
    private readonly onConfirm: (value: string) => void,
  ) {
    super(app);
  }

  /** Builds the dialog content. */
  onOpen(): void {
    this.titleEl.setText(this.heading);
    this.contentEl.addClass('tephra-modal');
    const input = this.contentEl.createEl('input', { cls: 'tephra-modal__input', attr: { type: 'text', 'aria-label': this.heading } });
    input.value = this.value;
    const submit = (): void => {
      const value = input.value.trim();
      if (value) {
        this.close();
        this.onConfirm(value);
      }
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        submit();
      }
    });
    const actions = this.contentEl.createDiv({ cls: 'tephra-modal__actions' });
    button(actions, { label: t('common.cancel'), variant: 'secondary' }, () => this.close());
    button(actions, { label: this.confirmLabel, variant: 'primary' }, submit);
    window.setTimeout(() => input.select(), 0);
  }

  /** Clears the dialog content. */
  onClose(): void {
    this.contentEl.empty();
  }
}
