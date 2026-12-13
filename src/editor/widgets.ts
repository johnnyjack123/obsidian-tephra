import { WidgetType, type EditorView } from '@codemirror/view';
import { setIcon } from 'obsidian';
import { shorten } from '../core/text';
import { annotationLayerField, toggleExpandedEffect, type RenderItem } from './state';

/** Callbacks the widgets use to act on annotations. */
export interface EditorActions {
  /** Applies a suggestion; `range` is where the editor currently shows it. */
  acceptSuggestion(id: string, range: { from: number; to: number } | null): void;
  /** Rejects a suggestion. */
  rejectSuggestion(id: string): void;
  /** Reverts an applied change. */
  revertChange(id: string, range: { from: number; to: number } | null): void;
  /** Acknowledges an applied change. */
  keepChange(id: string): void;
  /** Marks a comment as resolved. */
  resolveComment(id: string): void;
  /** Deletes a comment. */
  deleteComment(id: string): void;
  /** Opens the chat with a reply to a comment. */
  replyToComment(id: string): void;
  /** Hides a ping. */
  dismissPing(id: string): void;
}

function currentRange(view: EditorView, id: string): { from: number; to: number } | null {
  const item = view.state.field(annotationLayerField, false)?.items.find((i) => i.id === id);
  return item ? { from: item.from, to: item.to } : null;
}

function iconButton(parent: HTMLElement, icon: string, label: string, variant: string, onClick: () => void, disabled = false): HTMLButtonElement {
  const button = parent.createEl('button', { cls: `sa-btn sa-btn--${variant}`, attr: { 'aria-label': label, type: 'button' } });
  const iconEl = button.createSpan({ cls: 'sa-btn__icon' });
  setIcon(iconEl, icon);
  button.createSpan({ cls: 'sa-btn__label', text: label });
  button.disabled = disabled;
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!button.disabled) {
      onClick();
    }
  });
  return button;
}

function badge(parent: HTMLElement, text: string, variant = 'agent'): HTMLElement {
  return parent.createSpan({ cls: `sa-badge sa-badge--${variant}`, text });
}

abstract class ItemWidget extends WidgetType {
  constructor(protected readonly item: RenderItem, protected readonly agentName: string) {
    super();
  }

  eq(other: WidgetType): boolean {
    return (
      other instanceof ItemWidget &&
      other.constructor === this.constructor &&
      other.item.id === this.item.id &&
      other.item.revision === this.item.revision &&
      other.item.outdated === this.item.outdated &&
      other.item.revertible === this.item.revertible &&
      other.item.text === this.item.text &&
      other.item.note === this.item.note &&
      other.agentName === this.agentName &&
      this.extraEq(other)
    );
  }

  protected extraEq(_other: ItemWidget): boolean {
    return true;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

/** Compact inline marker at the end of a commented passage; click to expand. */
export class CommentMarkerWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly expanded: boolean) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof CommentMarkerWidget && other.expanded === this.expanded;
  }

  toDOM(view: EditorView): HTMLElement {
    const el = createSpan({ cls: `sa-inline-marker sa-inline-marker--comment${this.expanded ? ' is-expanded' : ''}`, attr: { role: 'button', tabindex: '0', 'aria-expanded': String(this.expanded), 'aria-label': `Kommentar ${this.item.label} von ${this.agentName}` } });
    setIcon(el.createSpan({ cls: 'sa-inline-marker__icon' }), 'message-square');
    el.createSpan({ cls: 'sa-inline-marker__label', text: this.item.label });
    if (!this.expanded) {
      el.createSpan({ cls: 'sa-inline-marker__preview', text: shorten(this.item.text, 56) });
    }
    const toggle = (): void => view.dispatch({ effects: toggleExpandedEffect.of(this.item.id) });
    el.addEventListener('mousedown', (event) => event.preventDefault());
    el.addEventListener('click', toggle);
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    return el;
  }
}

