import { Component, Menu, Platform } from 'obsidian';
import {
  addToRound,
  answerCard,
  calendarDaysAgo,
  favoriteCards,
  pruneRound,
  startRound,
  studyCards,
  suggestedAnswer,
  type Deck,
  type ExplanationCheck,
  type FavoriteCard,
  type Flashcard,
  type FlashcardSet,
  type StudyRound,
  type StudyScope,
  type Verdict,
} from '../core/flashcards';
import { splitModelName } from '../core/models';
import { shorten } from '../core/text';
import { formatNumber, locale, t, tCount, type MessageKey } from '../i18n';
import { isAbortError, LlmError } from '../llm/types';
import type { PluginServices } from '../services/PluginServices';
import type { Session } from '../types';
import { badge, button, icon, windowOf } from './dom';
import { renderSafeMarkdown } from './messageViews';
import { ConfirmModal, TextInputModal } from './modals';

/** What the panel needs from the view that hosts it. */
export interface FlashcardPanelHost {
  /** Plugin services. */
  services: PluginServices;
  /** Owner of rendered Markdown children. */
  component: Component;
  /** The note whose study sets are shown. */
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
  /** Note whose sets are studied. */
  path: string;
  /** Set and filter of the round. */
  scope: StudyScope;
  /** Cards still to study and cards already known. */
  round: StudyRound;
  /** The finished round was recorded on the set. */
  recorded: boolean;
  /** The current card shows its answer side. */
  flipped: boolean;
  /** Draft explanation of the current explain card. */
  answer: string;
  /** Explanation check of the current card. */
  check: CheckState;
}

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

/** Key of the favorites' card list among the open lists (set ids start with `set-`). */
const FAVORITES_LIST = 'favorites';
let faceIds = 0;

/** Whether a pointer or key event started on something that handles it itself. */
function isInteractive(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('a, button, input, textarea, select, summary') !== null;
}

/**
 * The flashcards tab of the chat sidebar. It opens on an overview of the
 * note's study sets (and the cards marked as favorite); picking one starts a
 * round in the style of Quizlet: a click or tap flips the card, swiping it to
 * the right (mouse, touch or pen) checks it off for the round, swiping it to
 * the left sends it to the end of the queue, until every card is known. An
 * end screen offers another round or the way back. Explain cards take a
 * written explanation that the chat's model checks.
 */
export class FlashcardPanel {
  private study: StudyState | null = null;
  private studyChild: Component | null = null;
  private listChild: Component | null = null;
  private abort: AbortController | null = null;
  private progressEl: HTMLElement | null = null;
  private studyEl: HTMLElement | null = null;
  private cardEl: HTMLElement | null = null;
  private flipButton: HTMLButtonElement | null = null;
  /** "Show model answer" of explain cards, hidden once the answer side is up. */
  private revealButton: HTMLButtonElement | null = null;
  /** Card currently on screen; a different one enters with an animation. */
  private shownCardId: string | null = null;
  /** Sets whose cards are listed in the overview. */
  private readonly openSets = new Set<string>();
  /** Cards opened in those lists, so a redraw (e.g. after a star) keeps them open. */
  private readonly openCards = new Set<string>();
  /** Note the open card lists belong to. */
  private openSetsPath: string | null = null;
  /** A card is flying out; further answers wait for it. */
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

  /** Renders the overview of the current note's sets, or the running study round. */
  render(): void {
    const path = this.host.notePath();
    if (this.study && this.study.path !== path) {
      this.stopStudy();
    }
    if (this.openSetsPath !== path) {
      this.openSets.clear();
      this.openCards.clear();
      this.openSetsPath = path;
    }
    this.el.empty();
    this.progressEl = this.studyEl = this.cardEl = null;
    const root = this.el.createDiv({ cls: 'tephra-cards' });
    if (!path) {
      root.createDiv({ cls: 'tephra-list__empty', text: t('cards.noNote') });
      return;
    }
    const deck = this.host.services.flashcards.deck(path);
    if (!deck || deck.sets.length === 0) {
      this.stopStudy();
      this.renderEmptyDeck(root);
      return;
    }
    const studied = this.study?.scope.setId;
    if (studied && !deck.sets.some((set) => set.id === studied)) {
      // The studied set was deleted.
      this.stopStudy();
    }
    if (this.study) {
      this.renderStudy(root, this.study, deck);
    } else {
      this.renderOverview(root, path, deck);
    }
  }

