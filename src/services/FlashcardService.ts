import { Events, normalizePath, type DataAdapter, type EventRef } from 'obsidian';
import type { ProviderResolution } from '../agent/AgentRunner';
import {
  addCards,
  buildCheckRequest,
  CHECK_SYSTEM_PROMPT,
  createDeck,
  deckStats,
  migrateDeck,
  nextReview,
  shouldPurge,
  parseCheck,
  type CardInput,
  type Deck,
  type DeckStats,
  type ExplanationCheck,
  type Flashcard,
  type Rating,
  type Verdict,
} from '../core/flashcards';
import { newId } from '../core/session';
import { t } from '../i18n';
import { LlmError, type StreamSink } from '../llm/types';
import type { Session } from '../types';

const SAVE_DELAY_MS = 800;

/** Keeps streaming on for the check (no timeouts on slow local models) without showing the JSON. */
const SILENT_SINK: StreamSink = { text: () => undefined, thinking: () => undefined, tool: () => undefined, research: () => undefined };

/**
 * Stores one flashcard deck per note as a JSON file in the plugin folder
 * (`.obsidian/plugins/<id>/flashcards/`), never in the note, and checks the
 * learner's explanations with the chat's model.
 *
 * Events:
 * - `changed` (path): a deck was created, changed or removed.
 */
export class FlashcardService extends Events {
  private readonly dir: string;
  private readonly decks = new Map<string, Deck>();
  /** Decks whose note was deleted, by deck id; kept for {@link ORPHAN_RETENTION_MS}. */
  private readonly orphans = new Map<string, Deck>();
  private readonly timers = new Map<string, number>();

  /**
   * @param adapter - The vault's data adapter.
   * @param pluginDir - The plugin's folder.
   * @param resolve - Picks the provider for a chat, or the default profile without one.
   */
  constructor(
    private readonly adapter: DataAdapter,
    pluginDir: string,
    private readonly resolve: (session: Session | null) => ProviderResolution,
  ) {
    super();
    this.dir = normalizePath(`${pluginDir}/flashcards`);
  }

  /**
   * Subscribes to deck changes.
   *
   * @param callback - Receives the note path.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onChanged(callback: (path: string) => void): EventRef {
    return this.on('changed', (...data: unknown[]) => callback(data[0] as string));
  }

  /** Loads all decks. Unreadable files are skipped and reported in the console. */
  async load(): Promise<void> {
    if (!(await this.adapter.exists(this.dir))) {
      return;
    }
    const listing = await this.adapter.list(this.dir);
    for (const file of listing.files) {
      if (!file.endsWith('.json')) {
        continue;
      }
      try {
        const deck = migrateDeck(JSON.parse(await this.adapter.read(file)));
        if (deck && deck.orphanedAt !== undefined) {
          this.orphans.set(deck.id, deck);
        } else if (deck) {
          this.decks.set(deck.path, deck);
        } else {
          console.warn(`[scoped-agent] Ignoring invalid flashcard file ${file}`);
        }
      } catch (error) {
        console.warn(`[scoped-agent] Could not read flashcard file ${file}`, error);
      }
    }
  }

  /**
   * Returns the deck of a note.
   *
   * @param path - Note path.
   * @returns The deck, or `null` if the note has none.
   */
  deck(path: string): Deck | null {
    return this.decks.get(path) ?? null;
  }

  /**
   * Finds a card.
   *
   * @param path - Note path.
   * @param id - Card id.
   * @returns The card, or `undefined`.
   */
  card(path: string, id: string): Flashcard | undefined {
    return this.decks.get(path)?.cards.find((card) => card.id === id);
  }

  /**
   * Counts the cards of a note.
   *
   * @param path - Note path.
   * @param now - Current time.
   * @returns Totals.
   */
  stats(path: string, now = Date.now()): DeckStats {
    return deckStats(this.deck(path), now);
  }

