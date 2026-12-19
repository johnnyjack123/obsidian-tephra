import { Component, Menu, Platform } from 'obsidian';
import { delayParts, previewDelays, studyQueue, suggestedRating, type ExplanationCheck, type Flashcard, type Rating, type Verdict } from '../core/flashcards';
import { splitModelName } from '../core/models';
import { shorten } from '../core/text';
import { formatNumber, t, type MessageKey } from '../i18n';
import { isAbortError, LlmError } from '../llm/types';
import type { PluginServices } from '../services/PluginServices';
import type { Session } from '../types';
import { badge, button, icon } from './dom';
import { renderSafeMarkdown } from './messageViews';
import { ConfirmModal } from './modals';

/** What the panel needs from the view that hosts it. */
export interface FlashcardPanelHost {
  /** Plugin services. */
  services: PluginServices;
  /** Owner of rendered Markdown children. */
  component: Component;
  /** The note whose deck is shown. */
  notePath: () => string | null;
  /** The note's current chat, whose model checks explanations. */
  session: () => Session | null;
  /** Puts a request into the chat's message box and switches to the chat. */
  askAgent: (text: string) => void;
}

type CheckState = { status: 'idle' } | { status: 'checking' } | { status: 'done'; result: ExplanationCheck } | { status: 'error'; message: string };

/** Which way a card leaves: right for "knew it", left for "still learning". */
type Swipe = 'known' | 'unknown';

interface StudyState {
  /** Deck the session studies. */
  path: string;
  /** Remaining card ids; the first one is shown. */
  queue: string[];
  /** Cards in the session (grows when new cards become due). */
  total: number;
  /** Cards rated at least once (shown as progress). */
  seen: Set<string>;
  /** Swipes to the right so far. */
  known: number;
  /** Swipes to the left so far. */
  unknown: number;
  /** All cards are practiced, not only the due ones. */
  practice: boolean;
  /** The current card shows its answer side. */
  flipped: boolean;
  /** Draft explanation of the current explain card. */
  answer: string;
  /** Explanation check of the current card. */
  check: CheckState;
}

/** Ratings behind the two swipe directions. */
const SWIPE_RATINGS: Record<Swipe, Rating> = { known: 'good', unknown: 'again' };
/** Share of the card width a drag must pass to count as a swipe. */
const SWIPE_THRESHOLD = 0.35;
/** Movement in pixels before a press becomes a drag; less is a tap. */
const DRAG_START_PX = 8;
/** A quick flick counts as a swipe even when it is short (pixels per millisecond). */
const FLICK_SPEED = 0.6;
/** Shortest flick in pixels. */
const FLICK_MIN_PX = 40;
/** How far a swiped card flies out, in card widths. */
const FLY_DISTANCE = 1.5;
/** Fallback in case the browser reports no end of the fly-out transition. */
const FLY_FALLBACK_MS = 700;

const VERDICT_LABELS: Record<Verdict, MessageKey> = { correct: 'cards.verdict.correct', partial: 'cards.verdict.partial', incorrect: 'cards.verdict.incorrect' };
const VERDICT_BADGES: Record<Verdict, string> = { correct: 'success', partial: 'warning', incorrect: 'danger' };
const DELAY_UNITS: Record<ReturnType<typeof delayParts>['unit'], MessageKey> = {
  minute: 'cards.delay.minute',
  hour: 'cards.delay.hour',
  day: 'cards.delay.day',
  month: 'cards.delay.month',
  year: 'cards.delay.year',
};

let faceIds = 0;

/**
 * Formats a delay for display, e.g. "10 min" or "3 d".
 *
 * @param ms - Delay in milliseconds.
 * @returns Localized short text.
 */
export function formatDelay(ms: number): string {
  const parts = delayParts(ms);
  return t(DELAY_UNITS[parts.unit], { n: formatNumber(parts.value, 1) });
}

/** Whether a pointer or key event started on something that handles it itself. */
function isInteractive(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('a, button, input, textarea, select, summary') !== null;
}

/**
 * The flashcards tab of the chat sidebar, in the style of Quizlet: the next
 * due card sits on top. A click or tap flips it over; swiping it to the
 * right (mouse, touch or pen) means "knew it", to the left "still learning",
 * and the spaced-repetition schedule follows. Explain cards take a written
 * explanation that the chat's model checks. The whole deck is listed below.
 */
export class FlashcardPanel {
  private study: StudyState | null = null;
  private studyChild: Component | null = null;
  private listChild: Component | null = null;
  private abort: AbortController | null = null;
  private summaryEl: HTMLElement | null = null;
  private progressEl: HTMLElement | null = null;
  private studyEl: HTMLElement | null = null;
  private listEl: HTMLElement | null = null;
  private cardEl: HTMLElement | null = null;
  private flipButton: HTMLButtonElement | null = null;
  /** "Show model answer" of explain cards, hidden once the answer side is up. */
  private revealButton: HTMLButtonElement | null = null;
  /** Card currently on screen; a different one enters with an animation. */
  private shownCardId: string | null = null;
  private listOpen = false;
  /** A card is flying out; further ratings wait for it. */
  private leaving = false;
  /** The click that ends a drag must not flip the card. */
  private suppressClick = false;