  /**
   * Reacts to a changed deck. During a round the card on screen stays unless
   * it was deleted; new cards of the round's set join the end of the queue.
   *
   * @param path - Note whose deck changed.
   */
  onDeckChanged(path: string): void {
    if (path !== this.host.notePath()) {
      return;
    }
    const deck = this.host.services.flashcards.deck(path);
    const study = this.study;
    if (!deck || !study || !this.studyEl || (study.scope.setId !== null && !deck.sets.some((set) => set.id === study.scope.setId))) {
      this.render();
      return;
    }
    this.syncRound(study, deck);
    if ((this.currentCard(study)?.id ?? null) !== this.shownCardId) {
      this.renderStudyArea(false);
    } else {
      this.renderProgress();
    }
  }

  /** Ends a study round and cancels a running check, e.g. when the view closes. */
  destroy(): void {
    this.stopStudy();
    for (const child of [this.studyChild, this.listChild]) {
      if (child) {
        this.host.component.removeChild(child);
      }
    }
    this.studyChild = this.listChild = null;
  }

  // ------------------------------------------------------------- helpers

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

  // ------------------------------------------------------------ overview

  private renderEmptyDeck(root: HTMLElement): void {
    const empty = root.createDiv({ cls: 'tephra-empty' });
    icon(empty.createDiv({ cls: 'tephra-empty__art' }), 'layers', 'tephra-empty__icon');
    empty.createDiv({ cls: 'tephra-empty__title', text: t('cards.empty.title') });
    empty.createDiv({ cls: 'tephra-empty__text', text: t('cards.empty.text') });
    const prompts = empty.createDiv({ cls: 'tephra-empty__prompts' });
    // Short labels on the buttons; the full request goes into the message box.
    const chips: Array<{ label: MessageKey; prompt: MessageKey; icon: string }> = [
      { label: 'cards.chip.create', prompt: 'cards.prompt.create', icon: 'sparkles' },
      { label: 'cards.chip.explain', prompt: 'cards.prompt.explain', icon: 'message-square-quote' },
    ];
    for (const chip of chips) {
      const el = prompts.createEl('button', { cls: 'tephra-prompt-chip', attr: { type: 'button', title: t(chip.prompt) } });
      icon(el, chip.icon, 'tephra-prompt-chip__icon');
      el.createSpan({ text: t(chip.label) });
      el.addEventListener('click', () => this.host.askAgent(t(chip.prompt)));
    }
  }

  private renderOverview(root: HTMLElement, path: string, deck: Deck): void {
    const stats = this.host.services.flashcards.stats(path);
    const summary = root.createDiv({ cls: 'tephra-cards__summary' });
    summary.createDiv({ cls: 'tephra-cards__counts', text: `${tCount('cards.count.sets', stats.sets)} · ${tCount('cards.count.cards', stats.cards)}` });
    const actions = summary.createDiv({ cls: 'tephra-cards__head-actions' });
    button(actions, { icon: 'sparkles', label: t('cards.more'), ariaLabel: t('cards.moreAria'), variant: 'ghost', cls: 'tephra-btn--small' }, () => this.host.askAgent(t('cards.prompt.newSet')));
    const menuButton = button(actions, { icon: 'ellipsis', ariaLabel: t('cards.menu'), title: t('cards.menu'), variant: 'ghost', cls: 'tephra-btn--small' }, (event) =>
      this.openDeckMenu(path, event, menuButton),
    );

    this.listChild = this.freshChild(this.listChild);
    const list = root.createDiv({ cls: 'tephra-sets', attr: { role: 'list' } });
    const favorites = favoriteCards(deck);
    if (favorites.length > 0) {
      this.renderFavoritesCard(list, path, favorites);
    }
    for (const set of deck.sets) {
      this.renderSetCard(list, path, set);
    }
  }

  /**
   * Frame shared by the cards of the overview: the upper part starts a round,
   * the footer below holds the same controls in the same place on every card.
   */
  private setFrame(list: HTMLElement, frame: { title: string; stats: string; icon: string; studyLabel: string; favorites?: boolean; onStudy: () => void }): HTMLElement {
    const row = list.createDiv({ cls: `tephra-set${frame.favorites ? ' tephra-set--favorites' : ''}`, attr: { role: 'listitem' } });
    const main = row.createEl('button', { cls: 'tephra-set__main', attr: { type: 'button', 'aria-label': frame.studyLabel, title: frame.studyLabel } });
    icon(main.createSpan({ cls: 'tephra-set__tile' }), frame.icon);
    const text = main.createSpan({ cls: 'tephra-set__text' });
    text.createSpan({ cls: 'tephra-set__title', text: frame.title });
    text.createSpan({ cls: 'tephra-set__stats', text: frame.stats });
    icon(main.createSpan({ cls: 'tephra-set__go' }), 'play');
    main.addEventListener('click', frame.onStudy);
    return row;
  }