/** Expanded comment card shown below the line of the commented passage. */
export class CommentCardWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions) {
    super(item, agentName);
  }

  toDOM(view: EditorView): HTMLElement {
    const card = createDiv({ cls: 'sa-card sa-card--comment', attr: { role: 'note', 'aria-label': `Kommentar ${this.item.label}` } });
    const header = card.createDiv({ cls: 'sa-card__header' });
    setIcon(header.createSpan({ cls: 'sa-card__icon' }), 'message-square');
    header.createSpan({ cls: 'sa-card__title', text: `${this.agentName} · Kommentar` });
    badge(header, this.item.label);
    const close = header.createEl('button', { cls: 'sa-icon-btn', attr: { 'aria-label': 'Einklappen', type: 'button' } });
    setIcon(close, 'chevron-up');
    close.addEventListener('mousedown', (event) => event.preventDefault());
    close.addEventListener('click', () => view.dispatch({ effects: toggleExpandedEffect.of(this.item.id) }));
    card.createDiv({ cls: 'sa-card__body', text: this.item.text });
    const actions = card.createDiv({ cls: 'sa-card__actions' });
    iconButton(actions, 'check', 'Erledigt', 'primary', () => this.actions.resolveComment(this.item.id));
    iconButton(actions, 'reply', 'Antworten', 'ghost', () => this.actions.replyToComment(this.item.id));
    iconButton(actions, 'trash-2', 'Löschen', 'ghost', () => this.actions.deleteComment(this.item.id));
    return card;
  }
}

/** Pulsing marker with a label at the start of a pinged passage. */
export class PingWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions) {
    super(item, agentName);
  }

  toDOM(): HTMLElement {
    const el = createSpan({ cls: 'sa-ping', attr: { role: 'status', 'aria-label': `Ping ${this.item.label}: ${this.item.text}` } });
    el.createSpan({ cls: 'sa-ping__dot' });
    const bubble = el.createSpan({ cls: 'sa-ping__bubble' });
    bubble.createSpan({ cls: 'sa-ping__text', text: this.item.text });
    const close = bubble.createEl('button', { cls: 'sa-icon-btn sa-icon-btn--small', attr: { 'aria-label': 'Ping ausblenden', type: 'button' } });
    setIcon(close, 'x');
    close.addEventListener('mousedown', (event) => event.preventDefault());
    close.addEventListener('click', (event) => {
      event.stopPropagation();
      this.actions.dismissPing(this.item.id);
    });
    return el;
  }
}

function suggestionActions(parent: HTMLElement, view: EditorView, item: RenderItem, actions: EditorActions): void {
  if (item.outdated) {
    badge(parent, 'veraltet', 'warning');
  } else {
    iconButton(parent, 'check', 'Annehmen', 'accept', () => actions.acceptSuggestion(item.id, currentRange(view, item.id)));
  }
  iconButton(parent, 'x', 'Ablehnen', 'reject', () => actions.rejectSuggestion(item.id));
}

/** Short suggestion shown inline: the proposed text followed by accept/reject. */
export class SuggestionInlineWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions) {
    super(item, agentName);
  }

  toDOM(view: EditorView): HTMLElement {
    const el = createSpan({ cls: `sa-suggestion${this.item.outdated ? ' is-outdated' : ''}`, attr: { 'aria-label': `Vorschlag ${this.item.label}` } });
    if (this.item.text.length > 0) {
      el.createSpan({ cls: 'sa-suggestion__new', text: this.item.text });
    } else {
      el.createSpan({ cls: 'sa-suggestion__hint', text: 'löschen' });
    }
    const controls = el.createSpan({ cls: 'sa-suggestion__controls' });
    badge(controls, this.item.label);
    suggestionActions(controls, view, this.item, this.actions);
    return el;
  }
}

