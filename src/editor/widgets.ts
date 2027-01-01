import { WidgetType, type EditorView } from '@codemirror/view';
import { editorLivePreviewField, loadMathJax, Menu, Platform, setIcon, type Component } from 'obsidian';
import { activeContentRisks } from '../core/editValidator';
import { splitMath } from '../core/markdownSafety';
import { shorten } from '../core/text';
import { NoteBlocks } from './previewRegion';
import { annotationLayerField, isPreviewing, toggleExpandedEffect, togglePreviewEffect, type CardLayout, type RenderItem } from './state';
import { t } from '../i18n';
import { windowOf } from '../ui/dom';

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
  /** Opens the chat with a reply to a comment, suggestion or change. */
  replyTo(id: string): void;
  /** Hides a ping. */
  dismissPing(id: string): void;
  /**
   * Renders the Markdown of a suggestion for its preview, without anything
   * that could load remote content.
   *
   * @param markdown - Proposed text.
   * @param el - Target element.
   * @param sourcePath - Note that links resolve against.
   * @param onRendered - Called once the text is shown, rendered or as plain text.
   * @returns Owner of the rendered children; unloaded when the preview goes away.
   */
  renderMarkdown(markdown: string, el: HTMLElement, sourcePath: string, onRendered?: () => void): Component;
  /**
   * Renders one formula for display, without anything that could load
   * remote content or be clicked.
   *
   * @param tex - Formula source without its delimiters.
   * @param display - Whether it is display math.
   * @returns The rendered formula, or `null` to show the source instead.
   */
  renderMath(tex: string, display: boolean): HTMLElement | null;
}

function currentRange(view: EditorView, id: string): { from: number; to: number } | null {
  const item = view.state.field(annotationLayerField, false)?.items.find((i) => i.id === id);
  return item ? { from: item.from, to: item.to } : null;
}

function iconButton(parent: HTMLElement, icon: string, label: string, variant: string, onClick: () => void, disabled = false, iconOnly = false): HTMLButtonElement {
  const button = parent.createEl('button', { cls: `tephra-btn tephra-btn--${variant}${iconOnly ? ' tephra-btn--icon-only' : ''}`, attr: { 'aria-label': label, type: 'button' } });
  const iconEl = button.createSpan({ cls: 'tephra-btn__icon' });
  setIcon(iconEl, icon);
  if (!iconOnly) {
    button.createSpan({ cls: 'tephra-btn__label', text: label });
  }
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

function headerButton(parent: HTMLElement, icon: string, label: string, onClick: () => void, expanded?: boolean): HTMLButtonElement {
  const button = parent.createEl('button', { cls: 'tephra-icon-btn', attr: { 'aria-label': label, type: 'button' } });
  if (expanded !== undefined) {
    button.setAttr('aria-expanded', String(expanded));
  }
  setIcon(button, icon);
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onClick();
  });
  return button;
}

function badge(parent: HTMLElement, text: string, variant = 'agent'): HTMLElement {
  return parent.createSpan({ cls: `tephra-badge tephra-badge--${variant}`, text });
}

/** How a card is drawn. */
export interface CardOptions {
  /** `margin`: in the column beside the text; `inline`: below the line of its passage. */
  placement: CardLayout;
  /** Comments: full text instead of the first lines. Changes: the previous text is shown. Suggestions: the new text is switched from its default (folded, or open when it adds active content). */
  expanded: boolean;
  /** Suggestions: shown in the note as if applied. */
  previewing: boolean;
  /** Called when the agent's text on the card finished rendering, which can change the card's height. */
  onRendered?: () => void;
}

/** Owners of the Markdown rendered on each card; unloaded when the card goes away. */
const renderedText = new WeakMap<HTMLElement, Component[]>();

/**
 * Releases what a card rendered; call it when a card from {@link buildCard}
 * is removed.
 *
 * @param card - The card (any other element is left alone).
 */
export function releaseCard(card: HTMLElement): void {
  renderedText.get(card)?.forEach((component) => component.unload());
  renderedText.delete(card);
}

