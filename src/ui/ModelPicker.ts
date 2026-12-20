import { SuggestModal, type App } from 'obsidian';
import { searchModels, splitModelName, type ModelInfo, type RecentModel } from '../core/models';
import { shorten } from '../core/text';
import { formatCost, formatTokens, t } from '../i18n';
import { LlmError } from '../llm/types';
import type { PluginServices } from '../services/PluginServices';
import type { ProviderProfile } from '../settings';
import { icon } from './dom';

/** What the user picked. */
export interface ModelChoice {
  /** Profile (endpoint) of the model. */
  profileId: string;
  /** Model id; empty for the profile's own model. */
  model: string;
}

type PickerItem =
  | { kind: 'recent'; recent: RecentModel; profile: ProviderProfile; info: ModelInfo | undefined; first: boolean }
  | { kind: 'model'; info: ModelInfo; first: boolean }
  | { kind: 'custom'; id: string };

/** How many recently used models the picker lists above the endpoint's models. */
const RECENT_IN_PICKER = 6;

/**
 * Searchable model picker. Lists the recently used models of all endpoints
 * first, then every model the selected endpoint offers (OpenRouter: several
 * hundred, with context size and prices). Chips above the list switch the
 * endpoint; a typed id that is not listed can be used as it is.
 */
export class ModelPickerModal extends SuggestModal<PickerItem> {
  private profile: ProviderProfile;
  private models: ModelInfo[] | null = null;
  private error: string | null = null;
  private loading = false;
  private chipsEl: HTMLElement | null = null;
  private noteEl: HTMLElement | null = null;

  /**
   * @param app - The Obsidian app.
   * @param services - Plugin services (settings, model lists).
   * @param current - The model in use, marked in the list.
   * @param onChoose - Called with the chosen model.
   */
  constructor(
    app: App,
    private readonly services: PluginServices,
    private readonly current: ModelChoice,
    private readonly onChoose: (choice: ModelChoice) => void,
  ) {
    super(app);
    const settings = services.settings();
    this.profile = settings.profiles.find((p) => p.id === current.profileId) ?? settings.profiles[0];
    this.limit = 300;
    this.setPlaceholder(t('picker.models.placeholder'));
    this.setInstructions([
      { command: '↑↓', purpose: t('picker.models.navigate') },
      { command: '↵', purpose: t('picker.models.choose') },
      { command: 'esc', purpose: t('picker.models.close') },
    ]);
    this.modalEl.addClass('tephra-model-picker');
  }

  /** Builds the endpoint chips and loads the model list. */
  onOpen(): void {
    void super.onOpen();
    this.chipsEl = createDiv({ cls: 'tephra-model-picker__chips', attr: { role: 'group', 'aria-label': t('picker.models.endpoints') } });
    this.noteEl = createDiv({ cls: 'tephra-model-picker__note' });
    this.resultContainerEl.before(this.chipsEl, this.noteEl);
    this.renderChips();
    void this.load(false);
  }

  /**
   * Lists recent models, the endpoint's models and, for a typed id, an entry
   * to use it as it is.
   *
   * @param query - What the user typed.
   * @returns Items in display order.
   */
  getSuggestions(query: string): PickerItem[] {
    const settings = this.services.settings();
    const text = query.trim();
    const items: PickerItem[] = [];
    const recents = settings.recentModels.filter((recent) => settings.profiles.some((p) => p.id === recent.profileId));
    const lower = text.toLowerCase();
    let firstRecent = true;
    for (const recent of recents.slice(0, RECENT_IN_PICKER)) {
      const profile = settings.profiles.find((p) => p.id === recent.profileId);
      if (!profile) {
        continue;
      }
      const info = this.services.models.find(profile, recent.model);
      const haystack = `${recent.name} ${recent.model} ${profile.name}`.toLowerCase();
      if (lower && !lower.split(/\s+/).every((word) => haystack.includes(word))) {
        continue;
      }
      items.push({ kind: 'recent', recent, profile, info, first: firstRecent });
      firstRecent = false;
    }

    const shownRecent = new Set(items.map((item) => (item.kind === 'recent' && item.profile.id === this.profile.id ? item.recent.model : '')));
    const models = this.usableModels();
    const recentIds = recents.filter((recent) => recent.profileId === this.profile.id).map((recent) => recent.model);
    let firstModel = true;
    for (const info of searchModels(models, text, recentIds)) {
      if (shownRecent.has(info.id)) {
        continue;
      }
      items.push({ kind: 'model', info, first: firstModel });
      firstModel = false;
    }
    if (text && !/\s/.test(text) && !models.some((model) => model.id === text)) {
      items.push({ kind: 'custom', id: text });
    }
    this.emptyStateText = this.loading ? t('picker.models.loading') : this.error ? t('picker.models.error', { error: this.error }) : t('picker.models.empty');
    return items;
  }

