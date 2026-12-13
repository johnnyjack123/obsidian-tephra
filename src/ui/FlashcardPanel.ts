import { Component, Menu, Platform } from 'obsidian';
import { delayParts, previewDelays, RATINGS, studyQueue, suggestedRating, type ExplanationCheck, type Flashcard, type Rating, type Verdict } from '../core/flashcards';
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

interface StudyState {
  /** Deck the session studies. */
  path: string;
  /** Remaining card ids; the first one is shown. */
  queue: string[];
  /** Cards in the session at the start. */
  total: number;
  /** Ratings given so far. */
  ratings: Record<Rating, number>;
  /** Cards rated at least once (shown as progress). */
  seen: Set<string>;
  /** The answer of the current card is visible. */
  revealed: boolean;
  /** Draft explanation of the current explain card. */
  answer: string;
  /** Explanation check of the current card. */
  check: CheckState;
}

const RATING_LABELS: Record<Rating, MessageKey> = { again: 'cards.rate.again', hard: 'cards.rate.hard', good: 'cards.rate.good', easy: 'cards.rate.easy' };
const VERDICT_LABELS: Record<Verdict, MessageKey> = { correct: 'cards.verdict.correct', partial: 'cards.verdict.partial', incorrect: 'cards.verdict.incorrect' };
const VERDICT_BADGES: Record<Verdict, string> = { correct: 'success', partial: 'warning', incorrect: 'danger' };
const DELAY_UNITS: Record<ReturnType<typeof delayParts>['unit'], MessageKey> = {
  minute: 'cards.delay.minute',
  hour: 'cards.delay.hour',
  day: 'cards.delay.day',
  month: 'cards.delay.month',
  year: 'cards.delay.year',
};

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

/**
 * The flashcards tab of the chat sidebar: the deck of the current note with
 * its cards, and a study mode that shows one card at a time, checks
 * explanations with the chat's model and schedules the next review.
 */
export class FlashcardPanel {
  private study: StudyState | null = null;
  private child: Component | null = null;
  private abort: AbortController | null = null;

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

  /** Whether a study session is running. */
  isStudying(): boolean {
    return this.study !== null;
  }

  /** Renders the deck or the current study card. */
  render(): void {
    const path = this.host.notePath();
    if (this.study && this.study.path !== path) {
      this.stopStudy();
    }
    this.resetChild();
    this.el.empty();
    if (this.study) {
      this.renderStudy(this.study);
    } else {
      this.renderDeck(path);
    }
  }

  /**
   * Reacts to a changed deck. A running study session keeps its card; the
   * overview is redrawn.
   *
   * @param path - Note whose deck changed.
   */
  onDeckChanged(path: string): void {
    if (path !== this.host.notePath()) {
      return;
    }
    if (!this.study) {
      this.render();
    }
  }

  /** Ends a study session and cancels a running check, e.g. when the view closes. */
  destroy(): void {
    this.stopStudy();
    if (this.child) {
      this.host.component.removeChild(this.child);
      this.child = null;
    }
  }

  private resetChild(): void {
    if (this.child) {
      this.host.component.removeChild(this.child);
    }
    this.child = this.host.component.addChild(new Component());
  }

  private markdown(parent: HTMLElement, text: string, path: string, cls: string): HTMLElement {
    const body = parent.createDiv({ cls: `${cls} markdown-rendered` });
    if (this.child) {
      void renderSafeMarkdown(this.host.services.app, text, body, path, this.child);
    }
    return body;
  }

  // ---------------------------------------------------------------- deck