  /**
   * @param el - Container of the panel.
   * @param host - The hosting view.
   */
  constructor(
    private readonly el: HTMLElement,
    private readonly host: FlashcardPanelHost,
  ) {
    el.addEventListener('keydown', (event) => this.onKey(event));
  }

  /** Renders the deck of the current note with its next card on top. */
  render(): void {
    const path = this.host.notePath();
    if (this.study && this.study.path !== path) {
      this.stopStudy();
    }
    this.el.empty();
    this.summaryEl = this.progressEl = this.studyEl = this.listEl = this.cardEl = null;
    const root = this.el.createDiv({ cls: 'sa-cards' });
    if (!path) {
      root.createDiv({ cls: 'sa-list__empty', text: t('cards.noNote') });
      return;
    }
    const deck = this.host.services.flashcards.deck(path);
    if (!deck || deck.cards.length === 0) {
      this.stopStudy();
      this.renderEmptyDeck(root);
      return;
    }
    if (this.study) {
      this.addDueCards(this.study);
    } else {
      this.study = this.newStudy(path, false);
    }
    this.summaryEl = root.createDiv({ cls: 'sa-cards__summary' });
    this.progressEl = root.createDiv({ cls: 'sa-study__progress-row' });
    this.studyEl = root.createDiv({ cls: 'sa-study' });
    this.listEl = root.createDiv({ cls: 'sa-cards__list' });
    this.renderSummary(path);
    this.renderStudyArea(false);
    this.renderList(path);
  }

  /**
   * Reacts to a changed deck. The card on screen stays unless it was
   * deleted; new due cards join the end of the queue.
   *
   * @param path - Note whose deck changed.
   */
  onDeckChanged(path: string): void {
    if (path !== this.host.notePath()) {
      return;
    }
    const deck = this.host.services.flashcards.deck(path);
    const study = this.study;
    if (!deck || deck.cards.length === 0 || !study || !this.studyEl) {
      this.render();
      return;
    }
    this.addDueCards(study);
    this.renderSummary(path);
    this.renderList(path);
    if (this.currentCard(study)?.id !== this.shownCardId) {
      this.renderStudyArea(false);
    } else {
      this.renderProgress();
    }
  }

  /** Ends a study session and cancels a running check, e.g. when the view closes. */
  destroy(): void {
    this.stopStudy();
    for (const child of [this.studyChild, this.listChild]) {
      if (child) {
        this.host.component.removeChild(child);
      }
    }
    this.studyChild = this.listChild = null;
  }

  /** Replaces a section's component, so Markdown rendered for an old card is released. */
  private freshChild(previous: Component | null): Component {
    if (previous) {
      this.host.component.removeChild(previous);
    }
    return this.host.component.addChild(new Component());
  }

  private markdown(parent: HTMLElement, text: string, path: string, cls: string, owner: Component | null): HTMLElement {
    const body = parent.createDiv({ cls: `${cls} markdown-rendered` });
    if (owner) {
      void renderSafeMarkdown(this.host.services.app, text, body, path, owner);
    }
    return body;
  }

  // ---------------------------------------------------------------- deck

  private renderEmptyDeck(root: HTMLElement): void {
    const empty = root.createDiv({ cls: 'sa-empty' });
    icon(empty.createDiv({ cls: 'sa-empty__art' }), 'layers', 'sa-empty__icon');
    empty.createDiv({ cls: 'sa-empty__title', text: t('cards.empty.title') });
    empty.createDiv({ cls: 'sa-empty__text', text: t('cards.empty.text') });
    const prompts = empty.createDiv({ cls: 'sa-empty__prompts' });
    for (const key of ['cards.prompt.create', 'cards.prompt.explain'] as const) {
      const chip = prompts.createEl('button', { cls: 'sa-prompt-chip', attr: { type: 'button' } });
      chip.setText(t(key));
      chip.addEventListener('click', () => this.host.askAgent(t(key)));
    }
  }

