import { Events, normalizePath, type DataAdapter, type EventRef } from 'obsidian';
import type { ProviderResolution } from '../agent/AgentRunner';
import {
  addCards,
  buildCheckRequest,
  CHECK_SYSTEM_PROMPT,
  cleanSetTitle,
  createDeck,
  createSet,
  deckStats,
  findCard,
  migrateDeck,
  shouldPurge,
  parseCheck,
  type CardInput,
  type Deck,
  type DeckStats,
  type ExplanationCheck,
  type Flashcard,
  type FlashcardSet,
  type Verdict,
} from '../core/flashcards';
import { newId } from '../core/session';
import { t } from '../i18n';
import { LlmError, type StreamSink } from '../llm/types';
import type { Session } from '../types';

const SAVE_DELAY_MS = 800;

/** Outcome of {@link FlashcardService.add}. */
export type AddCardsResult =
  | { ok: true; set: FlashcardSet; created: boolean; added: number; duplicates: number; overflow: number }
  | { ok: false; reason: 'unknown-set' | 'missing-title' | 'too-many-sets' };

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
        const raw = JSON.parse(await this.adapter.read(file)) as unknown;
        const deck = migrateDeck(raw);
        if (deck && (raw as { schema?: unknown }).schema !== deck.schema) {
          // Written again in the current format, so older files are converted once.
          this.scheduleSave(deck);
        }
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
   * Returns one set of a note.
   *
   * @param path - Note path.
   * @param setId - Set id.
   * @returns The set, or `undefined`.
   */
  set(path: string, setId: string): FlashcardSet | undefined {
    return this.decks.get(path)?.sets.find((set) => set.id === setId);
  }

  /**
   * Finds a card.
   *
   * @param path - Note path.
   * @param id - Card id.
   * @returns The card, or `undefined`.
   */
  card(path: string, id: string): Flashcard | undefined {
    const deck = this.decks.get(path);
    return deck ? findCard(deck, id)?.card : undefined;
  }

  /**
   * Counts the sets and cards of a note.
   *
   * @param path - Note path.
   * @returns Totals.
   */
  stats(path: string): DeckStats {
    return deckStats(this.deck(path));
  }

  /**
   * Adds cards to an existing set of a note, or to a new set.
   *
   * @param path - Note path.
   * @param target - `setId` of the set to extend, or `title` of a new set.
   * @param inputs - Cards from the agent.
   * @returns The set and how many cards were added and skipped, or why nothing was added.
   */
  add(path: string, target: { setId?: string; title?: string }, inputs: CardInput[]): AddCardsResult {
    const now = Date.now();
    const deck = this.decks.get(path) ?? createDeck(newId('deck'), path, now);
    let set: FlashcardSet | null | undefined;
    let created = false;
    if (target.setId) {
      set = deck.sets.find((candidate) => candidate.id === target.setId);
      if (!set) {
        return { ok: false, reason: 'unknown-set' };
      }
    } else {
      const title = cleanSetTitle(target.title);
      if (!title) {
        return { ok: false, reason: 'missing-title' };
      }
      set = createSet(deck, newId('set'), title, now);
      if (!set) {
        return { ok: false, reason: 'too-many-sets' };
      }
      created = true;
    }
    const result = addCards(set, inputs, now, () => newId('card'));
    if (result.added.length === 0 && created) {
      // Nothing to show for: do not keep an empty set.
      deck.sets = deck.sets.filter((candidate) => candidate !== set);
    }
    if (result.added.length > 0) {
      deck.updatedAt = now;
      this.decks.set(path, deck);
      this.changed(deck);
    }
    return { ok: true, set, created: created && result.added.length > 0, added: result.added.length, duplicates: result.duplicates, overflow: result.overflow };
  }

  /**
   * Marks a card as favorite or removes the mark.
   *
   * @param path - Note path.
   * @param id - Card id.
   * @returns The new state, or `null` if the card does not exist.
   */
  toggleFavorite(path: string, id: string): boolean | null {
    const deck = this.decks.get(path);
    const found = deck ? findCard(deck, id) : null;
    if (!deck || !found) {
      return null;
    }
    found.card.favorite = !found.card.favorite;
    this.changed(deck);
    return found.card.favorite;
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
    const found = deck ? findCard(deck, id) : null;
    if (deck && found && verdict) {
      found.card.lastVerdict = verdict;
      this.changed(deck);
    }
  }

  /**
   * Records that a study round was finished.
   *
   * @param path - Note path.
   * @param setId - The studied set, or `null` for a round over all sets (favorites).
   */
  markStudied(path: string, setId: string | null): void {
    const deck = this.decks.get(path);
    if (!deck) {
      return;
    }
    const now = Date.now();
    for (const set of deck.sets) {
      if (setId === null || set.id === setId) {
        set.studiedAt = now;
      }
    }
    this.changed(deck);
  }

  /**
   * Renames a set.
   *
   * @param path - Note path.
   * @param setId - Set id.
   * @param title - New title; ignored if empty after cleaning.
   */
  renameSet(path: string, setId: string, title: string): void {
    const deck = this.decks.get(path);
    const set = deck?.sets.find((candidate) => candidate.id === setId);
    const clean = cleanSetTitle(title);
    if (deck && set && clean) {
      set.title = clean;
      set.updatedAt = Date.now();
      this.changed(deck);
    }
  }

  /**
   * Deletes one card. A set without cards is removed, and a note without sets loses its deck file.
   *
   * @param path - Note path.
   * @param id - Card id.
   */
  remove(path: string, id: string): void {
    const deck = this.decks.get(path);
    const found = deck ? findCard(deck, id) : null;
    if (!deck || !found) {
      return;
    }
    found.set.cards = found.set.cards.filter((card) => card.id !== id);
    if (found.set.cards.length === 0) {
      this.deleteSet(path, found.set.id);
    } else {
      this.changed(deck);
    }
  }

  /**
   * Deletes a set and its cards.
   *
   * @param path - Note path.
   * @param setId - Set id.
   */
  deleteSet(path: string, setId: string): void {
    const deck = this.decks.get(path);
    if (!deck) {
      return;
    }
    deck.sets = deck.sets.filter((set) => set.id !== setId);
    if (deck.sets.length === 0) {
      void this.deleteDeck(path);
    } else {
      this.changed(deck);
    }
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