/** Links in rendered text are not followed, also not with the middle button: cards and previews only show text. */
function stopLinks(el: HTMLElement): void {
  const stop = (event: MouseEvent): void => {
    const target = event.target;
    if (target instanceof windowOf(el).Element && target.closest('a')) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  el.addEventListener('click', stop);
  el.addEventListener('auxclick', stop);
}

/**
 * Adds the agent's own words to a card (a comment, the reason of a
 * suggestion or change), rendered as Markdown with formulas, like in the
 * chat and with the same cleaning. The copy menu gives the source.
 */
function agentText(view: EditorView, card: HTMLElement, markdown: string, actions: EditorActions, options: CardOptions, clamped = false): HTMLElement {
  const el = card.createDiv({ cls: `tephra-card__text markdown-rendered${clamped ? ' is-clamped' : ''}` });
  const sourcePath = view.state.field(annotationLayerField, false)?.path ?? '';
  const component = actions.renderMarkdown(markdown, el, sourcePath, options.onRendered);
  renderedText.set(card, [...(renderedText.get(card) ?? []), component]);
  stopLinks(el);
  return el;
}

/**
 * Builds the card of a comment, suggestion or change with its buttons.
 *
 * @param view - The editor.
 * @param item - The item.
 * @param agentName - Name of the agent shown in the title.
 * @param actions - Callbacks for the buttons.
 * @param options - How the card is drawn.
 * @returns The card element.
 */
export function buildCard(view: EditorView, item: RenderItem, agentName: string, actions: EditorActions, options: CardOptions): HTMLElement {
  let card: HTMLElement;
  switch (item.kind) {
    case 'suggestion':
      card = buildSuggestionCard(view, item, agentName, actions, options);
      break;
    case 'change':
      card = buildChangeCard(view, item, agentName, actions, options);
      break;
    default:
      card = buildCommentCard(view, item, agentName, actions, options);
  }
  addCopyMenu(card, item);
  if (options.placement === 'inline') {
    // Inside the editor a click would leave the focus with the editor, which resets a text selection in the card.
    card.tabIndex = -1;
  }
  return card;
}

/**
 * Tells what "copy the whole text" copies from a card: the comment, the new
 * text of a suggestion or the text before a change, as written.
 *
 * @param item - The item of the card.
 * @returns The menu label and the text, or `null` when there is no text.
 */
export function cardCopyText(item: RenderItem): { label: string; text: string } | null {
  if (item.text.length === 0) {
    return null;
  }
  switch (item.kind) {
    case 'suggestion':
      return { label: t('widget.copyNewText'), text: item.text };
    case 'change':
      return { label: t('widget.copyBefore'), text: item.text };
    case 'comment':
      return { label: t('widget.copyComment'), text: item.text };
    default:
      return null;
  }
}

function copyToClipboard(text: string): void {
  navigator.clipboard.writeText(text).catch((error: unknown) => console.error('[tephra] Could not copy to the clipboard', error));
}

/**
 * Right-clicking a card offers to copy the selected text or the card's whole
 * text, instead of the note's own menu. Phones keep their long-press
 * selection, which copies by itself.
 */
function addCopyMenu(card: HTMLElement, item: RenderItem): void {
  card.addEventListener('contextmenu', (event) => {
    if (Platform.isMobile) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const selection = windowOf(card).getSelection();
    const selected = selection && !selection.isCollapsed && selection.anchorNode && card.contains(selection.anchorNode) ? selection.toString() : '';
    const whole = cardCopyText(item);
    if (!selected && !whole) {
      return;
    }
    const menu = new Menu();
    if (selected) {
      menu.addItem((entry) => entry.setTitle(t('widget.copy')).setIcon('copy').onClick(() => copyToClipboard(selected)));
    }
    if (whole) {
      menu.addItem((entry) => entry.setTitle(whole.label).setIcon('clipboard-copy').onClick(() => copyToClipboard(whole.text)));
    }
    menu.showAtMouseEvent(event);
  });
}

function cardHeader(card: HTMLElement, icon: string, title: string, label: string): HTMLElement {
  const header = card.createDiv({ cls: 'tephra-card__header' });
  setIcon(header.createSpan({ cls: 'tephra-card__icon' }), icon);
  header.createSpan({ cls: 'tephra-card__title', text: title });
  badge(header, label);
  return header;
}

function toggle(view: EditorView, id: string): void {
  view.dispatch({ effects: toggleExpandedEffect.of(id) });
}

/** Comment card: in the margin with its first lines until opened, below the line with its full text. */
function buildCommentCard(view: EditorView, item: RenderItem, agentName: string, actions: EditorActions, options: CardOptions): HTMLElement {
  const card = createDiv({ cls: 'tephra-card tephra-card--comment', attr: { role: 'note', 'aria-label': t('widget.comment', { label: item.label }) } });
  const header = cardHeader(card, 'message-square', t(item.edited ? 'widget.cardCommentEdited' : 'widget.cardComment', { agent: agentName }), item.label);
  const clamped = options.placement === 'margin' && !options.expanded;
  if (options.placement === 'inline') {
    headerButton(header, 'chevron-up', t('widget.collapse'), () => toggle(view, item.id), true);
  } else {
    headerButton(header, clamped ? 'chevron-down' : 'chevron-up', clamped ? t('widget.expand') : t('widget.collapse'), () => toggle(view, item.id), !clamped);
  }
  agentText(view, card, item.text, actions, options, clamped);
  const buttons = card.createDiv({ cls: 'tephra-card__actions' });
  iconButton(buttons, 'check', t('widget.resolve'), 'primary', () => actions.resolveComment(item.id));
  iconButton(buttons, 'reply', t('widget.reply'), 'ghost', () => actions.replyTo(item.id));
  iconButton(buttons, 'trash-2', t('widget.delete'), 'ghost', () => actions.deleteComment(item.id), false, true);
  return card;
}

/**
 * Describes a suggestion in one short line, so its card can be matched to
 * the passage it changes.
 *
 * @param item - A suggestion.
 * @returns The description.
 */
export function suggestionSummary(item: RenderItem): string {
  if (item.secondary.length === 0) {
    return t('widget.summary.insert', { text: shorten(item.text, 80) });
  }
  if (item.text.length === 0) {
    return t('widget.summary.delete', { text: shorten(item.secondary, 80) });
  }
  return t('widget.summary.replace', { old: shorten(item.secondary, 40), new: shorten(item.text, 40) });
}

function suggestionActions(parent: HTMLElement, view: EditorView, item: RenderItem, actions: EditorActions): void {
  replyButton(parent, item, actions);
  if (item.outdated) {
    badge(parent, t('widget.outdated'), 'warning');
  } else {
    iconButton(parent, 'check', t('widget.accept'), 'accept', () => actions.acceptSuggestion(item.id, currentRange(view, item.id)));
  }
  iconButton(parent, 'x', t('widget.reject'), 'reject', () => actions.rejectSuggestion(item.id));
}

/** Answers the agent about a suggestion or change, as on a comment; an icon only, beside the two decisions. */
function replyButton(parent: HTMLElement, item: RenderItem, actions: EditorActions): void {
  const button = iconButton(parent, 'reply', t('widget.reply'), 'ghost', () => actions.replyTo(item.id), false, true);
  button.addClass('tephra-card__reply');
}

const PREVIEW_BUTTON = 'tephra-card__preview';

/**
 * Updates the preview button of a suggestion card in place, so the card
 * keeps its place in the margin column while the preview is switched.
 *
 * @param card - A suggestion card.
 * @param previewing - Whether the suggestion is shown as if applied.
 */
export function syncPreviewButton(card: HTMLElement, previewing: boolean): void {
  const button = card.querySelector<HTMLElement>(`.${PREVIEW_BUTTON}`);
  if (!button || button.getAttribute('aria-pressed') === String(previewing)) {
    return;
  }
  setIcon(button, previewing ? 'eye-off' : 'eye');
  button.setAttr('aria-label', previewing ? t('widget.previewEnd') : t('widget.preview'));
  button.setAttr('aria-pressed', String(previewing));
  button.toggleClass('is-active', previewing);
}

/**
 * Switches the preview of a suggestion. A cursor inside the text the preview
 * hides moves behind it first, so typing never lands in hidden text. Out of
 * hidden lines it moves to the next line (or the one before), so it is not
 * left on the last line of a table, which Obsidian would reformat.
 */
function togglePreview(view: EditorView, id: string): void {
  const layer = view.state.field(annotationLayerField);
  const item = layer.items.find((candidate) => candidate.id === id);
  if (!item) {
    return;
  }
  const head = view.state.selection.main.head;
  let selection: { anchor: number } | undefined;
  if (!isPreviewing(layer, item)) {
    const docLength = view.state.doc.length;
    const from = Math.min(item.from, docLength);
    const to = Math.min(Math.max(item.to, from), docLength);
    let anchor = head;
    for (const region of NoteBlocks.of(view.state.doc).previewRegions(from, to, item.text, view.state.field(editorLivePreviewField, false) === true)) {
      if (region.kind === 'inline') {
        if (anchor > from && anchor < to) {
          anchor = to;
        }
      } else if (region.to > region.from && anchor >= region.from && anchor <= region.to) {
        // Whole lines are hidden, so both of their ends count as inside.
        anchor = region.to < docLength ? region.to + 1 : region.from > 0 ? region.from - 1 : region.to;
      }
    }
    if (anchor !== head) {
      selection = { anchor };
    }
  }
  view.dispatch({ effects: togglePreviewEffect.of(id), selection });
}

/**
 * Tells whether a suggestion's new text adds content that acts on its own
 * once accepted (web addresses, images, HTML, plugin code). Its card then
 * shows the raw text right away: the rendered preview hides link targets.
 *
 * @param item - A suggestion.
 * @returns `true` if the new text adds such content.
 */
export function addsActiveContent(item: RenderItem): boolean {
  return item.kind === 'suggestion' && activeContentRisks(item.secondary, item.text).length > 0;
}

/**
 * Suggestion card with the agent's reason (or a short description without
 * one), the new text as written (folded in the margin column unless it adds
 * active content), the preview toggle and accept and reject buttons.
 */
function buildSuggestionCard(view: EditorView, item: RenderItem, agentName: string, actions: EditorActions, options: CardOptions): HTMLElement {
  const card = createDiv({ cls: `tephra-card tephra-card--suggestion${item.outdated ? ' is-outdated' : ''}`, attr: { role: 'group', 'aria-label': t('widget.suggestion', { label: item.label }) } });
  const header = cardHeader(card, 'git-pull-request-draft', t('widget.cardSuggestion', { agent: agentName }), item.label);
  if (!item.outdated) {
    const preview = headerButton(header, 'eye', t('widget.preview'), () => togglePreview(view, item.id));
    preview.addClass(PREVIEW_BUTTON);
    syncPreviewButton(card, options.previewing);
  }
  const active = addsActiveContent(item);
  // Toggling folds a text that starts open and opens one that starts folded.
  const showText = options.placement === 'inline' || options.expanded !== active;
  if (options.placement === 'inline') {
    headerButton(header, 'chevron-up', t('widget.collapse'), () => toggle(view, item.id), true);
  } else {
    headerButton(header, showText ? 'chevron-up' : 'chevron-down', showText ? t('widget.hideNewText') : t('widget.showNewText'), () => toggle(view, item.id), showText);
  }
  // The text itself shows what changes; the description helps only when the agent gave no reason.
  if (item.note) {
    agentText(view, card, item.note, actions, options);
  } else {
    card.createDiv({ cls: 'tephra-card__summary', text: suggestionSummary(item) });
  }
  if (active && !item.outdated) {
    card.createDiv({ cls: 'tephra-card__warning', text: t('widget.activeContent') });
  }
  if (showText) {
    // The raw text, link targets and hidden comments included, which the rendered preview does not show.
    card.createDiv({ cls: 'tephra-card__label', text: t('widget.newText') });
    card.createDiv({ cls: 'tephra-card__body tephra-card__body--insert', text: item.text.length > 0 ? item.text : t('widget.newTextEmpty') });
  }
  const buttons = card.createDiv({ cls: 'tephra-card__actions' });
  suggestionActions(buttons, view, item, actions);
  return card;
}

/** Card with the text before an agent change and keep/revert actions. */
function buildChangeCard(view: EditorView, item: RenderItem, agentName: string, actions: EditorActions, options: CardOptions): HTMLElement {
  const card = createDiv({ cls: 'tephra-card tephra-card--change', attr: { role: 'group', 'aria-label': t('widget.change', { label: item.label }) } });
  const header = cardHeader(card, 'sparkles', t('widget.changedBy', { agent: agentName }), item.label);
  const showBefore = options.placement === 'inline' || options.expanded;
  if (options.placement === 'inline') {
    headerButton(header, 'chevron-up', t('widget.collapse'), () => toggle(view, item.id), true);
  } else {
    headerButton(header, showBefore ? 'chevron-up' : 'chevron-down', showBefore ? t('widget.hideBefore') : t('widget.showBefore'), () => toggle(view, item.id), showBefore);
  }
  if (item.note) {
    agentText(view, card, item.note, actions, options);
  }
  if (showBefore) {
    card.createDiv({ cls: 'tephra-card__label', text: t('widget.before') });
    card.createDiv({ cls: 'tephra-card__body tephra-card__body--delete', text: item.text.length > 0 ? item.text : t('widget.wasEmpty') });
  }
  const buttons = card.createDiv({ cls: 'tephra-card__actions' });
  replyButton(buttons, item, actions);
  // Same order as on a suggestion card: keeping sits where accepting does, reverting where rejecting does.
  iconButton(buttons, 'check', t('widget.keep'), 'accept', () => actions.keepChange(item.id));
  const revert = iconButton(buttons, 'undo-2', t('widget.revert'), 'reject', () => actions.revertChange(item.id, currentRange(view, item.id)), !item.revertible);
  if (!item.revertible) {
    revert.setAttr('title', t('widget.notRevertible'));
  }
  return card;
}

/**
 * Builds the small marker in the margin beside a passage that opens its
 * card below the line, used when there is no room for a margin column.
 *
 * @param view - The editor.
 * @param item - The item.
 * @param agentName - Name of the agent for the label.
 * @param expanded - Whether the card is open.
 * @returns The marker button.
 */
export function buildMarker(view: EditorView, item: RenderItem, agentName: string, expanded: boolean): HTMLElement {
  const icon = item.kind === 'comment' ? 'message-square' : item.kind === 'suggestion' ? 'git-pull-request-draft' : item.secondary.length === 0 ? 'eraser' : 'sparkles';
  const label =
    item.kind === 'comment'
      ? t('widget.commentBy', { label: item.label, agent: agentName })
      : item.kind === 'suggestion'
        ? t('widget.suggestion', { label: item.label })
        : t('widget.changeBy', { label: item.label, agent: agentName });
  const marker = createEl('button', {
    cls: `tephra-margin-marker tephra-margin-marker--${item.kind}${expanded ? ' is-expanded' : ''}${item.outdated ? ' is-outdated' : ''}`,
    attr: { type: 'button', 'aria-label': label, 'aria-expanded': String(expanded) },
  });
  setIcon(marker, icon);
  marker.addEventListener('mousedown', (event) => event.preventDefault());
  marker.addEventListener('click', (event) => {
    event.preventDefault();
    toggle(view, item.id);
  });
  return marker;
}

/**
 * Appends text with its formulas rendered; a formula MathJax cannot render
 * keeps its source. Right after Obsidian starts, MathJax may not be loaded
 * yet: such a formula is rendered once it is.
 */
function appendWithMath(parent: HTMLElement, text: string, actions: EditorActions): void {
  for (const segment of splitMath(text)) {
    const tex = segment.tex;
    const display = segment.display ?? false;
    const rendered = tex === undefined ? null : actions.renderMath(tex, display);
    if (rendered) {
      parent.appendChild(rendered);
    } else if (tex === undefined) {
      parent.appendText(segment.raw);
    } else {
      const source = parent.createSpan({ text: segment.raw });
      void loadMathJax().then(
        () => {
          const later = actions.renderMath(tex, display);
          if (later) {
            source.replaceWith(later);
          }
        },
        () => undefined,
      );
    }
  }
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
      other.item.secondary === this.item.secondary &&
      other.item.note === this.item.note &&
      other.agentName === this.agentName &&
      this.extraEq(other)
    );
  }

  protected extraEq(_other: ItemWidget): boolean {
    return true;
  }

  ignoreEvent(_event: Event): boolean {
    return true;
  }
}