  private renderDeck(path: string | null): void {
    const root = this.el.createDiv({ cls: 'sa-cards' });
    if (!path) {
      root.createDiv({ cls: 'sa-list__empty', text: t('cards.noNote') });
      return;
    }
    const flashcards = this.host.services.flashcards;
    const deck = flashcards.deck(path);
    if (!deck || deck.cards.length === 0) {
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
      return;
    }

    const now = Date.now();
    const stats = flashcards.stats(path, now);
    const summary = root.createDiv({ cls: 'sa-cards__summary' });
    const tiles = summary.createDiv({ cls: 'sa-cards__stats' });
    const tile = (value: number, label: MessageKey, cls: string): void => {
      const el = tiles.createDiv({ cls: `sa-cards__stat ${cls}` });
      el.createDiv({ cls: 'sa-cards__stat-value', text: formatNumber(value) });
      el.createDiv({ cls: 'sa-cards__stat-label', text: t(label) });
    };
    tile(stats.due, 'cards.stat.due', stats.due > 0 ? 'is-due' : '');
    tile(stats.fresh, 'cards.stat.new', '');
    tile(stats.total, 'cards.stat.total', '');
    const actions = summary.createDiv({ cls: 'sa-cards__actions' });
    button(actions, { icon: 'graduation-cap', label: t('cards.study', { count: stats.due }), variant: 'primary', disabled: stats.due === 0 }, () => this.startStudy(path, false));
    button(actions, { icon: 'repeat', label: t('cards.practiceAll'), variant: 'secondary' }, () => this.startStudy(path, true));
    if (stats.due === 0) {
      const next = Math.min(...deck.cards.map((card) => card.review.due));
      summary.createDiv({ cls: 'sa-cards__hint', text: t('cards.nothingDue', { delay: formatDelay(next - now) }) });
    }

    const head = root.createDiv({ cls: 'sa-cards__head' });
    head.createDiv({ cls: 'sa-section__title', text: t('cards.list.title') });
    const headActions = head.createDiv({ cls: 'sa-cards__head-actions' });
    button(headActions, { icon: 'sparkles', label: t('cards.more'), ariaLabel: t('cards.moreAria'), variant: 'ghost', cls: 'sa-btn--small' }, () => this.host.askAgent(t('cards.prompt.more')));
    const menuButton = button(headActions, { icon: 'ellipsis', ariaLabel: t('cards.menu'), title: t('cards.menu'), variant: 'ghost', cls: 'sa-btn--small' }, (event) => this.openDeckMenu(path, event, menuButton));

    const list = root.createDiv({ cls: 'sa-list', attr: { role: 'list' } });
    for (const card of deck.cards) {
      this.renderCardRow(list, path, card, now);
    }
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
      this.markdown(body, card.front, path, 'sa-card-row__question');
      this.markdown(body, card.back, path, 'sa-card-row__answer');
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
        .setTitle(t('cards.reset'))
        .setIcon('rotate-ccw')
        .onClick(() => {
          new ConfirmModal(app, t('cards.reset.title'), t('cards.reset.text'), t('cards.reset.confirm'), () => flashcards.resetProgress(path)).open();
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

  private startStudy(path: string, all: boolean): void {
    const deck = this.host.services.flashcards.deck(path);
    if (!deck) {
      return;
    }
    const queue = studyQueue(deck, Date.now(), all);
    if (queue.length === 0) {
      return;
    }
    this.study = { path, queue, total: queue.length, ratings: { again: 0, hard: 0, good: 0, easy: 0 }, seen: new Set(), revealed: false, answer: '', check: { status: 'idle' } };
    this.render();
    this.el.scrollTop = 0;
  }

  private stopStudy(): void {
    this.abort?.abort();
    this.abort = null;
    this.study = null;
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

  private renderStudy(study: StudyState): void {
    const root = this.el.createDiv({ cls: 'sa-study' });
    const top = root.createDiv({ cls: 'sa-study__top' });
    button(top, { icon: 'arrow-left', label: t('cards.study.exit'), variant: 'ghost', cls: 'sa-btn--small' }, () => {
      this.stopStudy();
      this.render();
    });
    const done = Math.min(study.seen.size, study.total);
    top.createSpan({ cls: 'sa-study__count', text: t('cards.study.progress', { done: formatNumber(done), total: formatNumber(study.total) }) });
    const bar = root.createDiv({
      cls: 'sa-study__progress',
      attr: { role: 'progressbar', 'aria-label': t('cards.study.progressAria'), 'aria-valuemin': '0', 'aria-valuemax': String(study.total), 'aria-valuenow': String(done) },
    });
    bar.createDiv({ cls: 'sa-study__progress-fill' }).style.setProperty('--sa-progress', String(study.total > 0 ? done / study.total : 0));

    const card = this.currentCard(study);
    if (!card) {
      this.renderFinished(root, study);
      return;
    }
    const sheet = root.createDiv({ cls: 'sa-study__card' });
    const meta = sheet.createDiv({ cls: 'sa-study__meta' });
    badge(meta, t(card.kind === 'explain' ? 'cards.kind.explain' : 'cards.kind.basic'), card.kind === 'explain' ? 'agent' : 'neutral');
    if (card.source) {
      meta.createSpan({ cls: 'sa-study__source', text: card.source });
    }
    this.markdown(sheet, card.front, study.path, 'sa-study__front');

    if (card.kind === 'explain') {
      this.renderExplain(sheet, study, card);
    } else if (!study.revealed) {
      const show = button(sheet, { icon: 'eye', label: t('cards.study.show'), variant: 'primary', cls: 'sa-study__show' }, () => this.reveal());
      sheet.createDiv({ cls: 'sa-study__hint', text: t('cards.study.showHint') });
      window.setTimeout(() => show.focus(), 0);
    } else {
      sheet.createDiv({ cls: 'sa-study__divider' });
      this.markdown(sheet, card.back, study.path, 'sa-study__back');
    }

    if (study.revealed) {
      this.renderRatings(root, study, card);
    }
  }

  private renderExplain(sheet: HTMLElement, study: StudyState, card: Flashcard): void {
    const checking = study.check.status === 'checking';
    const input = sheet.createEl('textarea', { cls: 'sa-study__input', attr: { rows: '5', placeholder: t('cards.study.placeholder'), 'aria-label': t('cards.study.placeholder') } });
    input.value = study.answer;
    input.disabled = checking;
    const actions = sheet.createDiv({ cls: 'sa-study__actions' });
    const hasResult = study.check.status === 'done';
    const checkButton = button(
      actions,
      { icon: 'sparkles', label: hasResult ? t('cards.study.recheck') : t('cards.study.check'), variant: hasResult ? 'secondary' : 'primary', disabled: checking || study.answer.trim().length < 3 },
      () => void this.runCheck(card),
    );
    if (!study.revealed) {
      button(actions, { icon: 'eye', label: t('cards.study.reveal'), variant: 'ghost' }, () => this.reveal());
    }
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
    const profile = this.profileName();
    if (profile) {
      sheet.createDiv({ cls: 'sa-study__hint', text: t('cards.study.sent', { model: profile }) });
    }

    if (study.check.status === 'checking') {
      const status = sheet.createDiv({ cls: 'sa-typing', attr: { role: 'status' } });
      const dots = status.createSpan({ cls: 'sa-typing__dots', attr: { 'aria-hidden': 'true' } });
      dots.createSpan();
      dots.createSpan();
      dots.createSpan();
      status.createSpan({ text: t('cards.study.checking') });
    } else if (study.check.status === 'error') {
      const notice = sheet.createDiv({ cls: 'sa-notice sa-notice--error', attr: { role: 'alert' } });
      icon(notice, 'circle-alert', 'sa-notice__icon');
      notice.createSpan({ cls: 'sa-notice__text', text: t('cards.study.checkFailed', { detail: study.check.message }) });
    } else if (study.check.status === 'done') {
      this.renderFeedback(sheet, study.check.result);
    }

    if (study.revealed) {
      const details = sheet.createEl('details', { cls: 'sa-study__model' });
      // Open right away when the learner skipped the check; after a check the feedback comes first.
      details.open = study.check.status !== 'done';
      details.createEl('summary', { text: t('cards.study.modelAnswer') });
      this.markdown(details, card.back, study.path, 'sa-study__back');
      this.renderPoints(details, card.points);
    } else if (!checking && !Platform.isMobile) {
      // On phones focusing would pop up the keyboard on every card; there the learner taps the field.
      window.setTimeout(() => input.focus(), 0);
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

  private renderRatings(root: HTMLElement, study: StudyState, card: Flashcard): void {
    const suggested = study.check.status === 'done' ? suggestedRating(study.check.result.verdict) : null;
    const group = root.createDiv({ cls: 'sa-study__rate', attr: { role: 'group', 'aria-label': t('cards.rate.group') } });
    group.createDiv({ cls: 'sa-study__rate-title', text: t('cards.rate.group') });
    const row = group.createDiv({ cls: 'sa-study__rate-row' });
    const delays = previewDelays(card.review, Date.now());
    let focusTarget: HTMLButtonElement | null = null;
    for (const [index, rating] of RATINGS.entries()) {
      const label = t(RATING_LABELS[rating]);
      const delay = formatDelay(delays[rating]);
      const el = row.createEl('button', {
        cls: `sa-rate sa-rate--${rating}${rating === suggested ? ' is-suggested' : ''}`,
        attr: {
          type: 'button',
          'aria-label': rating === suggested ? `${t('cards.rate.aria', { label, delay })} (${t('cards.rate.suggested')})` : t('cards.rate.aria', { label, delay }),
          'aria-keyshortcuts': String(index + 1),
          title: rating === suggested ? `${t('cards.rate.suggested')} (${index + 1})` : String(index + 1),
        },
      });
      el.createSpan({ cls: 'sa-rate__label', text: label });
      el.createSpan({ cls: 'sa-rate__delay', text: delay });
      el.addEventListener('click', () => this.rate(rating));
      if (rating === (suggested ?? 'good')) {
        focusTarget = el;
      }
    }
    const target = focusTarget;
    if (target) {
      window.setTimeout(() => target.focus(), 0);
    }
  }

  private renderFinished(root: HTMLElement, study: StudyState): void {
    const empty = root.createDiv({ cls: 'sa-empty' });
    icon(empty.createDiv({ cls: 'sa-empty__art' }), 'party-popper', 'sa-empty__icon');
    empty.createDiv({ cls: 'sa-empty__title', text: t('cards.done.title') });
    empty.createDiv({ cls: 'sa-empty__text', text: t('cards.done.text', { count: formatNumber(study.seen.size), again: formatNumber(study.ratings.again) }) });
    const back = button(empty, { icon: 'layers', label: t('cards.done.back'), variant: 'primary' }, () => {
      this.stopStudy();
      this.render();
    });
    window.setTimeout(() => back.focus(), 0);
  }

  private reveal(): void {
    if (this.study && !this.study.revealed) {
      this.study.revealed = true;
      this.render();
    }
  }

  private rate(rating: Rating): void {
    const study = this.study;
    const card = study ? this.currentCard(study) : undefined;
    if (!study || !card) {
      return;
    }
    this.abort?.abort();
    this.abort = null;
    this.host.services.flashcards.rate(study.path, card.id, rating);
    study.ratings[rating]++;
    study.seen.add(card.id);
    study.queue.shift();
    if (rating === 'again') {
      // Forgotten cards come back at the end of this session.
      study.queue.push(card.id);
    }
    study.revealed = false;
    study.answer = '';
    study.check = { status: 'idle' };
    this.render();
    this.el.scrollTop = 0;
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
    this.render();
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
    if (this.study === study && study.queue[0] === card.id && this.abort === controller) {
      this.abort = null;
      study.check = next;
      study.revealed = study.revealed || next.status === 'done';
      this.render();
    }
  }

  private profileName(): string | null {
    const settings = this.host.services.settings();
    const session = this.host.session();
    const profile = settings.profiles.find((p) => p.id === session?.profileId) ?? settings.profiles.find((p) => p.id === settings.defaultProfileId) ?? settings.profiles[0];
    return profile?.name ?? null;
  }

  private onKey(event: KeyboardEvent): void {
    const study = this.study;
    if (!study || event.ctrlKey || event.metaKey || event.altKey) {
      return;
    }
    const target = event.target;
    if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
      return;
    }
    if (target instanceof HTMLButtonElement && (event.key === ' ' || event.key === 'Enter')) {
      // A focused button handles Space and Enter itself.
      return;
    }
    const card = this.currentCard(study);
    if (!card) {
      return;
    }
    if (!study.revealed && card.kind === 'basic' && (event.key === ' ' || event.key === 'Enter')) {
      event.preventDefault();
      this.reveal();
      return;
    }
    const index = ['1', '2', '3', '4'].indexOf(event.key);
    if (study.revealed && index >= 0) {
      event.preventDefault();
      this.rate(RATINGS[index]);
    }
  }
}
