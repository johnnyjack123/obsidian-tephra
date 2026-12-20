import { WidgetType, type EditorView } from '@codemirror/view';
import { setIcon } from 'obsidian';
import { shorten } from '../core/text';
import { annotationLayerField, toggleExpandedEffect, type RenderItem } from './state';
import { t } from '../i18n';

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
  const button = parent.createEl('button', { cls: `tephra-btn tephra-btn--${variant}`, attr: { 'aria-label': label, type: 'button' } });
  const iconEl = button.createSpan({ cls: 'tephra-btn__icon' });
  setIcon(iconEl, icon);
  button.createSpan({ cls: 'tephra-btn__label', text: label });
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
  return parent.createSpan({ cls: `tephra-badge tephra-badge--${variant}`, text });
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
    const el = createSpan({ cls: `tephra-inline-marker tephra-inline-marker--comment${this.expanded ? ' is-expanded' : ''}`, attr: { role: 'button', tabindex: '0', 'aria-expanded': String(this.expanded), 'aria-label': t('widget.commentBy', { label: this.item.label, agent: this.agentName }) } });
    setIcon(el.createSpan({ cls: 'tephra-inline-marker__icon' }), 'message-square');
    el.createSpan({ cls: 'tephra-inline-marker__label', text: this.item.label });
    if (!this.expanded) {
      el.createSpan({ cls: 'tephra-inline-marker__preview', text: shorten(this.item.text, 56) });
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
    const card = createDiv({ cls: 'tephra-card tephra-card--comment', attr: { role: 'note', 'aria-label': t('widget.comment', { label: this.item.label }) } });
    const header = card.createDiv({ cls: 'tephra-card__header' });
    setIcon(header.createSpan({ cls: 'tephra-card__icon' }), 'message-square');
    header.createSpan({ cls: 'tephra-card__title', text: t('widget.cardComment', { agent: this.agentName }) });
    badge(header, this.item.label);
    const close = header.createEl('button', { cls: 'tephra-icon-btn', attr: { 'aria-label': t('widget.collapse'), type: 'button' } });
    setIcon(close, 'chevron-up');
    close.addEventListener('mousedown', (event) => event.preventDefault());
    close.addEventListener('click', () => view.dispatch({ effects: toggleExpandedEffect.of(this.item.id) }));
    card.createDiv({ cls: 'tephra-card__body', text: this.item.text });
    const actions = card.createDiv({ cls: 'tephra-card__actions' });
    iconButton(actions, 'check', t('widget.resolve'), 'primary', () => this.actions.resolveComment(this.item.id));
    iconButton(actions, 'reply', t('widget.reply'), 'ghost', () => this.actions.replyToComment(this.item.id));
    iconButton(actions, 'trash-2', t('widget.delete'), 'ghost', () => this.actions.deleteComment(this.item.id));
    return card;
  }
}

/** Pulsing marker with a label at the start of a pinged passage. */
export class PingWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions) {
    super(item, agentName);
  }

  toDOM(): HTMLElement {
    const el = createSpan({ cls: 'tephra-ping', attr: { role: 'status', 'aria-label': t('widget.ping', { label: this.item.label, text: this.item.text }) } });
    el.createSpan({ cls: 'tephra-ping__dot' });
    const bubble = el.createSpan({ cls: 'tephra-ping__bubble' });
    bubble.createSpan({ cls: 'tephra-ping__text', text: this.item.text });
    const close = bubble.createEl('button', { cls: 'tephra-icon-btn tephra-icon-btn--small', attr: { 'aria-label': t('widget.dismissPing'), type: 'button' } });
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
    badge(parent, t('widget.outdated'), 'warning');
  } else {
    iconButton(parent, 'check', t('widget.accept'), 'accept', () => actions.acceptSuggestion(item.id, currentRange(view, item.id)));
  }
  iconButton(parent, 'x', t('widget.reject'), 'reject', () => actions.rejectSuggestion(item.id));
}