/** An open card below the line of its passage, used when there is no room for a margin column. */
export class CardWidget extends ItemWidget {
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions, private readonly previewing: boolean) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof CardWidget && other.previewing === this.previewing;
  }

  toDOM(view: EditorView): HTMLElement {
    return buildCard(view, this.item, this.agentName, this.actions, { placement: 'inline', expanded: true, previewing: this.previewing, onRendered: () => view.requestMeasure() });
  }

  destroy(dom: HTMLElement): void {
    releaseCard(dom);
  }
}

/** Pulsing marker with a label at the start of a pinged passage. */
export class PingWidget extends ItemWidget {
  /**
   * @param item - The ping.
   * @param agentName - Name of the agent.
   * @param actions - Dismisses the ping.
   * @param block - Whether it stands on a line of its own, before a block drawn over its passage.
   */
  constructor(item: RenderItem, agentName: string, private readonly actions: EditorActions, private readonly block = false) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof PingWidget && other.block === this.block;
  }

  toDOM(): HTMLElement {
    const ping = createSpan({ cls: 'tephra-ping', attr: { role: 'status', 'aria-label': t('widget.ping', { label: this.item.label, text: this.item.text }) } });
    const el = this.block ? createDiv({ cls: 'tephra-ping-line' }) : ping;
    if (this.block) {
      el.appendChild(ping);
    }
    ping.createSpan({ cls: 'tephra-ping__dot' });
    const bubble = ping.createSpan({ cls: 'tephra-ping__bubble' });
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

/** The proposed text of a suggestion, shown right after the text it would replace; the buttons are on its card. */
export class SuggestionTextWidget extends ItemWidget {
  /**
   * @param item - The suggestion.
   * @param agentName - Name of the agent.
   * @param active - Whether its card is pointed at or holds the cursor.
   * @param actions - Provides the formula renderer.
   * @param text - The part of the proposed text shown here; a suggestion that keeps some words is shown in several parts.
   */
  constructor(
    item: RenderItem,
    agentName: string,
    private readonly active: boolean,
    private readonly actions: EditorActions,
    private readonly text: string = item.text,
  ) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof SuggestionTextWidget && other.active === this.active && other.text === this.text;
  }

  ignoreEvent(event: Event): boolean {
    // Pointing at the text highlights its card.
    return event.type !== 'mouseover';
  }

  toDOM(): HTMLElement {
    const cls = `tephra-suggestion-text${this.item.outdated ? ' is-outdated' : ''}${this.active ? ' is-active' : ''}`;
    const el = createSpan({ cls, attr: { 'data-tephra-id': this.item.id } });
    if (addsActiveContent(this.item)) {
      // As on its card: text that acts on its own once accepted is shown exactly as written.
      el.setText(this.text);
      return el;
    }
    appendWithMath(el, this.text, this.actions);
    return el;
  }
}