  /**
   * Adds cards to a note's deck, creating the deck if needed.
   *
   * @param path - Note path.
   * @param inputs - Cards from the agent.
   * @returns How many were added and skipped.
   */
  add(path: string, inputs: CardInput[]): { added: number; duplicates: number; overflow: number } {
    const now = Date.now();
    const deck = this.decks.get(path) ?? createDeck(newId('deck'), path, now);
    const result = addCards(deck, inputs, now, () => newId('card'));
    if (result.added.length > 0) {
      this.decks.set(path, deck);
      this.changed(deck);
    }
    return { added: result.added.length, duplicates: result.duplicates, overflow: result.overflow };
  }

  /**
   * Records a review.
   *
   * @param path - Note path.
   * @param id - Card id.
   * @param rating - How well the learner knew the card.
   */
  rate(path: string, id: string, rating: Rating): void {
    const deck = this.decks.get(path);
    const card = deck?.cards.find((c) => c.id === id);
    if (!deck || !card) {
      return;
    }
    card.review = nextReview(card.review, rating, Date.now());
    this.changed(deck);
  }

  /**
   * Remembers the verdict of the last explanation check.
   *
   * @param path - Note path.
   * @param id - Card id.
   * @param verdict - The verdict.
   */
  setVerdict(path: string, id: string, verdict: Verdict | null): void {
    const deck = this.decks.get(path);
    const card = deck?.cards.find((c) => c.id === id);
    if (deck && card && verdict) {
      card.lastVerdict = verdict;
      this.changed(deck);
    }
  }

  /**
   * Deletes one card.
   *
   * @param path - Note path.
   * @param id - Card id.
   */
  remove(path: string, id: string): void {
    const deck = this.decks.get(path);
    if (!deck) {
      return;
    }
    deck.cards = deck.cards.filter((card) => card.id !== id);
    if (deck.cards.length === 0) {
      void this.deleteDeck(path);
    } else {
      this.changed(deck);
    }
  }

  /**
   * Makes every card of a note new again.
   *
   * @param path - Note path.
   */
  resetProgress(path: string): void {
    const deck = this.decks.get(path);
    if (!deck) {
      return;
    }
    const now = Date.now();
    for (const card of deck.cards) {
      card.review = { due: now, interval: 0, ease: 2.5, reps: 0, lapses: 0, last: null };
      card.lastVerdict = null;
    }
    this.changed(deck);
  }

  /**
   * Deletes a note's deck and its file.
   *
   * @param path - Note path.
   */
  async deleteDeck(path: string): Promise<void> {
    const deck = this.decks.get(path);
    if (!deck) {
      return;
    }
    this.decks.delete(path);
    const timer = this.timers.get(deck.id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.timers.delete(deck.id);
    }
    this.trigger('changed', path);
    await this.removeFile(deck.id);
  }

  private async removeFile(id: string): Promise<void> {
    try {
      const file = this.fileFor(id);
      if (await this.adapter.exists(file)) {
        await this.adapter.remove(file);
      }
    } catch (error) {
      console.error('[scoped-agent] Could not delete a flashcard deck', error);
    }
  }

  /**
   * Keeps the deck of a deleted note aside instead of deleting it, so it
   * comes back if the note is restored (trash, sync).
   *
   * @param path - Path of the deleted note.
   */
  orphanDeck(path: string): void {
    const deck = this.decks.get(path);
    if (!deck) {
      return;
    }
    this.decks.delete(path);
    deck.orphanedAt = Date.now();
    this.orphans.set(deck.id, deck);
    this.trigger('changed', path);
    this.scheduleSave(deck);
  }

  /**
   * Gives a note that appeared again (restored, synced) the deck it had.
   *
   * @param path - Path of the created note.
   */
  adoptDeck(path: string): void {
    if (this.decks.has(path)) {
      return;
    }
    const orphan = [...this.orphans.values()].filter((deck) => deck.path === path).sort((a, b) => (b.orphanedAt ?? 0) - (a.orphanedAt ?? 0))[0];
    if (!orphan) {
      return;
    }
    this.orphans.delete(orphan.id);
    delete orphan.orphanedAt;
    this.decks.set(path, orphan);
    this.changed(orphan);
  }