/** Short suggestion shown inline: the proposed text followed by accept/reject. */
export class SuggestionInlineWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions) {
    super(item, agentName);
  }

  toDOM(view: EditorView): HTMLElement {
    const el = createSpan({ cls: `tephra-suggestion${this.item.outdated ? ' is-outdated' : ''}`, attr: { 'aria-label': t('widget.suggestion', { label: this.item.label }) } });
    if (this.item.text.length > 0) {
      el.createSpan({ cls: 'tephra-suggestion__new', text: this.item.text });
    } else {
      el.createSpan({ cls: 'tephra-suggestion__hint', text: t('widget.deleteHint') });
    }
    const controls = el.createSpan({ cls: 'tephra-suggestion__controls' });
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
    const card = createDiv({ cls: `tephra-card tephra-card--suggestion${this.item.outdated ? ' is-outdated' : ''}`, attr: { 'aria-label': t('widget.suggestion', { label: this.item.label }) } });
    const header = card.createDiv({ cls: 'tephra-card__header' });
    setIcon(header.createSpan({ cls: 'tephra-card__icon' }), 'git-pull-request-draft');
    header.createSpan({ cls: 'tephra-card__title', text: t('widget.cardSuggestion', { agent: this.agentName }) });
    badge(header, this.item.label);
    if (this.item.note) {
      card.createDiv({ cls: 'tephra-card__meta', text: this.item.note });
    }
    const body = card.createDiv({ cls: 'tephra-card__body tephra-card__body--insert' });
    body.setText(this.item.text.length > 0 ? this.item.text : t('widget.removesText'));
    const actions = card.createDiv({ cls: 'tephra-card__actions' });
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
    const el = createSpan({ cls: `tephra-inline-marker tephra-inline-marker--change${this.expanded ? ' is-expanded' : ''}`, attr: { role: 'button', tabindex: '0', 'aria-expanded': String(this.expanded), 'aria-label': t('widget.changeBy', { label: this.item.label, agent: this.agentName }) } });
    setIcon(el.createSpan({ cls: 'tephra-inline-marker__icon' }), deletion ? 'eraser' : 'sparkles');
    el.createSpan({ cls: 'tephra-inline-marker__label', text: this.item.label });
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
    const card = createDiv({ cls: 'tephra-card tephra-card--change', attr: { 'aria-label': t('widget.change', { label: this.item.label }) } });
    const header = card.createDiv({ cls: 'tephra-card__header' });
    setIcon(header.createSpan({ cls: 'tephra-card__icon' }), 'sparkles');
    header.createSpan({ cls: 'tephra-card__title', text: t('widget.changedBy', { agent: this.agentName }) });
    badge(header, this.item.label);
    const close = header.createEl('button', { cls: 'tephra-icon-btn', attr: { 'aria-label': t('widget.collapse'), type: 'button' } });
    setIcon(close, 'chevron-up');
    close.addEventListener('mousedown', (event) => event.preventDefault());
    close.addEventListener('click', () => view.dispatch({ effects: toggleExpandedEffect.of(this.item.id) }));
    if (this.item.note) {
      card.createDiv({ cls: 'tephra-card__meta', text: this.item.note });
    }
    card.createDiv({ cls: 'tephra-card__label', text: t('widget.before') });
    card.createDiv({ cls: 'tephra-card__body tephra-card__body--delete', text: this.item.text.length > 0 ? this.item.text : t('widget.wasEmpty') });
    const actions = card.createDiv({ cls: 'tephra-card__actions' });
    const revert = iconButton(actions, 'undo-2', t('widget.revert'), 'reject', () => this.actions.revertChange(this.item.id, currentRange(view, this.item.id)), !this.item.revertible);
    if (!this.item.revertible) {
      revert.setAttr('title', t('widget.notRevertible'));
    }
    iconButton(actions, 'check', t('widget.keep'), 'accept', () => this.actions.keepChange(this.item.id));
    return card;
  }
}