/** Where a change removed text: a thin marker, since there is no new text to mark. */
export class ChangeRemovalWidget extends ItemWidget {
  /**
   * @param item - The change.
   * @param agentName - Name of the agent.
   * @param block - Whether the marker is a line of its own, beside a block Obsidian draws that would cover it in a line.
   */
  constructor(item: RenderItem, agentName: string, private readonly block = false) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof ChangeRemovalWidget && other.block === this.block;
  }

  ignoreEvent(event: Event): boolean {
    return event.type !== 'mouseover';
  }

  toDOM(): HTMLElement {
    const attr = { 'data-tephra-id': this.item.id, 'aria-label': t('widget.changeRemoved') };
    return this.block ? createDiv({ cls: 'tephra-mark tephra-mark--removal is-block', attr }) : createSpan({ cls: 'tephra-mark tephra-mark--removal', attr });
  }
}

/** A suggestion inside a line, shown as if it were applied. A removal leaves a thin marker. */
export class PreviewTextWidget extends ItemWidget {
  ignoreEvent(event: Event): boolean {
    return event.type !== 'mouseover';
  }

  toDOM(): HTMLElement {
    if (this.item.text.length === 0) {
      return createSpan({ cls: 'tephra-preview tephra-preview--removal', attr: { 'data-tephra-id': this.item.id, 'aria-label': t('widget.previewRemoved') } });
    }
    return createSpan({ cls: 'tephra-preview', text: this.item.text, attr: { 'data-tephra-id': this.item.id } });
  }
}