  private renderSummary(path: string): void {
    const el = this.summaryEl;
    if (!el) {
      return;
    }
    el.empty();
    const stats = this.host.services.flashcards.stats(path, Date.now());
    el.createDiv({
      cls: 'sa-cards__counts',
      text: t('cards.summary', { due: formatNumber(stats.due), fresh: formatNumber(stats.fresh), total: formatNumber(stats.total) }),
    });
    const actions = el.createDiv({ cls: 'sa-cards__head-actions' });
    button(actions, { icon: 'sparkles', label: t('cards.more'), ariaLabel: t('cards.moreAria'), variant: 'ghost', cls: 'sa-btn--small' }, () => this.host.askAgent(t('cards.prompt.more')));
    const menuButton = button(actions, { icon: 'ellipsis', ariaLabel: t('cards.menu'), title: t('cards.menu'), variant: 'ghost', cls: 'sa-btn--small' }, (event) => this.openDeckMenu(path, event, menuButton));
  }

  private renderList(path: string): void {
    const el = this.listEl;
    const deck = this.host.services.flashcards.deck(path);
    if (!el || !deck) {
      return;
    }
    el.empty();
    this.listChild = this.freshChild(this.listChild);
    const details = el.createEl('details', { cls: 'sa-cards__all' });
    const summary = details.createEl('summary', { cls: 'sa-cards__all-summary' });
    icon(summary, 'list', 'sa-cards__all-icon');
    summary.createSpan({ text: t('cards.all', { count: formatNumber(deck.cards.length) }) });
    const list = details.createDiv({ cls: 'sa-list', attr: { role: 'list' } });
    // Rows are built when the list is first opened, so a long deck costs nothing while it is closed.
    let built = false;
    const build = (): void => {
      if (built) {
        return;
      }
      built = true;
      const now = Date.now();
      for (const card of deck.cards) {
        this.renderCardRow(list, path, card, now);
      }
    };
    details.open = this.listOpen;
    if (details.open) {
      build();
    }
    details.addEventListener('toggle', () => {
      this.listOpen = details.open;
      if (details.open) {
        build();
      }
    });
  }

  private renderCardRow(list: HTMLElement, path: string, card: Flashcard, now: number): void {
    const item = list.createEl('details', { cls: 'sa-card-row', attr: { role: 'listitem' } });
    const summary = item.createEl('summary', { cls: 'sa-card-row__summary' });
    icon(summary, card.kind === 'explain' ? 'message-square-quote' : 'circle-help', 'sa-card-row__icon');
    const main = summary.createDiv({ cls: 'sa-card-row__main' });
    main.createDiv({ cls: 'sa-card-row__front', text: shorten(card.front, 160) });
    const meta = main.createDiv({ cls: 'sa-card-row__meta' });
    meta.createSpan({ text: t(card.kind === 'explain' ? 'cards.kind.explain' : 'cards.kind.basic') });
    if (card.review.last === null) {
      badge(meta, t('cards.status.new'), 'agent');
    } else if (card.review.due <= now) {
      badge(meta, t('cards.status.due'), 'warning');
    } else {
      badge(meta, t('cards.status.later', { delay: formatDelay(card.review.due - now) }), 'neutral');
    }
    if (card.lastVerdict) {
      badge(meta, t(VERDICT_LABELS[card.lastVerdict]), VERDICT_BADGES[card.lastVerdict]);
    }

    // The answer is rendered only when the row is opened, so a long deck stays cheap.
    let rendered = false;
    item.addEventListener('toggle', () => {
      if (!item.open || rendered) {
        return;
      }
      rendered = true;
      const body = item.createDiv({ cls: 'sa-card-row__body' });
      this.markdown(body, card.front, path, 'sa-card-row__question', this.listChild);
      this.markdown(body, card.back, path, 'sa-card-row__answer', this.listChild);
      this.renderPoints(body, card.points);
      const footer = body.createDiv({ cls: 'sa-card-row__footer' });
      if (card.source) {
        footer.createSpan({ cls: 'sa-card-row__source', text: t('cards.source', { source: card.source }) });
      }
      button(footer, { icon: 'trash-2', ariaLabel: t('cards.delete'), title: t('cards.delete'), variant: 'ghost', cls: 'sa-btn--small' }, () => {
        this.host.services.flashcards.remove(path, card.id);
      });
    });
  }

  private renderPoints(parent: HTMLElement, points: string[]): void {
    if (points.length === 0) {
      return;
    }
    const box = parent.createDiv({ cls: 'sa-card-points' });
    box.createDiv({ cls: 'sa-card-points__title', text: t('cards.keyPoints') });
    const list = box.createEl('ul');
    for (const point of points) {
      list.createEl('li', { text: point });
    }
  }