  /**
   * Renders one entry: name, vendor and what the model costs and holds.
   *
   * @param item - The entry.
   * @param el - Its container.
   */
  renderSuggestion(item: PickerItem, el: HTMLElement): void {
    el.addClass('tephra-model-option');
    if (item.kind === 'custom') {
      const row = el.createDiv({ cls: 'tephra-model-option__row' });
      icon(row, 'text-cursor-input', 'tephra-model-option__icon');
      const main = row.createDiv({ cls: 'tephra-model-option__main' });
      main.createDiv({ cls: 'tephra-model-option__name', text: t('picker.models.custom', { id: shorten(item.id, 60) }) });
      main.createDiv({ cls: 'tephra-model-option__meta', text: t('picker.models.customHint', { endpoint: this.profile.name }) });
      return;
    }
    if (item.first) {
      // The heading sits between the entries, outside the selectable item.
      const heading = createDiv({ cls: 'tephra-model-picker__group', text: item.kind === 'recent' ? t('picker.models.recent') : t('picker.models.all', { endpoint: this.profile.name }) });
      if (el.parentElement) {
        el.before(heading);
      } else {
        el.prepend(heading);
      }
    }
    const profile = item.kind === 'recent' ? item.profile : this.profile;
    const id = item.kind === 'recent' ? item.recent.model : item.info.id;
    const info = item.info;
    const selected = profile.id === this.current.profileId && id === this.current.model;
    el.toggleClass('is-current', selected);
    const row = el.createDiv({ cls: 'tephra-model-option__row' });
    icon(row, selected ? 'check' : item.kind === 'recent' ? 'history' : 'box', 'tephra-model-option__icon');
    const main = row.createDiv({ cls: 'tephra-model-option__main' });
    const nameLine = main.createDiv({ cls: 'tephra-model-option__name' });
    const name = item.kind === 'recent' ? item.recent.name || (id ? splitModelName(id).name : profile.name) : item.info.name;
    nameLine.createSpan({ text: name });
    const vendor = info?.vendor;
    if (vendor) {
      nameLine.createSpan({ cls: 'tephra-model-option__vendor', text: vendor });
    }
    const meta: string[] = [];
    if (item.kind === 'recent') {
      meta.push(profile.name);
    }
    if (id && id !== name) {
      meta.push(id);
    }
    if (info?.context) {
      meta.push(t('picker.models.context', { size: formatTokens(info.context) }));
    }
    if (info?.prices) {
      meta.push(info.prices.input === 0 && info.prices.output === 0 ? t('picker.models.free') : t('picker.models.price', { input: formatCost(info.prices.input), output: formatCost(info.prices.output) }));
    }
    main.createDiv({ cls: 'tephra-model-option__meta', text: meta.join(' · ') });
  }

  /**
   * Hands the chosen model to the callback.
   *
   * @param item - The chosen entry.
   */
  onChooseSuggestion(item: PickerItem): void {
    if (item.kind === 'recent') {
      this.onChoose({ profileId: item.profile.id, model: item.recent.model });
    } else if (item.kind === 'model') {
      this.onChoose({ profileId: this.profile.id, model: item.info.id });
    } else {
      this.onChoose({ profileId: this.profile.id, model: item.id });
    }
  }

  /** Models of the endpoint that can work as the agent (tool support unless the profile uses JSON tools). */
  private usableModels(): ModelInfo[] {
    const models = this.models ?? [];
    return this.profile.toolMode === 'json' ? models : models.filter((model) => model.tools !== false);
  }

  private async load(force: boolean): Promise<void> {
    const profile = this.profile;
    this.models = force ? null : this.services.models.cached(profile);
    this.error = null;
    this.loading = true;
    this.renderNote();
    this.refresh();
    try {
      const models = await this.services.models.load(profile, force);
      if (profile !== this.profile) {
        return;
      }
      this.models = models;
    } catch (error) {
      if (profile !== this.profile) {
        return;
      }
      this.error = error instanceof LlmError ? error.message : String(error);
      console.warn('[tephra] Model list failed', error);
    }
    this.loading = false;
    this.renderNote();
    this.refresh();
  }

  private renderChips(): void {
    const chips = this.chipsEl;
    if (!chips) {
      return;
    }
    chips.empty();
    for (const profile of this.services.settings().profiles) {
      const selected = profile.id === this.profile.id;
      const chip = chips.createEl('button', { cls: `tephra-pill${selected ? ' is-active' : ''}`, attr: { type: 'button', 'aria-pressed': String(selected) } });
      icon(chip, profile.kind === 'anthropic' ? 'sparkle' : 'server', 'tephra-pill__icon');
      chip.createSpan({ cls: 'tephra-pill__label', text: profile.name });
      chip.addEventListener('click', () => {
        if (this.profile.id !== profile.id) {
          this.profile = profile;
          this.renderChips();
          void this.load(false);
        }
        this.inputEl.focus();
      });
    }
    const reload = chips.createEl('button', { cls: 'tephra-pill tephra-pill--icon', attr: { type: 'button', 'aria-label': t('picker.models.reload') } });
    icon(reload, 'refresh-cw', 'tephra-pill__icon');
    reload.addEventListener('click', () => {
      void this.load(true);
      this.inputEl.focus();
    });
    const manage = chips.createEl('button', { cls: 'tephra-pill tephra-pill--icon', attr: { type: 'button', 'aria-label': t('menu.manageModels') } });
    icon(manage, 'settings', 'tephra-pill__icon');
    manage.addEventListener('click', () => {
      this.close();
      this.services.openSettings();
    });
  }

  private renderNote(): void {
    const note = this.noteEl;
    if (!note) {
      return;
    }
    const hidden = (this.models ?? []).length - this.usableModels().length;
    const parts: string[] = [];
    if (this.loading) {
      parts.push(t('picker.models.loading'));
    } else if (this.models) {
      parts.push(t('picker.models.count', { count: this.usableModels().length, endpoint: this.profile.name }));
    }
    if (hidden > 0) {
      parts.push(t('picker.models.hidden', { count: hidden }));
    }
    note.setText(parts.join(' · '));
  }

  /** Recomputes the list after the models or the endpoint changed. */
  private refresh(): void {
    this.inputEl.dispatchEvent(new Event('input'));
  }
}