const renderedPreviews = new WeakMap<HTMLElement, Component>();

/**
 * Lines changed by one or more suggestions, shown as if they were applied,
 * with their Markdown rendered: a whole table, callout or code block when
 * the suggestion is inside one.
 */
export class PreviewBlockWidget extends ItemWidget {
  /**
   * @param item - The (first) previewed suggestion.
   * @param agentName - Name of the agent.
   * @param sourcePath - Note that links resolve against.
   * @param markdown - The lines as they would read.
   * @param actions - Provides the Markdown renderer.
   */
  constructor(
    item: RenderItem,
    agentName: string,
    private readonly sourcePath: string,
    /** The lines as they would read once the suggestions are applied. */
    readonly markdown: string,
    private readonly actions: EditorActions,
  ) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof PreviewBlockWidget && other.sourcePath === this.sourcePath && other.markdown === this.markdown;
  }

  /** A rough height from the lines, for the editor to place what follows before the preview is drawn. */
  get estimatedHeight(): number {
    return estimatedHeightOf([this.markdown]);
  }

  ignoreEvent(event: Event): boolean {
    return event.type !== 'mouseover';
  }

  toDOM(): HTMLElement {
    if (this.markdown.trim().length === 0) {
      return createDiv({ cls: 'tephra-preview-block tephra-preview-block--removal', text: t('widget.previewRemoved'), attr: { 'data-tephra-id': this.item.id } });
    }
    const el = createDiv({ cls: 'tephra-preview-block', attr: { 'data-tephra-id': this.item.id, 'aria-label': t('widget.previewOf', { label: this.item.label }) } });
    const content = el.createDiv({ cls: 'tephra-preview-block__content markdown-rendered' });
    renderedPreviews.set(el, this.actions.renderMarkdown(this.markdown, content, this.sourcePath));
    // Links in the preview are not followed, also not with the middle button: the text is not in the note yet.
    stopLinks(el);
    return el;
  }

  destroy(dom: HTMLElement): void {
    renderedPreviews.get(dom)?.unload();
    renderedPreviews.delete(dom);
  }
}