  private openDeckMenu(path: string, event: MouseEvent, anchor: HTMLElement): void {
    const flashcards = this.host.services.flashcards;
    const app = this.host.services.app;
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(t('cards.practiceAll'))
        .setIcon('repeat')
        .onClick(() => this.startStudy(path, true)),
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t('cards.reset'))
        .setIcon('rotate-ccw')
        .onClick(() => {
          new ConfirmModal(app, t('cards.reset.title'), t('cards.reset.text'), t('cards.reset.confirm'), () => {
            flashcards.resetProgress(path);
            this.startStudy(path, false);
          }).open();
        }),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('cards.deleteAll'))
        .setIcon('trash-2')
        .setWarning(true)
        .onClick(() => {
          const count = flashcards.stats(path).total;
          new ConfirmModal(app, t('cards.deleteAll.title'), t('cards.deleteAll.text', { count }), t('cards.deleteAll.confirm'), () => {
            void flashcards.deleteDeck(path);
          }).open();
        }),
    );
    if (event.detail > 0) {
      menu.showAtMouseEvent(event);
    } else {
      const rect = anchor.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    }
  }

  // --------------------------------------------------------------- study

  private newStudy(path: string, practice: boolean): StudyState {
    const deck = this.host.services.flashcards.deck(path);
    const queue = deck ? studyQueue(deck, Date.now(), practice) : [];
    return { path, queue, total: queue.length, seen: new Set(), known: 0, unknown: 0, practice, flipped: false, answer: '', check: { status: 'idle' } };
  }

  /** Starts over with the due cards, or with all cards for practice. */
  private startStudy(path: string, practice: boolean): void {
    this.stopStudy();
    this.study = this.newStudy(path, practice);
    if (this.studyEl) {
      this.renderStudyArea(true);
    } else {
      this.render();
    }
  }

  private stopStudy(): void {
    this.abort?.abort();
    this.abort = null;
    this.study = null;
    this.shownCardId = null;
    this.leaving = false;
  }

  /** Adds cards that became due (or were just created) to the end of the queue. */
  private addDueCards(study: StudyState): void {
    const deck = this.host.services.flashcards.deck(study.path);
    if (!deck) {
      return;
    }
    const queued = new Set(study.queue);
    for (const id of studyQueue(deck, Date.now(), false)) {
      if (!queued.has(id) && !study.seen.has(id)) {
        study.queue.push(id);
        study.total++;
      }
    }
  }

  private currentCard(study: StudyState): Flashcard | undefined {
    // Cards deleted while studying are skipped.
    while (study.queue.length > 0) {
      const card = this.host.services.flashcards.card(study.path, study.queue[0]);
      if (card) {
        return card;
      }
      study.queue.shift();
    }
    return undefined;
  }

  private renderProgress(): void {
    const el = this.progressEl;
    const study = this.study;
    if (!el) {
      return;
    }
    el.empty();
    const card = study ? this.currentCard(study) : undefined;
    if (!study || !card) {
      return;
    }
    const done = Math.min(study.seen.size, study.total);
    const top = el.createDiv({ cls: 'sa-study__top' });
    top.createSpan({ cls: 'sa-study__count', text: t('cards.study.progress', { done: formatNumber(done), total: formatNumber(study.total) }) });
    if (study.practice) {
      badge(top, t('cards.practicing'), 'neutral');
    }
    const bar = el.createDiv({
      cls: 'sa-study__progress',
      attr: { role: 'progressbar', 'aria-label': t('cards.study.progressAria'), 'aria-valuemin': '0', 'aria-valuemax': String(study.total), 'aria-valuenow': String(done) },
    });
    bar.createDiv({ cls: 'sa-study__progress-fill' }).setCssProps({ '--sa-progress': String(study.total > 0 ? done / study.total : 0) });
  }

  /**
   * Draws the current card, or the "all caught up" card when nothing is left.
   *
   * @param focus - Move the keyboard focus to the new card (after a rating).
   */
  private renderStudyArea(focus: boolean): void {
    const el = this.studyEl;
    const study = this.study;
    if (!el || !study) {
      return;
    }
    el.empty();
    this.cardEl = null;
    this.flipButton = null;
    this.revealButton = null;
    this.studyChild = this.freshChild(this.studyChild);
    this.renderProgress();
    const card = this.currentCard(study);
    if (!card) {
      this.shownCardId = null;
      this.renderCaughtUp(el, study);
      return;
    }
    const entering = card.id !== this.shownCardId;
    if (entering) {
      this.abort?.abort();
      this.abort = null;
      study.flipped = false;
      study.answer = '';
      study.check = { status: 'idle' };
    }
    this.shownCardId = card.id;

    const stage = el.createDiv({ cls: 'sa-flip' });
    const cardEl = stage.createDiv({ cls: `sa-flip__card${study.flipped ? ' is-flipped' : ''}${entering ? ' is-entering' : ''}`, attr: { role: 'button', tabindex: '0' } });
    cardEl.addEventListener('animationend', () => cardEl.removeClass('is-entering'));
    const inner = cardEl.createDiv({ cls: 'sa-flip__inner' });

    const frontId = `sa-card-face-${++faceIds}`;
    const front = inner.createDiv({ cls: 'sa-flip__face sa-flip__face--front', attr: { id: frontId } });
    const frontMeta = front.createDiv({ cls: 'sa-flip__meta' });
    badge(frontMeta, t(card.kind === 'explain' ? 'cards.kind.explain' : 'cards.kind.basic'), card.kind === 'explain' ? 'agent' : 'neutral');
    this.markdown(front, card.front, study.path, 'sa-flip__body sa-flip__question', this.studyChild);
    const hint = front.createDiv({ cls: 'sa-flip__hint' });
    icon(hint, card.kind === 'explain' ? 'pencil-line' : 'pointer');
    hint.createSpan({ text: t(card.kind === 'explain' ? 'cards.flip.hintExplain' : 'cards.flip.hint') });

    const backId = `sa-card-face-${++faceIds}`;
    const back = inner.createDiv({ cls: 'sa-flip__face sa-flip__face--back', attr: { id: backId } });
    const backMeta = back.createDiv({ cls: 'sa-flip__meta' });
    backMeta.createSpan({ cls: 'sa-flip__side', text: t('cards.side.answer') });
    if (card.source) {
      backMeta.createSpan({ cls: 'sa-flip__source', text: card.source });
    }
    const backBody = back.createDiv({ cls: 'sa-flip__body' });
    this.markdown(backBody, card.back, study.path, 'sa-flip__answer', this.studyChild);
    this.renderPoints(backBody, card.points);

    // Stamps that fade in while the card is dragged to either side.
    for (const swipe of ['known', 'unknown'] as const) {
      const stamp = cardEl.createDiv({ cls: `sa-flip__verdict sa-flip__verdict--${swipe}`, attr: { 'aria-hidden': 'true' } });
      const label = stamp.createDiv({ cls: 'sa-flip__verdict-label' });
      icon(label, swipe === 'known' ? 'check' : 'x');
      label.createSpan({ text: t(swipe === 'known' ? 'cards.swipe.known' : 'cards.swipe.unknown') });
    }
    this.cardEl = cardEl;
    this.wireSwipe(cardEl);

    if (card.kind === 'explain') {
      this.renderExplain(el, study, card, focus);
    }
    this.renderSwipeActions(el, study, card);
    el.createDiv({ cls: 'sa-study__hint', text: Platform.isMobile ? t('cards.swipe.hint') : `${t('cards.swipe.hint')} ${t('cards.swipe.keys')}` });
    this.syncFlip();
    if (focus && card.kind === 'basic' && !Platform.isMobile) {
      cardEl.focus({ preventScroll: true });
    }
  }

  private renderCaughtUp(el: HTMLElement, study: StudyState): void {
    const box = el.createDiv({ cls: 'sa-study__caught-up' });
    const finished = study.seen.size > 0;
    icon(box.createDiv({ cls: 'sa-empty__art' }), finished ? 'party-popper' : 'circle-check', 'sa-empty__icon');
    box.createDiv({ cls: 'sa-empty__title', text: t(finished ? 'cards.done.title' : 'cards.caughtUp.title') });
    if (finished) {
      box.createDiv({ cls: 'sa-empty__text', text: t('cards.done.text', { count: formatNumber(study.seen.size), known: formatNumber(study.known), again: formatNumber(study.unknown) }) });
    }
    const deck = this.host.services.flashcards.deck(study.path);
    const now = Date.now();
    const upcoming = (deck?.cards ?? []).map((card) => card.review.due).filter((due) => due > now);
    if (upcoming.length > 0) {
      box.createDiv({ cls: 'sa-empty__text', text: t('cards.nothingDue', { delay: formatDelay(Math.min(...upcoming) - now) }) });
    }
    const practice = button(box, { icon: 'repeat', label: t('cards.practiceAll'), variant: 'primary' }, () => this.startStudy(study.path, true));
    if (finished && !Platform.isMobile) {
      window.setTimeout(() => practice.focus({ preventScroll: true }), 0);
    }
  }

  private renderExplain(el: HTMLElement, study: StudyState, card: Flashcard, focus: boolean): void {
    const box = el.createDiv({ cls: 'sa-study__explain' });
    const checking = study.check.status === 'checking';
    const input = box.createEl('textarea', { cls: 'sa-study__input', attr: { rows: '4', placeholder: t('cards.study.placeholder'), 'aria-label': t('cards.study.placeholder') } });
    input.value = study.answer;
    input.disabled = checking;
    const actions = box.createDiv({ cls: 'sa-study__actions' });
    const hasResult = study.check.status === 'done';
    const checkButton = button(
      actions,
      { icon: 'sparkles', label: hasResult ? t('cards.study.recheck') : t('cards.study.check'), variant: hasResult ? 'secondary' : 'primary', disabled: checking || study.answer.trim().length < 3 },
      () => void this.runCheck(card),
    );
    this.revealButton = button(actions, { icon: 'eye', label: t('cards.study.reveal'), variant: 'ghost' }, () => this.flip());
    input.addEventListener('input', () => {
      study.answer = input.value;
      checkButton.disabled = study.answer.trim().length < 3;
    });
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        if (!checkButton.disabled) {
          void this.runCheck(card);
        }
      }
    });
    const model = this.modelName();
    if (model) {
      box.createDiv({ cls: 'sa-study__hint', text: t('cards.study.sent', { model }) });
    }

    if (study.check.status === 'checking') {
      const status = box.createDiv({ cls: 'sa-typing', attr: { role: 'status' } });
      const dots = status.createSpan({ cls: 'sa-typing__dots', attr: { 'aria-hidden': 'true' } });
      dots.createSpan();
      dots.createSpan();
      dots.createSpan();
      status.createSpan({ text: t('cards.study.checking') });
    } else if (study.check.status === 'error') {
      const notice = box.createDiv({ cls: 'sa-notice sa-notice--error', attr: { role: 'alert' } });
      icon(notice, 'circle-alert', 'sa-notice__icon');
      notice.createSpan({ cls: 'sa-notice__text', text: t('cards.study.checkFailed', { detail: study.check.message }) });
    } else if (study.check.status === 'done') {
      this.renderFeedback(box, study.check.result);
    }
    // On phones focusing would pop up the keyboard on every card; there the learner taps the field.
    if (focus && !checking && !hasResult && !Platform.isMobile) {
      window.setTimeout(() => input.focus({ preventScroll: true }), 0);
    }
  }

  private renderFeedback(parent: HTMLElement, result: ExplanationCheck): void {
    const box = parent.createDiv({ cls: `sa-feedback${result.verdict ? ` sa-feedback--${result.verdict}` : ''}`, attr: { role: 'status' } });
    if (result.verdict) {
      const head = box.createDiv({ cls: 'sa-feedback__head' });
      icon(head, result.verdict === 'correct' ? 'circle-check' : result.verdict === 'partial' ? 'circle-dot' : 'circle-x', 'sa-feedback__icon');
      head.createSpan({ cls: 'sa-feedback__verdict', text: t(VERDICT_LABELS[result.verdict]) });
    }
    if (result.summary) {
      box.createDiv({ cls: 'sa-feedback__summary', text: result.summary });
    }
    const section = (items: string[], title: MessageKey, iconName: string): void => {
      if (items.length === 0) {
        return;
      }
      const group = box.createDiv({ cls: 'sa-feedback__group' });
      const label = group.createDiv({ cls: 'sa-feedback__title' });
      icon(label, iconName);
      label.createSpan({ text: t(title) });
      const list = group.createEl('ul');
      for (const item of items) {
        list.createEl('li', { text: item });
      }
    };
    section(result.correct, 'cards.study.right', 'check');
    section(result.missing, 'cards.study.missing', 'circle-plus');
    section(result.mistakes, 'cards.study.mistakes', 'triangle-alert');
    if (result.tip) {
      const group = box.createDiv({ cls: 'sa-feedback__group' });
      const label = group.createDiv({ cls: 'sa-feedback__title' });
      icon(label, 'lightbulb');
      label.createSpan({ text: t('cards.study.tip') });
      group.createDiv({ cls: 'sa-feedback__tip', text: result.tip });
    }
  }

  /** "Still learning", flip and "Know it" under the card, for clicks, keyboards and screen readers. */
  private renderSwipeActions(el: HTMLElement, study: StudyState, card: Flashcard): void {
    const delays = previewDelays(card.review, Date.now());
    const suggested = study.check.status === 'done' ? suggestedRating(study.check.result.verdict) : null;
    const row = el.createDiv({ cls: 'sa-swipe-actions', attr: { role: 'group', 'aria-label': t('cards.swipe.group') } });
    const make = (swipe: Swipe): void => {
      const rating = SWIPE_RATINGS[swipe];
      const delay = formatDelay(delays[rating]);
      const isSuggested = suggested === rating;
      const aria = t(swipe === 'known' ? 'cards.swipe.knownAria' : 'cards.swipe.unknownAria', { delay });
      const attr: Record<string, string> = { type: 'button', 'aria-label': isSuggested ? `${aria} (${t('cards.rate.suggested')})` : aria, 'aria-keyshortcuts': swipe === 'known' ? 'ArrowRight' : 'ArrowLeft' };
      if (isSuggested) {
        attr.title = t('cards.rate.suggested');
      }
      const el = row.createEl('button', { cls: `sa-swipe-btn sa-swipe-btn--${swipe}${isSuggested ? ' is-suggested' : ''}`, attr });
      const label = el.createSpan({ cls: 'sa-swipe-btn__label' });
      icon(label, swipe === 'known' ? 'check' : 'x');
      label.createSpan({ text: t(swipe === 'known' ? 'cards.swipe.known' : 'cards.swipe.unknown') });
      el.createSpan({ cls: 'sa-swipe-btn__delay', text: t('cards.status.later', { delay }) });
      el.addEventListener('click', () => this.fling(swipe));
    };
    make('unknown');
    this.flipButton = button(row, { icon: 'refresh-cw', ariaLabel: t('cards.flip'), title: t('cards.flip'), variant: 'secondary', cls: 'sa-swipe-flip' }, () => this.flip());
    make('known');
  }

  // ------------------------------------------------------- flip and swipe

  /** Updates the card's side, what assistive technology reads, and which side can take focus. */
  private syncFlip(): void {
    const cardEl = this.cardEl;
    const study = this.study;
    if (!cardEl || !study) {
      return;
    }
    cardEl.toggleClass('is-flipped', study.flipped);
    cardEl.setAttr('aria-pressed', String(study.flipped));
    cardEl.setAttr('aria-label', t(study.flipped ? 'cards.flip.toQuestion' : 'cards.flip.toAnswer'));
    const front = cardEl.querySelector<HTMLElement>('.sa-flip__face--front');
    const back = cardEl.querySelector<HTMLElement>('.sa-flip__face--back');
    front?.toggleAttribute('inert', study.flipped);
    back?.toggleAttribute('inert', !study.flipped);
    const visible = study.flipped ? back : front;
    if (visible) {
      cardEl.setAttr('aria-describedby', visible.id);
    }
    this.flipButton?.setAttr('aria-pressed', String(study.flipped));
    this.revealButton?.toggleClass('is-hidden', study.flipped);
  }

  private flip(): void {
    const study = this.study;
    if (!study || !this.cardEl || this.leaving) {
      return;
    }
    study.flipped = !study.flipped;
    this.syncFlip();
  }

  /** Moves the card with the pointer and fades in the stamp of the side it is dragged to. */
  private setDrag(cardEl: HTMLElement, dx: number, stamp?: Swipe): void {
    const width = cardEl.offsetWidth || 1;
    const progress = Math.max(-1, Math.min(1, dx / (width * SWIPE_THRESHOLD)));
    cardEl.setCssProps({
      '--sa-drag-x': `${dx}px`,
      '--sa-drag-ratio': String(dx / width),
      '--sa-swipe-known': String(stamp ? Number(stamp === 'known') : Math.max(0, progress)),
      '--sa-swipe-unknown': String(stamp ? Number(stamp === 'unknown') : Math.max(0, -progress)),
    });
  }

  /**
   * Pointer handling for one card: a tap flips it, a horizontal drag moves
   * it, and letting go past the threshold (or flicking it) rates it. Vertical
   * drags are left to the browser, so the panel still scrolls on touch.
   */
  private wireSwipe(cardEl: HTMLElement): void {
    let start: { id: number; x: number; y: number; time: number } | null = null;
    let dragging = false;
    let dx = 0;

    cardEl.addEventListener('pointerdown', (event) => {
      if (this.leaving || (event.pointerType === 'mouse' && event.button !== 0) || isInteractive(event.target)) {
        return;
      }
      start = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp };
      dragging = false;
      dx = 0;
    });
    cardEl.addEventListener('pointermove', (event) => {
      if (!start || event.pointerId !== start.id) {
        return;
      }
      const moveX = event.clientX - start.x;
      const moveY = event.clientY - start.y;
      if (!dragging) {
        if (Math.abs(moveY) > DRAG_START_PX && Math.abs(moveY) > Math.abs(moveX)) {
          // A vertical move scrolls the panel; this press is no swipe.
          start = null;
          return;
        }
        if (Math.abs(moveX) < DRAG_START_PX) {
          return;
        }
        dragging = true;
        cardEl.setPointerCapture(event.pointerId);
        cardEl.removeClass('is-entering');
        cardEl.addClass('is-dragging');
      }
      dx = moveX;
      this.setDrag(cardEl, dx);
    });
    const end = (event: PointerEvent, cancelled: boolean): void => {
      if (!start || event.pointerId !== start.id) {
        return;
      }
      const elapsed = Math.max(1, event.timeStamp - start.time);
      start = null;
      if (!dragging) {
        return;
      }
      dragging = false;
      cardEl.removeClass('is-dragging');
      this.suppressClick = true;
      // The click that may follow this pointerup comes before any timer, so the flag only swallows that one.
      window.setTimeout(() => {
        this.suppressClick = false;
      }, 0);
      const width = cardEl.offsetWidth || 1;
      const flick = Math.abs(dx) >= FLICK_MIN_PX && Math.abs(dx) / elapsed >= FLICK_SPEED;
      if (!cancelled && (Math.abs(dx) >= width * SWIPE_THRESHOLD || flick)) {
        this.fling(dx > 0 ? 'known' : 'unknown');
      } else {
        // Back to the middle; the transition makes it spring back.
        this.setDrag(cardEl, 0);
      }
    };
    cardEl.addEventListener('pointerup', (event) => end(event, false));
    cardEl.addEventListener('pointercancel', (event) => end(event, true));
    cardEl.addEventListener('click', (event) => {
      if (this.suppressClick) {
        this.suppressClick = false;
        return;
      }
      if (!isInteractive(event.target)) {
        this.flip();
      }
    });
  }

  /** Lets the card fly off to one side, then rates it. Without motion, rates right away. */
  private fling(swipe: Swipe): void {
    const study = this.study;
    const card = study ? this.currentCard(study) : undefined;
    if (!study || !card || this.leaving) {
      return;
    }
    const cardEl = this.cardEl;
    if (!cardEl || !cardEl.isConnected || cardEl.win.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.rate(study, card.id, swipe);
      return;
    }
    this.leaving = true;
    cardEl.removeClass('is-entering');
    cardEl.removeClass('is-dragging');
    cardEl.addClass('is-leaving');
    const direction = swipe === 'known' ? 1 : -1;
    this.setDrag(cardEl, direction * (cardEl.offsetWidth || 1) * FLY_DISTANCE, swipe);
    let finished = false;
    const finish = (): void => {
      if (finished) {
        return;
      }
      finished = true;
      this.leaving = false;
      this.rate(study, card.id, swipe);
    };
    cardEl.addEventListener('transitionend', (event) => {
      if (event.target === cardEl && event.propertyName === 'transform') {
        finish();
      }
    });
    window.setTimeout(finish, FLY_FALLBACK_MS);
  }

  private rate(study: StudyState, cardId: string, swipe: Swipe): void {
    // The learner may have switched notes or the card may be gone by the time the animation ends.
    if (this.study !== study || study.queue[0] !== cardId) {
      return;
    }
    this.abort?.abort();
    this.abort = null;
    const rating = SWIPE_RATINGS[swipe];
    const active = this.el.doc.activeElement;
    const hadFocus = active === this.el.doc.body || (active instanceof HTMLElement && this.el.contains(active));
    this.host.services.flashcards.rate(study.path, cardId, rating);
    study.seen.add(cardId);
    study[swipe]++;
    study.queue.shift();
    if (rating === 'again') {
      // Cards the learner did not know come back at the end of this session.
      study.queue.push(cardId);
    }
    // Even when the same card comes next, it enters as a new one.
    this.shownCardId = null;
    this.renderStudyArea(hadFocus);
  }

  private async runCheck(card: Flashcard): Promise<void> {
    const study = this.study;
    if (!study || study.answer.trim().length < 3 || study.check.status === 'checking') {
      return;
    }
    this.abort?.abort();
    const controller = new AbortController();
    this.abort = controller;
    study.check = { status: 'checking' };
    this.renderStudyArea(false);
    let next: CheckState;
    try {
      const result = await this.host.services.flashcards.check(this.host.session(), card, study.answer, controller.signal);
      next = { status: 'done', result };
      this.host.services.flashcards.setVerdict(study.path, card.id, result.verdict);
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        return;
      }
      console.warn('[scoped-agent] Explanation check failed', error);
      next = { status: 'error', message: error instanceof LlmError ? error.message : String(error) };
    }
    // Only show the result if the learner is still on this card.
    if (this.study !== study || study.queue[0] !== card.id || this.abort !== controller) {
      return;
    }
    this.abort = null;
    study.check = next;
    this.renderStudyArea(false);
    if (next.status === 'done' && !study.flipped && this.cardEl) {
      // Read the layout first so the browser animates the turn to the model answer.
      void this.cardEl.offsetWidth;
      this.flip();
    }
  }

  /** Name of the model that checks explanations: the chat's chosen model or its profile. */
  private modelName(): string | null {
    const settings = this.host.services.settings();
    const session = this.host.session();
    const profile = settings.profiles.find((p) => p.id === session?.profileId) ?? settings.profiles.find((p) => p.id === settings.defaultProfileId) ?? settings.profiles[0];
    if (!profile) {
      return null;
    }
    const chosen = session?.model?.trim();
    return chosen ? splitModelName(chosen).name : profile.name;
  }

  private onKey(event: KeyboardEvent): void {
    if (!this.study || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) {
      return;
    }
    const target = event.target;
    // Only keys pressed on the card or its buttons; the deck list below keeps its own keys.
    if (!(target instanceof HTMLElement) || !this.studyEl?.contains(target) || target.closest('textarea, input, select, a, summary')) {
      return;
    }
    if (event.key === ' ' || event.key === 'Enter') {
      if (target instanceof HTMLButtonElement) {
        // A focused button handles Space and Enter itself.
        return;
      }
      event.preventDefault();
      this.flip();
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      this.fling('known');
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault();
      this.fling('unknown');
    }
  }
}