  private renderSetCard(list: HTMLElement, path: string, set: FlashcardSet): void {
    const favorites = set.cards.filter((card) => card.favorite).length;
    const stats = [tCount('cards.count.cards', set.cards.length)];
    if (favorites > 0) {
      stats.push(tCount('cards.count.favorites', favorites));
    }
    const row = this.setFrame(list, {
      title: set.title,
      stats: stats.join(' · '),
      icon: 'layers',
      studyLabel: t('cards.set.study', { set: set.title }),
      onStudy: () => this.startStudy(path, { setId: set.id, favoritesOnly: false }),
    });
    const footer = row.createDiv({ cls: 'tephra-set__footer' });
    const when = footer.createDiv({ cls: 'tephra-set__when' });
    icon(when, 'history');
    when.createSpan({ text: this.studiedText(set.studiedAt) });
    const actions = footer.createDiv({ cls: 'tephra-set__actions' });
    if (favorites > 0) {
      const label = t('cards.set.favoritesOnly', { set: set.title });
      // Only the star, so the footer stays one line in a narrow sidebar; the tooltip and the label say what it does.
      button(actions, { icon: 'star', ariaLabel: label, title: label, variant: 'ghost', cls: 'tephra-btn--small tephra-set__favorites' }, () =>
        this.startStudy(path, { setId: set.id, favoritesOnly: true }),
      );
    }
    this.cardsToggle(actions, set.id, t('cards.set.showCards', { set: set.title }));
    const menuLabel = t('cards.set.menu', { set: set.title });
    const menuButton = button(actions, { icon: 'ellipsis', ariaLabel: menuLabel, title: menuLabel, variant: 'ghost', cls: 'tephra-btn--small' }, (event) =>
      this.openSetMenu(path, set, event, menuButton),
    );
    if (this.openSets.has(set.id)) {
      const cards = row.createDiv({ cls: 'tephra-set__cards', attr: { role: 'list' } });
      for (const card of set.cards) {
        this.renderCardRow(cards, path, card);
      }
    }
  }

  private renderFavoritesCard(list: HTMLElement, path: string, favorites: FavoriteCard[]): void {
    const sets = new Set(favorites.map((favorite) => favorite.set.id)).size;
    const title = t('cards.favorites.title');
    const row = this.setFrame(list, {
      title,
      stats: `${tCount('cards.count.cards', favorites.length)} ${tCount('cards.favorites.from', sets)}`,
      icon: 'star',
      studyLabel: t('cards.set.study', { set: title }),
      favorites: true,
      onStudy: () => this.startStudy(path, { setId: null, favoritesOnly: true }),
    });
    const footer = row.createDiv({ cls: 'tephra-set__footer' });
    const actions = footer.createDiv({ cls: 'tephra-set__actions' });
    this.cardsToggle(actions, FAVORITES_LIST, t('cards.favorites.showCards'));
    if (this.openSets.has(FAVORITES_LIST)) {
      const cards = row.createDiv({ cls: 'tephra-set__cards', attr: { role: 'list' } });
      for (const favorite of favorites) {
        // The same card can be open here and in its set: both rows share the open state.
        this.renderCardRow(cards, path, favorite.card, favorite.set.title);
      }
    }
  }

  /** "Cards" button that shows or hides the card list below a card of the overview. */
  private cardsToggle(parent: HTMLElement, id: string, label: string): void {
    const open = this.openSets.has(id);
    const toggle = button(parent, { label: t('cards.set.cardsToggle'), ariaLabel: label, title: label, variant: 'ghost', cls: `tephra-btn--small tephra-set__toggle${open ? ' is-open' : ''}` }, () => {
      if (this.openSets.has(id)) {
        this.openSets.delete(id);
      } else {
        this.openSets.add(id);
      }
      this.render();
    });
    icon(toggle, 'chevron-down', 'tephra-set__chevron');
    toggle.setAttr('aria-expanded', String(open));
  }

