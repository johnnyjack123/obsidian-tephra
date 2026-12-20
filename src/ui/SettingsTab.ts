import { Notice, PluginSettingTab, requireApiVersion, SecretComponent, Setting, type App, type ButtonComponent, type Plugin } from 'obsidian';
import { detectContextWindow } from '../agent/AgentRunner';
import { connectedNotes, filterConnectedNotes, type ConnectedNote } from '../core/connectedNotes';
import { newId } from '../core/session';
import { formatNumber, t, tCount, type MessageKey } from '../i18n';
import { createProvider } from '../llm/factory';
import { isInsecureRemote } from '../llm/http';
import type { PluginServices } from '../services/PluginServices';
import { DEFAULT_PROFILES, effectiveEffort, effortLevels, MAX_PERSONAL_INSTRUCTIONS, STRATA_PROFILE, type EffortSetting, type ProviderKind, type ProviderProfile, type SearchProvider, type ToolMode } from '../settings';
import type { SessionMode } from '../types';
import { icon } from './dom';
import { ConfirmModal } from './modals';

const PRESETS: Array<{ id: string; label: () => string; make: () => Omit<ProviderProfile, 'id'> }> = [
  { id: 'strata', label: () => t('settings.preset.strata'), make: () => ({ ...STRATA_PROFILE }) },
  { id: 'llamacpp', label: () => t('settings.preset.llamacpp'), make: () => ({ ...DEFAULT_PROFILES[0] }) },
  { id: 'anthropic', label: () => 'Anthropic', make: () => ({ ...DEFAULT_PROFILES[1] }) },
  { id: 'openrouter', label: () => 'OpenRouter', make: () => ({ ...DEFAULT_PROFILES[2] }) },
  {
    id: 'custom',
    label: () => t('settings.preset.custom'),
    make: () => ({ ...DEFAULT_PROFILES[0], name: t('settings.preset.customName'), baseUrl: 'http://127.0.0.1:1234/v1' }),
  },
];

/** From this many connected notes on, the list gets a filter field. */
const CONNECTED_FILTER_FROM = 8;
/** Rows shown at most; the filter finds the rest. */
const CONNECTED_MAX_ROWS = 100;

const EFFORT_KEYS: Record<EffortSetting, MessageKey> = {
  default: 'settings.profile.effort.default',
  none: 'effort.none',
  low: 'effort.low',
  medium: 'effort.medium',
  high: 'effort.high',
  xhigh: 'effort.xhigh',
  max: 'effort.max',
};

/**
 * Styles a button the way the deprecated `setWarning()` did: as a destructive
 * call to action from Obsidian 1.13 on, with the `mod-warning` class before.
 */
function warningButton(button: ButtonComponent): ButtonComponent {
  if (requireApiVersion('1.13.0')) {
    return button.setDestructive().setCta();
  }
  button.buttonEl.addClass('mod-warning');
  return button;
}

/**
 * Shows each slider's value beside it on Obsidian before 1.13, as the
 * deprecated `setDynamicTooltip()` did on hover; from 1.13 on Obsidian shows
 * the value itself.
 */
function showSliderValues(containerEl: HTMLElement): void {
  if (requireApiVersion('1.13.0')) {
    return;
  }
  containerEl.querySelectorAll<HTMLInputElement>('input[type="range"]').forEach((input) => {
    const label = createSpan({ cls: 'tephra-slider-value', text: input.value });
    input.after(label);
    input.addEventListener('input', () => label.setText(input.value));
  });
}

/** The plugin's settings tab. */
export class TephraSettingTab extends PluginSettingTab {
  /**
   * @param app - The Obsidian app.
   * @param plugin - The plugin instance.
   * @param services - Plugin services.
   */
  constructor(app: App, plugin: Plugin, private readonly services: PluginServices) {
    super(app, plugin);
  }

  /** Renders all settings. */
  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass('tephra-settings');
    const settings = this.services.settings();
    const save = async (): Promise<void> => {
      await this.services.saveSettings();
    };

    // Models
    new Setting(containerEl).setName(t('settings.models')).setHeading();
    containerEl.createEl('p', { cls: 'setting-item-description', text: t('settings.models.description') });