/** What a drawn block of new lines shows, so pointing at it only switches its highlight. */
const drawnBlocks = new WeakMap<HTMLElement, string>();

/**
 * Lines a suggestion adds, drawn between the lines they go between and
 * rendered like the note. As text at the end of the line before them,
 * Obsidian's rendering of a formula, table or callout there could cover them.
 */
export class SuggestionBlockWidget extends ItemWidget {
  /**
   * @param item - The suggestion.
   * @param agentName - Name of the agent.
   * @param active - Whether its card is pointed at or holds the cursor.
   * @param sourcePath - Note that links resolve against.
   * @param markdown - The added lines.
   * @param actions - Provides the Markdown renderer.
   */
  constructor(
    item: RenderItem,
    agentName: string,
    private readonly active: boolean,
    private readonly sourcePath: string,
    /** The added lines. */
    readonly markdown: string,
    private readonly actions: EditorActions,
  ) {
    super(item, agentName);
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof SuggestionBlockWidget && other.active === this.active && other.sourcePath === this.sourcePath && other.markdown === this.markdown;
  }

  /** A rough height from the lines, for the editor to place what follows before the block is drawn. */
  get estimatedHeight(): number {
    return estimatedHeightOf([this.markdown]);
  }

  ignoreEvent(event: Event): boolean {
    // Pointing at the lines highlights their card.
    return event.type !== 'mouseover';
  }

  private content(): string {
    return [this.item.id, this.item.outdated, addsActiveContent(this.item), this.sourcePath, this.markdown].join('\n');
  }

  toDOM(): HTMLElement {
    const cls = `tephra-preview-block tephra-suggestion-block${this.item.outdated ? ' is-outdated' : ''}${this.active ? ' is-active' : ''}`;
    const el = createDiv({ cls, attr: { 'data-tephra-id': this.item.id, 'aria-label': t('widget.addedLines', { label: this.item.label }) } });
    drawnBlocks.set(el, this.content());
    if (addsActiveContent(this.item)) {
      // As on its card: text that acts on its own once accepted is shown exactly as written.
      el.createDiv({ cls: 'tephra-preview-block__raw', text: this.markdown });
      return el;
    }
    const content = el.createDiv({ cls: 'tephra-preview-block__content markdown-rendered' });
    renderedPreviews.set(el, this.actions.renderMarkdown(this.markdown, content, this.sourcePath));
    // Links in the lines are not followed, also not with the middle button: the text is not in the note yet.
    stopLinks(el);
    return el;
  }

  updateDOM(dom: HTMLElement): boolean {
    // Only the highlight changed: rendering the lines again would make them flicker.
    if (drawnBlocks.get(dom) !== this.content()) {
      return false;
    }
    dom.toggleClass('is-active', this.active);
    return true;
  }

  destroy(dom: HTMLElement): void {
    renderedPreviews.get(dom)?.unload();
    renderedPreviews.delete(dom);
  }
}

/** What a drawn passage shows, so pointing at it only switches its highlight. */
const drawnPassages = new WeakMap<HTMLElement, string>();
const renderedPassages = new WeakMap<HTMLElement, Component[]>();

/** A click puts the cursor into the passage, so Obsidian shows its text, as after a click on its own drawing. */
function passesClicks(event: Event): boolean {
  return event.type !== 'mouseover' && event.type !== 'mousedown';
}

/** How far a finger may move between touching and lifting for a tap; farther, it scrolled. */
const TAP_SLOP = 10;
/** How long a tap may last; longer, it is a long press, which selects or opens a menu. */
const TAP_TIME = 500;