  /** When a set was last studied: relative for the past week ("yesterday"), as a date before that. */
  private studiedText(studiedAt: number | null): string {
    if (!studiedAt) {
      return t('cards.set.never');
    }
    const days = calendarDaysAgo(studiedAt, Date.now());
    if (days >= 0 && days < 7) {
      return t('cards.set.studiedRelative', { when: new Intl.RelativeTimeFormat(locale(), { numeric: 'auto' }).format(-days, 'day') });
    }
    const date = new Date(studiedAt);
    // Within the current year the day and month are enough ("6 Dec"), which keeps the footer on one line.
    const format: Intl.DateTimeFormatOptions = date.getFullYear() === new Date().getFullYear() ? { day: 'numeric', month: 'short' } : { dateStyle: 'medium' };
    return t('cards.set.studiedOn', { date: date.toLocaleDateString(locale(), format) });
  }

  /**
   * One card in a card list of the overview.
   *
   * @param setTitle - Title of the card's set, shown in lists that mix sets.
   */
  private renderCardRow(list: HTMLElement, path: string, card: Flashcard, setTitle?: string): void {
    const row = list.createDiv({ cls: 'tephra-card-row', attr: { role: 'listitem' } });
    const item = row.createEl('details', { cls: 'tephra-card-row__details' });
    const summary = item.createEl('summary', { cls: 'tephra-card-row__summary' });
    icon(summary, card.kind === 'explain' ? 'message-square-quote' : 'circle-help', 'tephra-card-row__icon');
    const main = summary.createDiv({ cls: 'tephra-card-row__main' });
    main.createDiv({ cls: 'tephra-card-row__front', text: shorten(card.front, 160) });
    const meta = main.createDiv({ cls: 'tephra-card-row__meta' });
    meta.createSpan({ text: t(card.kind === 'explain' ? 'cards.kind.explain' : 'cards.kind.basic') });
    if (card.lastVerdict) {
      badge(meta, t(VERDICT_LABELS[card.lastVerdict]), VERDICT_BADGES[card.lastVerdict]);
    }
    if (setTitle) {
      const set = meta.createSpan({ cls: 'tephra-card-row__set', attr: { title: setTitle } });
      icon(set, 'layers');
      set.createSpan({ cls: 'tephra-card-row__set-name', text: setTitle });
    }
    // Outside the summary, so pressing it does not open the row.
    this.favoriteButton(row, path, card, 'tephra-card-row__star');

    // The answer is rendered only when the row is opened, so a long set stays cheap.
    let rendered = false;
    item.addEventListener('toggle', () => {
      if (item.open) {
        this.openCards.add(card.id);
      } else {
        this.openCards.delete(card.id);
      }
      if (!item.open || rendered) {
        return;
      }
      rendered = true;
      const body = item.createDiv({ cls: 'tephra-card-row__body' });
      this.markdown(body, card.front, path, 'tephra-card-row__question', this.listChild);
      this.markdown(body, card.back, path, 'tephra-card-row__answer', this.listChild);
      this.renderPoints(body, card.points);
      const footer = body.createDiv({ cls: 'tephra-card-row__footer' });
      if (card.source) {
        footer.createSpan({ cls: 'tephra-card-row__source', text: t('cards.source', { source: card.source }) });
      }
      button(footer, { icon: 'trash-2', ariaLabel: t('cards.delete'), title: t('cards.delete'), variant: 'ghost', cls: 'tephra-btn--small' }, () => {
        this.host.services.flashcards.remove(path, card.id);
      });
    });
    if (this.openCards.has(card.id)) {
      item.open = true;
    }
  }

  /** Star that marks a card as favorite; its state is announced, not only shown by the filled icon. */
  private favoriteButton(parent: HTMLElement, path: string, card: Flashcard, cls: string): HTMLButtonElement {
    const label = t(card.favorite ? 'cards.favorite.remove' : 'cards.favorite.add');
    const star = button(parent, { icon: 'star', ariaLabel: label, title: label, variant: 'ghost', cls: `tephra-btn--small tephra-star ${cls}${card.favorite ? ' is-active' : ''}` }, (event) => {
      event.stopPropagation();
      const now = this.host.services.flashcards.toggleFavorite(path, card.id);
      if (now !== null) {
        // During a round the card stays on screen, so the star updates in place.
        const next = t(now ? 'cards.favorite.remove' : 'cards.favorite.add');
        star.toggleClass('is-active', now);
        star.setAttr('aria-pressed', String(now));
        star.setAttr('aria-label', next);
        star.setAttr('title', next);
      }
    });
    star.setAttr('aria-pressed', String(card.favorite));
    return star;
  }