    for (const profile of settings.profiles) {
      this.renderProfile(containerEl, profile, save);
    }

    let presetId = PRESETS[0].id;
    new Setting(containerEl)
      .setName(t('settings.addProfile'))
      .addDropdown((dropdown) => {
        for (const preset of PRESETS) {
          dropdown.addOption(preset.id, preset.label());
        }
        dropdown.setValue(presetId).onChange((value) => {
          presetId = value;
        });
      })
      .addButton((buttonComponent) =>
        buttonComponent.setButtonText(t('settings.add')).onClick(async () => {
          const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
          const created = { ...preset.make(), id: newId('profile'), apiKeySecret: '' };
          settings.profiles.push(created);
          this.services.endpoints.approve(created);
          await save();
          this.display();
        }),
      );

    // Chat
    new Setting(containerEl).setName(t('settings.chat')).setHeading();
    new Setting(containerEl)
      .setName(t('settings.instructions'))
      .setDesc(t('settings.instructions.description', { max: formatNumber(MAX_PERSONAL_INSTRUCTIONS) }))
      .setClass('tephra-setting-instructions')
      .addTextArea((area) => {
        area.inputEl.rows = 6;
        area.inputEl.maxLength = MAX_PERSONAL_INSTRUCTIONS;
        area
          .setPlaceholder(t('settings.instructions.placeholder'))
          .setValue(settings.personalInstructions)
          .onChange(async (value) => {
            settings.personalInstructions = value.slice(0, MAX_PERSONAL_INSTRUCTIONS);
            await save();
          });
      });
    new Setting(containerEl)
      .setName(t('settings.defaultMode'))
      .setDesc(t('settings.defaultMode.description'))
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ feedback: t('mode.feedback'), propose: t('mode.propose'), edit: t('mode.edit') })
          .setValue(settings.defaultMode)
          .onChange(async (value) => {
            settings.defaultMode = value as SessionMode;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName(t('settings.streaming'))
      .setDesc(t('settings.streaming.description'))
      .addToggle((toggle) =>
        toggle.setValue(settings.streaming).onChange(async (value) => {
          settings.streaming = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.stats'))
      .setDesc(t('settings.stats.description'))
      .addToggle((toggle) =>
        toggle.setValue(settings.showStats).onChange(async (value) => {
          settings.showStats = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.maxSteps'))
      .setDesc(t('settings.maxSteps.description'))
      .addSlider((slider) =>
        slider
          .setLimits(1, 40, 1)
          .setValue(settings.maxSteps)
          .onChange(async (value) => {
            settings.maxSteps = value;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName(t('settings.autoAttach'))
      .setDesc(t('settings.autoAttach.description'))
      .addToggle((toggle) =>
        toggle.setValue(settings.autoAttachOrigin).onChange(async (value) => {
          settings.autoAttachOrigin = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.maxNoteChars'))
      .setDesc(t('settings.maxNoteChars.description'))
      .addText((text) =>
        text.setValue(String(settings.maxNoteChars)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed) && parsed >= 2000) {
            settings.maxNoteChars = parsed;
            await save();
          }
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.outlineThreshold'))
      .setDesc(t('settings.outlineThreshold.description'))
      .addText((text) =>
        text.setValue(String(settings.outlineThreshold)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (parsed === 0 || (Number.isFinite(parsed) && parsed >= 2000)) {
            settings.outlineThreshold = parsed;
            await save();
          }
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.modelsDev'))
      .setDesc(t('settings.modelsDev.description'))
      .addToggle((toggle) =>
        toggle.setValue(settings.modelsDev).onChange(async (value) => {
          settings.modelsDev = value;
          this.services.runner.resetContextWindows();
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.autoCompact'))
      .setDesc(t('settings.autoCompact.description'))
      .addToggle((toggle) =>
        toggle.setValue(settings.autoCompact).onChange(async (value) => {
          settings.autoCompact = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.compactAt'))
      .setDesc(t('settings.compactAt.description'))
      .addSlider((slider) =>
        slider
          .setLimits(50, 95, 5)
          .setValue(settings.compactAt)
          .onChange(async (value) => {
            settings.compactAt = value;
            await save();
          }),
      );

    this.renderWeb(containerEl, save);

    // Safety
    new Setting(containerEl).setName(t('settings.security')).setHeading();
    new Setting(containerEl)
      .setName(t('settings.deletionRatio'))
      .setDesc(t('settings.deletionRatio.description'))
      .addSlider((slider) =>
        slider
          .setLimits(5, 100, 5)
          .setValue(Math.round(settings.guard.maxDeletionRatio * 100))
          .onChange(async (value) => {
            settings.guard.maxDeletionRatio = value / 100;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName(t('settings.deletedChars'))
      .setDesc(t('settings.deletedChars.description'))
      .addText((text) =>
        text.setValue(String(settings.guard.maxDeletedChars)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed) && parsed >= 0) {
            settings.guard.maxDeletedChars = parsed;
            await save();
          }
        }),
      );
    new Setting(containerEl).setName(t('settings.confirmFrontmatter')).addToggle((toggle) =>
      toggle.setValue(settings.guard.confirmFrontmatter).onChange(async (value) => {
        settings.guard.confirmFrontmatter = value;
        await save();
      }),
    );
    new Setting(containerEl).setName(t('settings.confirmLinks')).addToggle((toggle) =>
      toggle.setValue(settings.guard.confirmLinkRemoval).onChange(async (value) => {
        settings.guard.confirmLinkRemoval = value;
        await save();
      }),
    );

    // Display
    new Setting(containerEl).setName(t('settings.display')).setHeading();
    new Setting(containerEl).setName(t('settings.showChanges')).addToggle((toggle) =>
      toggle.setValue(settings.showChanges).onChange(async (value) => {
        settings.showChanges = value;
        await save();
      }),
    );
    new Setting(containerEl).setName(t('settings.commentsExpanded')).addToggle((toggle) =>
      toggle.setValue(settings.commentsExpanded).onChange(async (value) => {
        settings.commentsExpanded = value;
        await save();
      }),
    );
    new Setting(containerEl).setName(t('settings.pingSeconds')).addSlider((slider) =>
      slider
        .setLimits(10, 600, 10)
        .setValue(settings.pingSeconds)
        .onChange(async (value) => {
          settings.pingSeconds = value;
          await save();
        }),
    );
    new Setting(containerEl)
      .setName(t('settings.agentName'))
      .setDesc(t('settings.agentName.description'))
      .addText((text) =>
        text.setValue(settings.agentName).onChange(async (value) => {
          settings.agentName = value.trim().slice(0, 30) || t('common.agent');
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.followAgent'))
      .setDesc(t('settings.followAgent.description'))
      .addToggle((toggle) =>
        toggle.setValue(settings.followAgent).onChange(async (value) => {
          settings.followAgent = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.selectionButton'))
      .setDesc(t('settings.selectionButton.description'))
      .addToggle((toggle) =>
        toggle.setValue(settings.selectionButton).onChange(async (value) => {
          settings.selectionButton = value;
          await save();
        }),
      );

    this.renderConnectedNotes(containerEl);

    // Data
    new Setting(containerEl).setName(t('settings.data')).setHeading();
    new Setting(containerEl).setName(t('settings.cleanup')).addButton((buttonComponent) =>
      buttonComponent.setButtonText(t('settings.cleanup.button')).onClick(async () => {
        const orphans = this.services.sessions.all().filter((session) => !this.services.notes.getFile(session.originPath));
        for (const session of orphans) {
          await this.services.sessions.delete(session.id);
        }
        new Notice(t('settings.cleanup.done', { count: orphans.length }));
      }),
    );
    new Setting(containerEl)
      .setName(t('settings.deleteAll'))
      .setDesc(t('settings.deleteAll.description'))
      .addButton((buttonComponent) =>
        warningButton(buttonComponent)
          .setButtonText(t('settings.deleteAll.button'))
          .onClick(() => {
            new ConfirmModal(this.app, t('settings.deleteAll.confirmTitle'), t('settings.deleteAll.confirmText'), t('settings.deleteAll.button'), () => {
              void (async () => {
                for (const session of this.services.sessions.all()) {
                  this.services.runner.stop(session.id);
                  await this.services.sessions.delete(session.id);
                }
                this.services.bridge.refreshAll();
                new Notice(t('settings.deleteAll.done'));
              })();
            }).open();
          }),
      );
    showSliderValues(containerEl);
  }

  /** Lists the notes that have a chat or are shared in one; a click opens the note. */
  private renderConnectedNotes(containerEl: HTMLElement): void {
    new Setting(containerEl).setName(t('settings.connected')).setHeading();
    containerEl.createEl('p', { cls: 'setting-item-description', text: t('settings.connected.description') });
    const notes = connectedNotes(this.services.sessions.all());
    if (notes.length === 0) {
      containerEl.createDiv({ cls: 'tephra-connected__empty', text: t('settings.connected.empty') });
      return;
    }
    const box = containerEl.createDiv({ cls: 'tephra-connected' });
    let filter: HTMLInputElement | null = null;
    if (notes.length >= CONNECTED_FILTER_FROM) {
      filter = box.createEl('input', {
        cls: 'tephra-connected__filter',
        attr: { type: 'search', placeholder: t('settings.connected.filter'), 'aria-label': t('settings.connected.filter') },
      });
    }
    const count = box.createDiv({ cls: 'tephra-connected__count', attr: { 'aria-live': 'polite' } });
    const list = box.createEl('ul', { cls: 'tephra-connected__list' });
    const draw = (): void => {
      const shown = filterConnectedNotes(notes, filter?.value ?? '');
      list.empty();
      count.setText(t('settings.connected.count', { shown: formatNumber(shown.length), total: formatNumber(notes.length) }));
      for (const note of shown.slice(0, CONNECTED_MAX_ROWS)) {
        this.renderConnectedNote(list, note);
      }
      if (shown.length > CONNECTED_MAX_ROWS) {
        list.createEl('li', { cls: 'tephra-connected__more', text: t('settings.connected.more', { count: formatNumber(shown.length - CONNECTED_MAX_ROWS) }) });
      } else if (shown.length === 0) {
        list.createEl('li', { cls: 'tephra-connected__more', text: t('settings.connected.none') });
      }
    };
    filter?.addEventListener('input', draw);
    draw();
  }

  private renderConnectedNote(list: HTMLElement, note: ConnectedNote): void {
    const file = this.services.notes.getFile(note.path);
    const slash = note.path.lastIndexOf('/');
    const name = (slash >= 0 ? note.path.slice(slash + 1) : note.path).replace(/\.md$/i, '');
    const row = list.createEl('li').createEl('button', { cls: 'tephra-connected__row', attr: { type: 'button' } });
    icon(row, file ? 'file-text' : 'file-x', 'tephra-connected__icon');
    const text = row.createDiv({ cls: 'tephra-connected__text' });
    text.createDiv({ cls: 'tephra-connected__name', text: name });
    if (slash > 0) {
      text.createDiv({ cls: 'tephra-connected__folder', text: note.path.slice(0, slash) });
    }
    const meta: string[] = [];
    if (note.chats > 0) {
      meta.push(tCount('settings.connected.chats', note.chats));
    }
    if (note.sharedIn > 0) {
      meta.push(tCount('settings.connected.shared', note.sharedIn));
    }
    const sets = this.services.flashcards.stats(note.path).sets;
    if (sets > 0) {
      meta.push(tCount('cards.count.sets', sets));
    }
    if (!file) {
      // Said in words, not only by the icon.
      meta.push(t('settings.connected.missing'));
    }
    text.createDiv({ cls: 'tephra-connected__meta', text: meta.join(' · ') });
    if (!file) {
      row.disabled = true;
      return;
    }
    row.setAttr('title', t('settings.connected.open', { note: name }));
    row.addEventListener('click', () => {
      // The settings window would cover the note; it has no public API to close it.
      (this.app as unknown as { setting?: { close?: () => void } }).setting?.close?.();
      void this.app.workspace.getLeaf(false).openFile(file);
    });
  }

  private renderWeb(containerEl: HTMLElement, save: () => Promise<void>): void {
    const web = this.services.settings().web;
    new Setting(containerEl).setName(t('settings.web')).setHeading();
    containerEl.createEl('p', { cls: 'setting-item-description', text: t('settings.web.description') });
    new Setting(containerEl)
      .setName(t('settings.web.provider'))
      .setDesc(t('settings.web.provider.description'))
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({
            duckduckgo: t('settings.web.provider.duckduckgo'),
            searxng: t('settings.web.provider.searxng'),
            brave: 'Brave Search API',
            tavily: 'Tavily',
            none: t('settings.web.provider.none'),
          })
          .setValue(web.provider)
          .onChange(async (value) => {
            web.provider = value as SearchProvider;
            await save();
            this.display();
          }),
      );
    if (web.provider === 'searxng') {
      new Setting(containerEl)
        .setName(t('settings.web.searxng'))
        .setDesc(t('settings.web.searxng.description'))
        .addText((text) =>
          text
            .setPlaceholder('http://127.0.0.1:8888')
            .setValue(web.searxngUrl)
            .onChange(async (value) => {
              web.searxngUrl = value.trim();
              await save();
            }),
        );
    }
    if (web.provider === 'brave' || web.provider === 'tavily') {
      new Setting(containerEl)
        .setName(t('settings.web.key'))
        .setDesc(t('settings.web.key.description'))
        .addComponent((el) =>
          new SecretComponent(this.app, el).setValue(web.apiKeySecret).onChange(async (value) => {
            web.apiKeySecret = value ?? '';
            await save();
          }),
        );
    }
    new Setting(containerEl).setName(t('settings.web.maxResults')).addSlider((slider) =>
      slider
        .setLimits(1, 10, 1)
        .setValue(web.maxResults)
        .onChange(async (value) => {
          web.maxResults = value;
          await save();
        }),
    );
    new Setting(containerEl)
      .setName(t('settings.web.maxPageChars'))
      .setDesc(t('settings.web.maxPageChars.description'))
      .addText((text) =>
        text.setValue(String(web.maxPageChars)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed) && parsed >= 1000) {
            web.maxPageChars = Math.min(parsed, 100_000);
            await save();
          }
        }),
      );
    new Setting(containerEl)
      .setName(t('settings.web.default'))
      .setDesc(t('settings.web.default.description'))
      .addToggle((toggle) =>
        toggle.setValue(web.enabledByDefault).onChange(async (value) => {
          web.enabledByDefault = value;
          await save();
        }),
      );
  }

  private renderProfile(containerEl: HTMLElement, profile: ProviderProfile, save: () => Promise<void>): void {
    const settings = this.services.settings();
    const isDefault = settings.defaultProfileId === profile.id;
    const card = containerEl.createEl('details', { cls: 'tephra-settings-profile' });
    const summary = card.createEl('summary');
    summary.createSpan({ cls: 'tephra-settings-profile__name', text: profile.name });
    summary.createSpan({ cls: 'tephra-badge tephra-badge--neutral', text: profile.kind === 'anthropic' ? 'Anthropic' : t('settings.profile.openai') });
    if (isDefault) {
      summary.createSpan({ cls: 'tephra-badge tephra-badge--agent', text: t('settings.profile.default') });
    }

    if (!this.services.endpoints.isApproved(profile)) {
      // Changed outside the settings of this device: show where requests would go before anything is sent.
      new Setting(card)
        .setName(t('settings.profile.unapproved.title'))
        .setDesc(t('settings.profile.unapproved', { url: profile.baseUrl || '—' }))
        .setClass('mod-warning')
        .addButton((buttonComponent) =>
          warningButton(buttonComponent)
            .setButtonText(t('settings.profile.approve'))
            .onClick(() => {
              this.services.endpoints.approve(profile);
              this.display();
            }),
        );
    }
    new Setting(card).setName(t('settings.profile.name')).addText((text) =>
      text.setValue(profile.name).onChange(async (value) => {
        profile.name = value.trim() || t('settings.profile.fallbackName');
        await save();
      }),
    );
    new Setting(card).setName(t('settings.profile.kind')).addDropdown((dropdown) =>
      dropdown
        .addOptions({ 'openai-compatible': t('settings.profile.kind.openai'), anthropic: t('settings.profile.kind.anthropic') })
        .setValue(profile.kind)
        .onChange(async (value) => {
          profile.kind = value as ProviderKind;
          this.services.endpoints.approve(profile);
          await save();
          this.display();
        }),
    );
    const urlSetting = new Setting(card)
      .setName(t('settings.profile.url'))
      .setDesc(profile.kind === 'anthropic' ? t('settings.profile.url.anthropic') : t('settings.profile.url.openai'))
      .addText((text) =>
        text.setValue(profile.baseUrl).onChange(async (value) => {
          profile.baseUrl = value.trim();
          // Typed on this device: requests may go there.
          this.services.endpoints.approve(profile);
          urlSetting.descEl.toggleClass('mod-warning', isInsecureRemote(profile.baseUrl));
          this.services.runner.resetContextWindows();
          await save();
        }),
      );
    if (isInsecureRemote(profile.baseUrl)) {
      urlSetting.descEl.addClass('mod-warning');
      urlSetting.setDesc(t('settings.profile.url.insecure'));
    }
    new Setting(card)
      .setName(t('settings.profile.model'))
      .setDesc(profile.kind === 'anthropic' ? t('settings.profile.model.anthropic') : t('settings.profile.model.openai'))
      .addText((text) =>
        text.setValue(profile.model).onChange(async (value) => {
          profile.model = value.trim();
          await save();
        }),
      );
    new Setting(card)
      .setName(t('settings.profile.key'))
      .setDesc(t('settings.profile.key.description'))
      .addComponent((el) =>
        new SecretComponent(this.app, el).setValue(profile.apiKeySecret).onChange(async (value) => {
          profile.apiKeySecret = value ?? '';
          this.services.endpoints.approve(profile);
          await save();
        }),
      );
    new Setting(card).setName(t('settings.profile.maxTokens')).addText((text) =>
      text.setValue(String(profile.maxTokens)).onChange(async (value) => {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed) && parsed >= 256) {
          profile.maxTokens = Math.min(parsed, 128000);
          await save();
        }
      }),
    );
    const contextSetting = new Setting(card)
      .setName(t('settings.profile.context'))
      .setDesc(t('settings.profile.context.description'))
      .addText((text) =>
        text
          .setPlaceholder(t('settings.profile.context.auto'))
          .setValue(profile.contextWindow > 0 ? String(profile.contextWindow) : '')
          .onChange(async (value) => {
            const parsed = Number.parseInt(value.replace(/[.\s_,]/g, ''), 10);
            profile.contextWindow = Number.isFinite(parsed) && parsed >= 512 ? parsed : 0;
            this.services.runner.resetContextWindows();
            await save();
          }),
      )
      .addExtraButton((extra) =>
        extra
          .setIcon('scan-search')
          .setTooltip(t('settings.profile.context.detect'))
          .onClick(async () => {
            if (!this.services.endpoints.isApproved(profile)) {
              new Notice(t('provider.unapproved', { name: profile.name, url: profile.baseUrl }));
              return;
            }
            const detected = await detectContextWindow(createProvider(this.app, profile, false), profile, this.services.catalog);
            const message = !detected
              ? t('settings.profile.context.unknown')
              : detected.source === 'models.dev'
                ? t('settings.profile.context.detectedCatalog', { size: formatNumber(detected.size) })
                : t('settings.profile.context.detected', { size: formatNumber(detected.size) });
            new Notice(message);
            contextSetting.setDesc(`${t('settings.profile.context.description')} ${message}`);
          }),
      );
    new Setting(card)
      .setName(t('settings.profile.prune'))
      .setDesc(t('settings.profile.prune.description'))
      .addToggle((toggle) =>
        toggle.setValue(profile.pruneOldNotes).onChange(async (value) => {
          profile.pruneOldNotes = value;
          await save();
        }),
      );

    new Setting(card)
      .setName(t('settings.profile.effort'))
      .setDesc(profile.kind === 'anthropic' ? t('settings.profile.effort.description') : t('settings.profile.effort.descriptionOpenai'))
      .addDropdown((dropdown) => {
        dropdown.addOption('default', t('settings.profile.effort.default'));
        for (const level of effortLevels(profile.kind)) {
          dropdown.addOption(level, t(EFFORT_KEYS[level]));
        }
        dropdown.setValue(effectiveEffort(profile.kind, profile.effort)).onChange(async (value) => {
          profile.effort = value as EffortSetting;
          await save();
        });
      });

    if (profile.kind === 'openai-compatible') {
      new Setting(card)
        .setName(t('settings.profile.temperature'))
        .setDesc(t('settings.profile.temperature.description'))
        .addText((text) =>
          text.setValue(profile.temperature === null ? '' : String(profile.temperature)).onChange(async (value) => {
            const trimmed = value.trim().replace(',', '.');
            const parsed = Number.parseFloat(trimmed);
            profile.temperature = trimmed === '' || !Number.isFinite(parsed) ? null : Math.min(2, Math.max(0, parsed));
            await save();
          }),
        );
      new Setting(card)
        .setName(t('settings.profile.tools'))
        .setDesc(t('settings.profile.tools.description'))
        .addDropdown((dropdown) =>
          dropdown
            .addOptions({ native: t('settings.profile.tools.native'), json: t('settings.profile.tools.json') })
            .setValue(profile.toolMode)
            .onChange(async (value) => {
              profile.toolMode = value as ToolMode;
              await save();
            }),
        );
    } else {
      new Setting(card)
        .setName(t('settings.profile.fallback'))
        .setDesc(t('settings.profile.fallback.description'))
        .addToggle((toggle) =>
          toggle.setValue(profile.refusalFallback).onChange(async (value) => {
            profile.refusalFallback = value;
            await save();
          }),
        );
      new Setting(card)
        .setName(t('settings.profile.nativeWeb'))
        .setDesc(t('settings.profile.nativeWeb.description'))
        .addToggle((toggle) =>
          toggle.setValue(profile.nativeWebSearch).onChange(async (value) => {
            profile.nativeWebSearch = value;
            await save();
          }),
        );
    }

    const actions = new Setting(card);
    if (!isDefault) {
      actions.addButton((buttonComponent) =>
        buttonComponent.setButtonText(t('settings.profile.makeDefault')).onClick(async () => {
          settings.defaultProfileId = profile.id;
          await save();
          this.display();
        }),
      );
    }
    actions.addButton((buttonComponent) =>
      buttonComponent.setButtonText(t('settings.profile.test')).onClick(async () => {
        if (!this.services.endpoints.isApproved(profile)) {
          new Notice(t('provider.unapproved', { name: profile.name, url: profile.baseUrl }));
          return;
        }
        buttonComponent.setDisabled(true);
        try {
          const provider = createProvider(this.app, profile, false);
          const result = await provider.complete({
            system: 'You are a connection test. Reply with the single word OK.',
            history: [{ id: 'test', createdAt: Date.now(), role: 'user', text: 'Connection test', context: '', embeddedPaths: [] }],
            tools: [],
            epoch: 0,
            handles: {},
          });
          new Notice(t('settings.profile.test.ok', { name: profile.name, reply: result.text.slice(0, 60) || t('settings.profile.test.empty') }));
        } catch (error) {
          new Notice(error instanceof Error ? error.message : t('settings.profile.test.failed'), 8000);
        } finally {
          buttonComponent.setDisabled(false);
        }
      }),
    );
    if (settings.profiles.length > 1) {
      actions.addButton((buttonComponent) =>
        warningButton(buttonComponent)
          .setButtonText(t('settings.profile.delete'))
          .onClick(async () => {
            settings.profiles = settings.profiles.filter((p) => p.id !== profile.id);
            if (settings.defaultProfileId === profile.id) {
              settings.defaultProfileId = settings.profiles[0].id;
            }
            await save();
            this.display();
          }),
      );
    }
  }
}