/** Multi-line suggestion shown as a card below the replaced passage. */
export class SuggestionCardWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions) {
    super(item, agentName);
  }

  toDOM(view: EditorView): HTMLElement {
    const card = createDiv({ cls: `sa-card sa-card--suggestion${this.item.outdated ? ' is-outdated' : ''}`, attr: { 'aria-label': `Vorschlag ${this.item.label}` } });
    const header = card.createDiv({ cls: 'sa-card__header' });
    setIcon(header.createSpan({ cls: 'sa-card__icon' }), 'git-pull-request-draft');
    header.createSpan({ cls: 'sa-card__title', text: `${this.agentName} · Vorschlag` });
    badge(header, this.item.label);
    if (this.item.note) {
      card.createDiv({ cls: 'sa-card__meta', text: this.item.note });
    }
    const body = card.createDiv({ cls: 'sa-card__body sa-card__body--insert' });
    body.setText(this.item.text.length > 0 ? this.item.text : '(Text wird entfernt)');
    const actions = card.createDiv({ cls: 'sa-card__actions' });
    suggestionActions(actions, view, this.item, this.actions);
    return card;
  }
}

/** Small badge after a changed passage; click to see the previous text. */
export class ChangeBadgeWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly expanded: boolean) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof ChangeBadgeWidget && other.expanded === this.expanded;
  }

  toDOM(view: EditorView): HTMLElement {
    const deletion = this.item.secondary.length === 0;
    const el = createSpan({ cls: `sa-inline-marker sa-inline-marker--change${this.expanded ? ' is-expanded' : ''}`, attr: { role: 'button', tabindex: '0', 'aria-expanded': String(this.expanded), 'aria-label': `Änderung ${this.item.label} von ${this.agentName}` } });
    setIcon(el.createSpan({ cls: 'sa-inline-marker__icon' }), deletion ? 'eraser' : 'sparkles');
    el.createSpan({ cls: 'sa-inline-marker__label', text: this.item.label });
    const toggle = (): void => view.dispatch({ effects: toggleExpandedEffect.of(this.item.id) });
    el.addEventListener('mousedown', (event) => event.preventDefault());
    el.addEventListener('click', toggle);
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        toggle();
      }
    });
    return el;
  }
}

/** Card with the text before an agent change and revert/keep actions. */
export class ChangeCardWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions) {
    super(item, agentName);
  }

  toDOM(view: EditorView): HTMLElement {
    const card = createDiv({ cls: 'sa-card sa-card--change', attr: { 'aria-label': `Änderung ${this.item.label}` } });
    const header = card.createDiv({ cls: 'sa-card__header' });
    setIcon(header.createSpan({ cls: 'sa-card__icon' }), 'sparkles');
    header.createSpan({ cls: 'sa-card__title', text: `Geändert von ${this.agentName}` });
    badge(header, this.item.label);
    const close = header.createEl('button', { cls: 'sa-icon-btn', attr: { 'aria-label': 'Einklappen', type: 'button' } });
    setIcon(close, 'chevron-up');
    close.addEventListener('mousedown', (event) => event.preventDefault());
    close.addEventListener('click', () => view.dispatch({ effects: toggleExpandedEffect.of(this.item.id) }));
    if (this.item.note) {
      card.createDiv({ cls: 'sa-card__meta', text: this.item.note });
    }
    card.createDiv({ cls: 'sa-card__label', text: 'Vorher:' });
    card.createDiv({ cls: 'sa-card__body sa-card__body--delete', text: this.item.text.length > 0 ? this.item.text : '(leer – Text wurde eingefügt)' });
    const actions = card.createDiv({ cls: 'sa-card__actions' });
    const revert = iconButton(actions, 'undo-2', 'Rückgängig', 'reject', () => this.actions.revertChange(this.item.id, currentRange(view, this.item.id)), !this.item.revertible);
    if (!this.item.revertible) {
      revert.setAttr('title', 'Der Text wurde seit der Änderung bearbeitet und kann nicht automatisch zurückgesetzt werden.');
    }
    iconButton(actions, 'check', 'Behalten', 'accept', () => this.actions.keepChange(this.item.id));
    return card;
  }
}