  private renderPoints(parent: HTMLElement, points: string[]): void {
    if (points.length === 0) {
      return;
    }
    const box = parent.createDiv({ cls: 'tephra-card-points' });
    box.createDiv({ cls: 'tephra-card-points__title', text: t('cards.keyPoints') });
    const list = box.createEl('ul');
    for (const point of points) {
      list.createEl('li', { text: point });
    }
  }

  private openDeckMenu(path: string, event: MouseEvent, anchor: HTMLElement): void {
    const flashcards = this.host.services.flashcards;
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(t('cards.deleteAll'))
        .setIcon('trash-2')
        .setWarning(true)
        .onClick(() => {
          const count = flashcards.stats(path).cards;
          new ConfirmModal(this.host.services.app, t('cards.deleteAll.title'), tCount('cards.deleteAll.text', count), t('cards.deleteAll.confirm'), () => {
            void flashcards.deleteDeck(path);
          }).open();
        }),
    );
    this.showMenu(menu, event, anchor);
  }

  private openSetMenu(path: string, set: FlashcardSet, event: MouseEvent, anchor: HTMLElement): void {
    const flashcards = this.host.services.flashcards;
    const app = this.host.services.app;
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle(t('cards.set.extend'))
        .setIcon('sparkles')
        .onClick(() => this.host.askAgent(t('cards.prompt.extend', { set: set.title }))),
    );
    menu.addItem((item) =>
      item
        .setTitle(t('cards.set.rename'))
        .setIcon('pencil')
        .onClick(() => {
          new TextInputModal(app, t('cards.set.rename.title'), set.title, t('cards.set.rename'), (title) => flashcards.renameSet(path, set.id, title)).open();
        }),
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle(t('cards.set.delete'))
        .setIcon('trash-2')
        .setWarning(true)
        .onClick(() => {
          new ConfirmModal(app, t('cards.set.delete.title'), tCount('cards.set.delete.text', set.cards.length, { set: set.title }), t('cards.deleteAll.confirm'), () => {
            flashcards.deleteSet(path, set.id);
          }).open();
        }),
    );
    this.showMenu(menu, event, anchor);
  }

  private showMenu(menu: Menu, event: MouseEvent, anchor: HTMLElement): void {
    if (event.detail > 0) {
      menu.showAtMouseEvent(event);
    } else {
      const rect = anchor.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
    }
  }

  // --------------------------------------------------------------- study

  /** Starts a round over the cards of a set (or of all favorites). */
  private startStudy(path: string, scope: StudyScope): void {
    this.stopStudy();
    const deck = this.host.services.flashcards.deck(path);
    this.study = {
      path,
      scope,
      round: startRound(deck ? studyCards(deck, scope) : []),
      recorded: false,
      flipped: false,
      answer: '',
      check: { status: 'idle' },
    };
    this.render();
    if (!Platform.isMobile) {
      window.setTimeout(() => this.cardEl?.focus({ preventScroll: true }), 0);
    }
  }

  private stopStudy(): void {
    this.abort?.abort();
    this.abort = null;
    this.study = null;
    this.shownCardId = null;
    this.leaving = false;
  }

  private backToOverview(): void {
    this.stopStudy();
    this.render();
  }

  /** Drops deleted cards from the round and adds cards that joined its set while it is running. */
  private syncRound(study: StudyState, deck: Deck): void {
    pruneRound(study.round, (id) => this.host.services.flashcards.card(study.path, id) !== undefined);
    if (study.round.queue.length > 0) {
      addToRound(study.round, studyCards(deck, study.scope));
    }
  }

  private scopeTitle(study: StudyState): string {
    if (study.scope.setId === null) {
      return t('cards.favorites.title');
    }
    return this.host.services.flashcards.set(study.path, study.scope.setId)?.title ?? '';
  }

  private renderStudy(root: HTMLElement, study: StudyState, deck: Deck): void {
    const bar = root.createDiv({ cls: 'tephra-study__bar' });
    button(bar, { icon: 'arrow-left', label: t('cards.study.back'), ariaLabel: t('cards.study.backAria'), variant: 'ghost', cls: 'tephra-btn--small' }, () => this.backToOverview());
    const title = bar.createDiv({ cls: 'tephra-study__title' });
    title.createSpan({ cls: 'tephra-study__set', text: this.scopeTitle(study) });
    if (study.scope.favoritesOnly && study.scope.setId !== null) {
      badge(title, t('cards.study.favoritesOnly'), 'neutral');
    }
    this.syncRound(study, deck);
    this.progressEl = root.createDiv({ cls: 'tephra-study__progress-row' });
    this.studyEl = root.createDiv({ cls: 'tephra-study' });
    this.renderStudyArea(false);
  }

  private currentCard(study: StudyState): Flashcard | undefined {
    // Cards deleted while studying are skipped.
    while (study.round.queue.length > 0) {
      const card = this.host.services.flashcards.card(study.path, study.round.queue[0]);
      if (card) {
        return card;
      }
      study.round.queue.shift();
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
    if (!study) {
      return;
    }
    const known = study.round.known.length;
    const total = known + study.round.queue.length;
    if (total === 0) {
      return;
    }
    const top = el.createDiv({ cls: 'tephra-study__top' });
    top.createSpan({ cls: 'tephra-study__count', text: t('cards.study.progress', { known: formatNumber(known), total: formatNumber(total) }) });
    const bar = el.createDiv({
      cls: 'tephra-study__progress',
      attr: { role: 'progressbar', 'aria-label': t('cards.study.progressAria'), 'aria-valuemin': '0', 'aria-valuemax': String(total), 'aria-valuenow': String(known) },
    });
    bar.createDiv({ cls: 'tephra-study__progress-fill' }).setCssProps({ '--tephra-progress': String(known / total) });
  }

  /**
   * Draws the current card, or the end screen once every card is known.
   *
   * @param focus - Move the keyboard focus to the new card (after an answer).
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
    const card = this.currentCard(study);
    this.renderProgress();
    if (!card) {
      this.shownCardId = null;
      this.renderFinished(el, study);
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

    const stage = el.createDiv({ cls: 'tephra-flip' });
    const cardEl = stage.createDiv({ cls: `tephra-flip__card${study.flipped ? ' is-flipped' : ''}${entering ? ' is-entering' : ''}`, attr: { role: 'button', tabindex: '0' } });
    cardEl.addEventListener('animationend', () => cardEl.removeClass('is-entering'));
    const inner = cardEl.createDiv({ cls: 'tephra-flip__inner' });

    const frontId = `tephra-card-face-${++faceIds}`;
    const front = inner.createDiv({ cls: 'tephra-flip__face tephra-flip__face--front', attr: { id: frontId } });
    const frontMeta = front.createDiv({ cls: 'tephra-flip__meta' });
    badge(frontMeta, t(card.kind === 'explain' ? 'cards.kind.explain' : 'cards.kind.basic'), card.kind === 'explain' ? 'agent' : 'neutral');
    this.favoriteButton(frontMeta, study.path, card, 'tephra-flip__star');
    this.markdown(front, card.front, study.path, 'tephra-flip__body tephra-flip__question', this.studyChild);
    const hint = front.createDiv({ cls: 'tephra-flip__hint' });
    icon(hint, card.kind === 'explain' ? 'pencil-line' : 'pointer');
    hint.createSpan({ text: t(card.kind === 'explain' ? 'cards.flip.hintExplain' : 'cards.flip.hint') });

    const backId = `tephra-card-face-${++faceIds}`;
    const back = inner.createDiv({ cls: 'tephra-flip__face tephra-flip__face--back', attr: { id: backId } });
    const backMeta = back.createDiv({ cls: 'tephra-flip__meta' });
    backMeta.createSpan({ cls: 'tephra-flip__side', text: t('cards.side.answer') });
    if (card.source) {
      backMeta.createSpan({ cls: 'tephra-flip__source', text: card.source });
    }
    const backBody = back.createDiv({ cls: 'tephra-flip__body' });
    this.markdown(backBody, card.back, study.path, 'tephra-flip__answer', this.studyChild);
    this.renderPoints(backBody, card.points);

    // Stamps that fade in while the card is dragged to either side.
    for (const swipe of ['known', 'unknown'] as const) {
      const stamp = cardEl.createDiv({ cls: `tephra-flip__verdict tephra-flip__verdict--${swipe}`, attr: { 'aria-hidden': 'true' } });
      const label = stamp.createDiv({ cls: 'tephra-flip__verdict-label' });
      icon(label, swipe === 'known' ? 'check' : 'x');
      label.createSpan({ text: t(swipe === 'known' ? 'cards.swipe.known' : 'cards.swipe.unknown') });
    }
    this.cardEl = cardEl;
    this.wireSwipe(cardEl);

    if (card.kind === 'explain') {
      this.renderExplain(el, study, card, focus);
    }
    this.renderSwipeActions(el, study);
    el.createDiv({ cls: 'tephra-study__hint', text: Platform.isMobile ? t('cards.swipe.hint') : `${t('cards.swipe.hint')} ${t('cards.swipe.keys')}` });
    this.syncFlip();
    if (focus && card.kind === 'basic' && !Platform.isMobile) {
      cardEl.focus({ preventScroll: true });
    }
  }

  /** End of a round: every card is known. */
  private renderFinished(el: HTMLElement, study: StudyState): void {
    const box = el.createDiv({ cls: 'tephra-study__caught-up' });
    const total = study.round.known.length;
    if (total === 0) {
      box.createDiv({ cls: 'tephra-empty__text', text: t('cards.study.empty') });
      button(box, { icon: 'arrow-left', label: t('cards.done.overview'), variant: 'secondary' }, () => this.backToOverview());
      return;
    }
    icon(box.createDiv({ cls: 'tephra-empty__art' }), 'party-popper', 'tephra-empty__icon');
    box.createDiv({ cls: 'tephra-empty__title', text: t('cards.done.title') });
    box.createDiv({
      cls: 'tephra-empty__text',
      text: study.round.misses === 0 ? tCount('cards.done.perfect', total) : `${tCount('cards.done.text', total)} ${tCount('cards.done.repeats', study.round.misses)}`,
    });
    const actions = box.createDiv({ cls: 'tephra-study__done-actions' });
    const again = button(actions, { icon: 'repeat', label: t('cards.done.again'), variant: 'primary' }, () => this.startStudy(study.path, study.scope));
    button(actions, { icon: 'layout-list', label: t('cards.done.overview'), variant: 'secondary' }, () => this.backToOverview());
    if (!Platform.isMobile) {
      window.setTimeout(() => again.focus({ preventScroll: true }), 0);
    }
    if (!study.recorded) {
      study.recorded = true;
      // Saved after drawing: the change event redraws this screen, which then finds the round recorded.
      this.host.services.flashcards.markStudied(study.path, study.scope.setId);
    }
  }

  private renderExplain(el: HTMLElement, study: StudyState, card: Flashcard, focus: boolean): void {
    const box = el.createDiv({ cls: 'tephra-study__explain' });
    const checking = study.check.status === 'checking';
    const input = box.createEl('textarea', { cls: 'tephra-study__input', attr: { rows: '4', placeholder: t('cards.study.placeholder'), 'aria-label': t('cards.study.placeholder') } });
    input.value = study.answer;
    input.disabled = checking;
    const actions = box.createDiv({ cls: 'tephra-study__actions' });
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
      box.createDiv({ cls: 'tephra-study__hint', text: t('cards.study.sent', { model }) });
    }

    if (study.check.status === 'checking') {
      const status = box.createDiv({ cls: 'tephra-typing', attr: { role: 'status' } });
      const dots = status.createSpan({ cls: 'tephra-typing__dots', attr: { 'aria-hidden': 'true' } });
      dots.createSpan();
      dots.createSpan();
      dots.createSpan();
      status.createSpan({ text: t('cards.study.checking') });
    } else if (study.check.status === 'error') {
      const notice = box.createDiv({ cls: 'tephra-notice tephra-notice--error', attr: { role: 'alert' } });
      icon(notice, 'circle-alert', 'tephra-notice__icon');
      notice.createSpan({ cls: 'tephra-notice__text', text: t('cards.study.checkFailed', { detail: study.check.message }) });
    } else if (study.check.status === 'done') {
      this.renderFeedback(box, study.check.result);
    }
    // On phones focusing would pop up the keyboard on every card; there the learner taps the field.
    if (focus && !checking && !hasResult && !Platform.isMobile) {
      window.setTimeout(() => input.focus({ preventScroll: true }), 0);
    }
  }

  private renderFeedback(parent: HTMLElement, result: ExplanationCheck): void {
    const box = parent.createDiv({ cls: `tephra-feedback${result.verdict ? ` tephra-feedback--${result.verdict}` : ''}`, attr: { role: 'status' } });
    if (result.verdict) {
      const head = box.createDiv({ cls: 'tephra-feedback__head' });
      icon(head, result.verdict === 'correct' ? 'circle-check' : result.verdict === 'partial' ? 'circle-dot' : 'circle-x', 'tephra-feedback__icon');
      head.createSpan({ cls: 'tephra-feedback__verdict', text: t(VERDICT_LABELS[result.verdict]) });
    }
    if (result.summary) {
      box.createDiv({ cls: 'tephra-feedback__summary', text: result.summary });
    }
    const section = (items: string[], title: MessageKey, iconName: string): void => {
      if (items.length === 0) {
        return;
      }
      const group = box.createDiv({ cls: 'tephra-feedback__group' });
      const label = group.createDiv({ cls: 'tephra-feedback__title' });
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
      const group = box.createDiv({ cls: 'tephra-feedback__group' });
      const label = group.createDiv({ cls: 'tephra-feedback__title' });
      icon(label, 'lightbulb');
      label.createSpan({ text: t('cards.study.tip') });
      group.createDiv({ cls: 'tephra-feedback__tip', text: result.tip });
    }
  }

  /** "Still learning", flip and "Know it" under the card, for clicks, keyboards and screen readers. */
  private renderSwipeActions(el: HTMLElement, study: StudyState): void {
    const suggested = study.check.status === 'done' ? suggestedAnswer(study.check.result.verdict) : null;
    const row = el.createDiv({ cls: 'tephra-swipe-actions', attr: { role: 'group', 'aria-label': t('cards.swipe.group') } });
    const make = (swipe: Swipe): void => {
      const isSuggested = suggested === swipe;
      const aria = t(swipe === 'known' ? 'cards.swipe.knownAria' : 'cards.swipe.unknownAria');
      const attr: Record<string, string> = { type: 'button', 'aria-label': isSuggested ? `${aria} (${t('cards.rate.suggested')})` : aria, 'aria-keyshortcuts': swipe === 'known' ? 'ArrowRight' : 'ArrowLeft' };
      if (isSuggested) {
        attr.title = t('cards.rate.suggested');
      }
      const el = row.createEl('button', { cls: `tephra-swipe-btn tephra-swipe-btn--${swipe}${isSuggested ? ' is-suggested' : ''}`, attr });
      const label = el.createSpan({ cls: 'tephra-swipe-btn__label' });
      icon(label, swipe === 'known' ? 'check' : 'x');
      label.createSpan({ text: t(swipe === 'known' ? 'cards.swipe.known' : 'cards.swipe.unknown') });
      el.createSpan({ cls: 'tephra-swipe-btn__hint', text: t(swipe === 'known' ? 'cards.swipe.knownHint' : 'cards.swipe.unknownHint') });
      el.addEventListener('click', () => this.fling(swipe));
    };
    make('unknown');
    this.flipButton = button(row, { icon: 'refresh-cw', ariaLabel: t('cards.flip'), title: t('cards.flip'), variant: 'secondary', cls: 'tephra-swipe-flip' }, () => this.flip());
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
    const front = cardEl.querySelector<HTMLElement>('.tephra-flip__face--front');
    const back = cardEl.querySelector<HTMLElement>('.tephra-flip__face--back');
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
      '--tephra-drag-x': `${dx}px`,
      '--tephra-drag-ratio': String(dx / width),
      '--tephra-swipe-known': String(stamp ? Number(stamp === 'known') : Math.max(0, progress)),
      '--tephra-swipe-unknown': String(stamp ? Number(stamp === 'unknown') : Math.max(0, -progress)),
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
      this.answer(study, card.id, swipe);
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
      this.answer(study, card.id, swipe);
    };
    cardEl.addEventListener('transitionend', (event) => {
      if (event.target === cardEl && event.propertyName === 'transform') {
        finish();
      }
    });
    window.setTimeout(finish, FLY_FALLBACK_MS);
  }

  private answer(study: StudyState, cardId: string, swipe: Swipe): void {
    // The learner may have left the round or the card may be gone by the time the animation ends.
    if (this.study !== study || study.round.queue[0] !== cardId) {
      return;
    }
    this.abort?.abort();
    this.abort = null;
    const active = this.el.doc.activeElement;
    const hadFocus = active === this.el.doc.body || (active instanceof windowOf(this.el).HTMLElement && this.el.contains(active));
    // Known cards are done for this round; the others come back at the end of the queue.
    answerCard(study.round, cardId, swipe === 'known');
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
      console.warn('[tephra] Explanation check failed', error);
      next = { status: 'error', message: error instanceof LlmError ? error.message : String(error) };
    }
    // Only show the result if the learner is still on this card.
    if (this.study !== study || study.round.queue[0] !== card.id || this.abort !== controller) {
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
    const win = windowOf(this.el);
    if (!(target instanceof win.HTMLElement) || !this.el.contains(target) || target.closest('textarea, input, select, a, summary')) {
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.backToOverview();
      return;
    }
    // Only keys pressed on the card or its buttons.
    if (!this.studyEl?.contains(target)) {
      return;
    }
    if (event.key === ' ' || event.key === 'Enter') {
      if (target.matches('button')) {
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