/**
 * Puts the cursor into a drawn passage on a tap or on a click the editor did
 * not take, where Obsidian then shows its text. On a phone a tap brings no
 * press the editor could take, often no click either, and touch cannot place
 * the cursor inside a drawing.
 *
 * @param offset - Where in the passage the cursor goes: at its first formula or embed.
 */
function revealOnTap(view: EditorView, el: HTMLElement, offset: number): void {
  const reveal = (): void => {
    if (el.isConnected) {
      view.dispatch({ selection: { anchor: Math.min(view.posAtDOM(el) + offset, view.state.doc.length) }, scrollIntoView: true });
      view.focus();
    }
  };
  let touched: { x: number; y: number; time: number } | null = null;
  el.addEventListener(
    'touchstart',
    (event) => {
      const touch = event.touches.item(0);
      // A touch that cannot be cancelled stops a scroll that is still moving: it is not a tap.
      touched = event.touches.length === 1 && touch && event.cancelable ? { x: touch.clientX, y: touch.clientY, time: event.timeStamp } : null;
    },
    { passive: true },
  );
  el.addEventListener('touchcancel', () => {
    touched = null;
  });
  el.addEventListener('touchend', (event) => {
    const touch = event.changedTouches.item(0);
    const start = touched;
    touched = null;
    if (start && touch && event.timeStamp - start.time <= TAP_TIME && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) <= TAP_SLOP) {
      reveal();
    }
  });
  el.addEventListener('click', (event) => {
    if (!event.defaultPrevented) {
      reveal();
    }
  });
}

/** Rough heights for blocks not drawn yet, so the editor can place what comes after them before scrolling there. */
const ESTIMATED_LINE_HEIGHT = 26;
const ESTIMATED_BLOCK_GAP = 12;

/** The rough height of blocks of rendered Markdown, from their lines. */
function estimatedHeightOf(markdowns: readonly string[]): number {
  let lines = 0;
  for (const markdown of markdowns) {
    lines += markdown.split('\n').length;
  }
  return lines * ESTIMATED_LINE_HEIGHT + markdowns.length * ESTIMATED_BLOCK_GAP;
}

/** What a formula or embed drawn in a line shows. */
export interface DrawnTextSpec {
  /** The classes of its mark. */
  cls: string;
  /** The passage as written in the note. */
  source: string;
  /** The suggestions and changes in it, for screen readers. */
  label: string;
  /** Offset of its first formula or embed in the passage, where a tap puts the cursor. */
  revealAt: number;
}

/**
 * A formula or embed Obsidian would draw in a line, shown in its place with
 * the mark it would carry as text: struck through where a suggestion
 * replaces it, highlighted where a change wrote it. With the cursor in it,
 * Obsidian shows the text and the usual marks.
 */
export class DrawnTextWidget extends ItemWidget {
  /**
   * @param item - The (first) suggestion or change in it.
   * @param agentName - Name of the agent.
   * @param spec - What it shows.
   * @param actions - Provides the formula renderer.
   */
  constructor(
    item: RenderItem,
    agentName: string,
    private readonly spec: DrawnTextSpec,
    private readonly actions: EditorActions,
  ) {
    super(item, agentName);
  }

  /** The passage as written in the note. */
  get source(): string {
    return this.spec.source;
  }

  /** Offset of its first formula or embed in the passage, where a tap puts the cursor. */
  get revealAt(): number {
    return this.spec.revealAt;
  }

  private content(): string {
    return [this.item.id, this.spec.source, this.spec.label, this.spec.revealAt].join('\n');
  }

  protected extraEq(other: ItemWidget): boolean {
    return other instanceof DrawnTextWidget && other.spec.cls === this.spec.cls && other.content() === this.content();
  }

  ignoreEvent(event: Event): boolean {
    return passesClicks(event);
  }

  toDOM(view: EditorView): HTMLElement {
    const el = createSpan({ cls: this.spec.cls, attr: { 'data-tephra-id': this.item.id, 'aria-label': this.spec.label } });
    drawnPassages.set(el, this.content());
    appendWithMath(el, this.spec.source, this.actions);
    revealOnTap(view, el, this.spec.revealAt);
    return el;
  }

  updateDOM(dom: HTMLElement): boolean {
    // Only the highlight changed: drawing the formula again would make it flicker.
    if (drawnPassages.get(dom) !== this.content()) {
      return false;
    }
    dom.className = this.spec.cls;
    return true;
  }
}

/** A suggestion's version of a block Obsidian would draw. */
export interface DrawnProposal {
  /** The suggestion. */
  item: RenderItem;
  /** Whether its card is pointed at or holds the cursor. */
  active: boolean;
  /** The block as it would read with the suggestion applied; empty where the suggestion removes it. */
  markdown: string;
}

/** How a drawn block shows the text as it reads. */
export interface DrawnCurrent {
  /** `old` where suggestions replace text in it, `kept` where they only add to it, `change` where only changes wrote in it. */
  mode: 'old' | 'kept' | 'change';
  /** The suggestions and changes in it, for screen readers. */
  label: string;
  /** Whether changes wrote in it too, besides the suggestions. */
  changed: boolean;
}