  /**
   * Matches the decks with the notes in the vault (once the vault is loaded):
   * decks of missing notes are set aside, set-aside decks whose note exists
   * again are taken back, and decks of notes deleted more than
   * {@link ORPHAN_RETENTION_MS} ago are removed.
   *
   * @param noteExists - Tells whether a note exists.
   * @param now - Current time (ms).
   */
  async reconcile(noteExists: (path: string) => boolean, now = Date.now()): Promise<void> {
    for (const deck of [...this.decks.values()]) {
      if (!noteExists(deck.path)) {
        this.orphanDeck(deck.path);
      }
    }
    for (const deck of [...this.orphans.values()]) {
      if (noteExists(deck.path)) {
        this.adoptDeck(deck.path);
      } else if (shouldPurge(deck, now)) {
        this.orphans.delete(deck.id);
        await this.removeFile(deck.id);
      }
    }
  }

  /**
   * Moves a deck along with its note.
   *
   * @param oldPath - Previous note path.
   * @param newPath - New note path.
   */
  rename(oldPath: string, newPath: string): void {
    const deck = this.decks.get(oldPath);
    if (!deck) {
      return;
    }
    this.decks.delete(oldPath);
    deck.path = newPath;
    this.decks.set(newPath, deck);
    this.trigger('changed', oldPath);
    this.changed(deck);
  }

  /**
   * Checks the learner's explanation of an `explain` card with the model of
   * the given chat (or the default profile). Only the card and the
   * explanation are sent, not the note.
   *
   * @param session - The note's current chat, if any.
   * @param card - The card.
   * @param answer - The learner's explanation.
   * @param signal - Cancels the request.
   * @returns The structured feedback.
   * @throws {LlmError} With a user-facing message when no model is set up or the request fails.
   */
  async check(session: Session | null, card: Flashcard, answer: string, signal: AbortSignal): Promise<ExplanationCheck> {
    const resolution = this.resolve(session);
    if (!resolution.ok) {
      throw new LlmError(resolution.message);
    }
    const result = await resolution.provider.complete({
      system: CHECK_SYSTEM_PROMPT,
      history: [{ id: newId('m'), createdAt: Date.now(), role: 'user', text: buildCheckRequest(card, answer), context: '', embeddedPaths: [] }],
      tools: [],
      epoch: 0,
      handles: {},
      sink: SILENT_SINK,
      signal,
      effort: session?.effort ?? undefined,
    });
    if (!result.text.trim()) {
      throw new LlmError(t('llm.emptyResponse'));
    }
    return parseCheck(result.text);
  }

  /** Writes all pending decks, e.g. when the plugin unloads. */
  async flush(): Promise<void> {
    const ids = [...this.timers.keys()];
    await Promise.all(ids.map((id) => this.saveNow(id)));
  }

  private changed(deck: Deck): void {
    deck.updatedAt = Date.now();
    this.trigger('changed', deck.path);
    this.scheduleSave(deck);
  }

  private scheduleSave(deck: Deck): void {
    const existing = this.timers.get(deck.id);
    if (existing !== undefined) {
      window.clearTimeout(existing);
    }
    this.timers.set(
      deck.id,
      window.setTimeout(() => {
        void this.saveNow(deck.id);
      }, SAVE_DELAY_MS),
    );
  }

  private async saveNow(id: string): Promise<void> {
    const timer = this.timers.get(id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.timers.delete(id);
    }
    const deck = [...this.decks.values()].find((d) => d.id === id) ?? this.orphans.get(id);
    if (!deck) {
      return;
    }
    try {
      if (!(await this.adapter.exists(this.dir))) {
        await this.adapter.mkdir(this.dir);
      }
      await this.adapter.write(this.fileFor(id), JSON.stringify(deck));
    } catch (error) {
      console.error(`[scoped-agent] Could not save flashcard deck ${id}`, error);
    }
  }

  private fileFor(id: string): string {
    // Ids are generated by the plugin; strip anything unexpected anyway.
    return normalizePath(`${this.dir}/${id.replace(/[^a-zA-Z0-9-]/g, '')}.json`);
  }
}