/**
 * A table, callout or display formula Obsidian would draw, shown in its
 * place with the suggestions and changes inside it, rendered like the note:
 * the block as it reads, marked as going where suggestions replace it or as
 * written by a change, then each suggestion's version of it. With the
 * cursor in it, Obsidian shows the text and the usual marks.
 */
export class DrawnBlockWidget extends ItemWidget {
  /**
   * @param item - The first suggestion in it, or else the first change.
   * @param agentName - Name of the agent.
   * @param sourcePath - Note that links resolve against.
   * @param markdown - The block as it reads.
   * @param current - How the block as it reads is marked.
   * @param active - Whether the card of a suggestion or change in it is pointed at or holds the cursor.
   * @param proposals - Each suggestion's version of the block.
   * @param actions - Provides the Markdown renderer.
   */
  constructor(
    item: RenderItem,
    agentName: string,
    private readonly sourcePath: string,
    /** The block as it reads. */
    readonly markdown: string,
    /** How the block as it reads is marked. */
    readonly current: DrawnCurrent,
    private readonly active: boolean,
    /** Each suggestion's version of the block. */
    readonly proposals: readonly DrawnProposal[],
    private readonly actions: EditorActions,
  ) {
    super(item, agentName);
  }

  /** Whether suggestions replace the block (`old`), only add to it (`kept`), or only changes wrote in it (`change`). */
  get mode(): DrawnCurrent['mode'] {
    return this.current.mode;
  }

  /** A rough height from the lines of all its sections, for the editor to place what follows before it is drawn. */
  get estimatedHeight(): number {
    return estimatedHeightOf([this.markdown, ...this.proposals.map((proposal) => proposal.markdown)]);
  }

  private content(): string {
    const proposals = this.proposals.map((proposal) => [proposal.item.id, proposal.item.label, proposal.item.outdated, addsActiveContent(proposal.item), proposal.markdown].join('\n'));
    const { mode, label, changed } = this.current;
    return [this.item.id, this.sourcePath, mode, label, changed, this.markdown, ...proposals].join('\u0000');
  }

  protected extraEq(other: ItemWidget): boolean {
    return (
      other instanceof DrawnBlockWidget &&
      other.active === this.active &&
      other.content() === this.content() &&
      other.proposals.every((proposal, i) => proposal.active === this.proposals[i].active)
    );
  }

  ignoreEvent(event: Event): boolean {
    return passesClicks(event);
  }

  toDOM(view: EditorView): HTMLElement {
    const el = createDiv({ cls: 'tephra-drawn', attr: { 'data-tephra-id': this.item.id } });
    drawnPassages.set(el, this.content());
    const components: Component[] = [];
    renderedPassages.set(el, components);
    const cls = `tephra-preview-block tephra-drawn__${this.current.mode}${this.current.changed ? ' has-change' : ''}`;
    // Pointing at the passage as it reads points at its first suggestion, or first change; each version points at its own.
    const current = el.createDiv({ cls, attr: { 'data-tephra-id': this.item.id, 'aria-label': this.current.label } });
    components.push(this.actions.renderMarkdown(this.markdown, current.createDiv({ cls: 'tephra-preview-block__content markdown-rendered' }), this.sourcePath));
    for (const proposal of this.proposals) {
      const id = proposal.item.id;
      if (proposal.markdown.trim().length === 0) {
        el.createDiv({ cls: 'tephra-preview-block tephra-preview-block--removal', text: t('widget.previewRemoved'), attr: { 'data-tephra-id': id } });
        continue;
      }
      const cls = `tephra-preview-block tephra-suggestion-block${proposal.item.outdated ? ' is-outdated' : ''}`;
      const block = el.createDiv({ cls, attr: { 'data-tephra-id': id, 'aria-label': t('widget.suggestion', { label: proposal.item.label }) } });
      if (addsActiveContent(proposal.item)) {
        // As on its card: text that acts on its own once accepted is shown exactly as written.
        block.createDiv({ cls: 'tephra-preview-block__raw', text: proposal.markdown });
        continue;
      }
      components.push(this.actions.renderMarkdown(proposal.markdown, block.createDiv({ cls: 'tephra-preview-block__content markdown-rendered' }), this.sourcePath));
    }
    this.highlight(el);
    // Links in it are not followed, also not with the middle button: a click puts the cursor there instead.
    stopLinks(el);
    revealOnTap(view, el, 0);
    return el;
  }

  updateDOM(dom: HTMLElement): boolean {
    // Only the highlight changed: rendering the blocks again would make them flicker.
    if (drawnPassages.get(dom) !== this.content()) {
      return false;
    }
    this.highlight(dom);
    return true;
  }

  private highlight(dom: HTMLElement): void {
    const sections = Array.from(dom.children);
    sections[0]?.toggleClass('is-active', this.active);
    this.proposals.forEach((proposal, i) => sections[i + 1]?.toggleClass('is-active', proposal.active));
  }

  destroy(dom: HTMLElement): void {
    for (const component of renderedPassages.get(dom) ?? []) {
      component.unload();
    }
    renderedPassages.delete(dom);
  }
}
