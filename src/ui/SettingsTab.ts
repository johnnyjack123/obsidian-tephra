import {
  Menu,
  Notice,
  PluginSettingTab,
  SecretComponent,
  type App,
  type Plugin,
  type Setting,
  type SettingDefinitionItem,
  type SettingDefinitionList,
  type SettingGroupItem,
} from 'obsidian';
import { connectedNotes, filterConnectedNotes, type ConnectedNote } from '../core/connectedNotes';
import { newId } from '../core/session';
import { formatNumber, t, tCount } from '../i18n';
import type { PluginServices } from '../services/PluginServices';
import { DEFAULT_PROFILES, DEFAULT_SETTINGS, DEFAULT_WEB, MAX_ALWAYS_SHARED, MAX_PERSONAL_INSTRUCTIONS, SETTING_RANGES, STRATA_PROFILE, type ProviderProfile, type WebSettings } from '../settings';
import { icon, noteTitle } from './dom';
import { ConfirmModal, NotePickerModal } from './modals';
import { ProfilePage } from './ProfilePage';
import { controlBinding, outlineThresholdError, profileSummary, profileTitles, type ControlKey } from './settingsData';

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

/** A setting row of this tab, with its control key checked against the bindings. */
type Item = SettingGroupItem<ControlKey>;

/**
 * The plugin's settings tab, built from setting definitions so that Obsidian
 * renders it and finds its settings in the settings search. Values are read
 * when a row is rendered, so changes made elsewhere (a command, another
 * window) show up; the profile list is rebuilt with `update()` whenever a
 * profile is added, changed or deleted.
 */
export class TephraSettingTab extends PluginSettingTab {
  /**
   * @param app - The Obsidian app.
   * @param plugin - The plugin instance.
   * @param services - Plugin services.
   */
  constructor(app: App, plugin: Plugin, private readonly services: PluginServices) {
    super(app, plugin);
    this.containerEl.addClass('tephra-settings');
  }

  /**
   * Describes every setting of the tab. Obsidian calls this when the tab is
   * added and on `update()`.
   *
   * @returns The groups of the tab, top to bottom.
   */
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [this.modelsList(), this.chatGroup(), this.alwaysSharedList(), this.webGroup(), this.safetyGroup(), this.displayGroup(), this.dataGroup()];
  }

  /**
   * Reads the value of a declarative control from the plugin settings.
   *
   * @param key - A key of the control bindings.
   * @returns The current value, or `undefined` for an unknown key.
   */
  getControlValue(key: string): unknown {
    return controlBinding(key)?.read(this.services.settings());
  }

  /**
   * Stores the value of a declarative control and saves the settings;
   * values of the wrong type or out of range are ignored.
   *
   * @param key - A key of the control bindings.
   * @param value - The value the user chose.
   */
  async setControlValue(key: string, value: unknown): Promise<void> {
    if (!controlBinding(key)?.write(this.services.settings(), value)) {
      return;
    }
    if (key === 'modelsDev') {
      this.services.runner.resetContextWindows();
    }
    await this.services.saveSettings();
  }

  private modelsList(): SettingDefinitionList<ControlKey> {
    const settings = this.services.settings();
    const titles = profileTitles(settings.profiles);
    const host = {
      refreshList: () => this.update(),
      closeDeleted: () => this.closeDeletedProfile(),
    };
    return {
      type: 'list',
      heading: t('settings.models'),
      addItem: { name: t('settings.addProfile'), action: (el) => this.choosePreset(el) },
      items: settings.profiles.map((profile) => ({
        type: 'page',
        // Keeps the page while the profile is renamed (Obsidian 1.14+); older versions find it by its unique title.
        id: profile.id,
        name: titles.get(profile.id) ?? profile.name,
        desc: profileSummary(profile, profile.id === settings.defaultProfileId, this.services.endpoints.isApproved(profile)),
        page: () => new ProfilePage(this.app, this.services, profile.id, host),
      })),
    };
  }

  private chatGroup(): SettingDefinitionItem<ControlKey> {
    const items: Item[] = [
      {
        name: t('settings.instructions'),
        desc: t('settings.instructions.description', { max: formatNumber(MAX_PERSONAL_INSTRUCTIONS) }),
        render: (setting) => this.renderInstructions(setting),
      },
      {
        name: t('settings.defaultMode'),
        desc: t('settings.defaultMode.description'),
        control: { type: 'dropdown', key: 'defaultMode', options: { feedback: t('mode.feedback'), propose: t('mode.propose'), edit: t('mode.edit') } },
      },
      { name: t('settings.streaming'), desc: t('settings.streaming.description'), control: { type: 'toggle', key: 'streaming' } },
      { name: t('settings.stats'), desc: t('settings.stats.description'), control: { type: 'toggle', key: 'showStats' } },
      {
        name: t('settings.maxSteps'),
        desc: t('settings.maxSteps.description'),
        control: { type: 'slider', key: 'maxSteps', ...SETTING_RANGES.maxSteps, step: 1, defaultValue: DEFAULT_SETTINGS.maxSteps },
      },
      { name: t('settings.autoAttach'), desc: t('settings.autoAttach.description'), control: { type: 'toggle', key: 'autoAttachOrigin' } },
      {
        name: t('settings.maxNoteChars'),
        desc: t('settings.maxNoteChars.description'),
        control: { type: 'number', key: 'maxNoteChars', ...SETTING_RANGES.maxNoteChars, step: 1, defaultValue: DEFAULT_SETTINGS.maxNoteChars },
      },
      {
        name: t('settings.outlineThreshold'),
        desc: t('settings.outlineThreshold.description'),
        control: {
          type: 'number',
          key: 'outlineThreshold',
          min: 0,
          max: SETTING_RANGES.outlineThreshold.max,
          step: 1,
          defaultValue: DEFAULT_SETTINGS.outlineThreshold,
          validate: outlineThresholdError,
        },
      },
      { name: t('settings.modelsDev'), desc: t('settings.modelsDev.description'), control: { type: 'toggle', key: 'modelsDev' } },
      { name: t('settings.autoCompact'), desc: t('settings.autoCompact.description'), control: { type: 'toggle', key: 'autoCompact' } },
      {
        name: t('settings.compactAt'),
        desc: t('settings.compactAt.description'),
        control: {
          type: 'slider',
          key: 'compactAt',
          ...SETTING_RANGES.compactAt,
          step: 5,
          defaultValue: DEFAULT_SETTINGS.compactAt,
          disabled: () => !this.services.settings().autoCompact,
        },
      },
    ];
    return { type: 'group', heading: t('settings.chat'), items };
  }

  /**
   * Notes every chat gets without asking, such as a base with open tasks.
   * Each chat lists them under its access, where the user can unshare one
   * for that chat; this list is the only place to change them for all chats.
   */
  private alwaysSharedList(): SettingDefinitionList<ControlKey> {
    const settings = this.services.settings();
    const store = async (paths: string[]): Promise<void> => {
      settings.alwaysShared = paths;
      await this.services.saveSettings();
      this.update();
    };
    return {
      type: 'list',
      heading: t('settings.alwaysShared'),
      emptyState: t('settings.alwaysShared.empty'),
      // A list has no description: the explanation stays reachable once it has entries, by tap on phones too.
      extraButtons: [
        (component) => {
          component
            .setIcon('info')
            .setTooltip(t('settings.alwaysShared.empty'))
            .onClick(() => {
              new Notice(t('settings.alwaysShared.empty'));
            });
        },
      ],
      addItem: {
        name: t('settings.alwaysShared.add'),
        action: () => {
          if (settings.alwaysShared.length >= MAX_ALWAYS_SHARED) {
            new Notice(t('settings.alwaysShared.full', { max: MAX_ALWAYS_SHARED }));
            return;
          }
          new NotePickerModal(this.app, new Set(settings.alwaysShared), (file) => {
            void store([...settings.alwaysShared, file.path]);
          }).open();
        },
      },
      onDelete: (index) => {
        void store(settings.alwaysShared.filter((_, position) => position !== index));
      },
      items: settings.alwaysShared.map((path) => ({
        name: noteTitle(path),
        desc: this.services.notes.getFile(path) ? path : t('settings.alwaysShared.missing', { path }),
      })),
    };
  }

  private webGroup(): SettingDefinitionItem<ControlKey> {
    const web = (): WebSettings => this.services.settings().web;
    const items: Item[] = [
      {
        name: '',
        desc: t('settings.web.description'),
        searchable: false,
        render: (setting) => {
          setting.settingEl.addClass('tephra-setting-intro');
        },
      },
      {
        name: t('settings.web.provider'),
        desc: t('settings.web.provider.description'),
        control: {
          type: 'dropdown',
          key: 'web.provider',
          options: {
            duckduckgo: t('settings.web.provider.duckduckgo'),
            searxng: t('settings.web.provider.searxng'),
            brave: 'Brave Search API',
            tavily: 'Tavily',
            none: t('settings.web.provider.none'),
          },
        },
      },
      {
        name: t('settings.web.searxng'),
        desc: t('settings.web.searxng.description'),
        visible: () => web().provider === 'searxng',
        control: { type: 'text', key: 'web.searxngUrl', placeholder: DEFAULT_WEB.searxngUrl },
      },
      {
        name: t('settings.web.key'),
        desc: t('settings.web.key.description'),
        visible: () => web().provider === 'brave' || web().provider === 'tavily',
        render: (setting) => {
          setting.addComponent((el) =>
            new SecretComponent(this.app, el).setValue(web().apiKeySecret).onChange(async (value) => {
              web().apiKeySecret = value ?? '';
              await this.services.saveSettings();
            }),
          );
        },
      },
      {
        name: t('settings.web.maxResults'),
        control: { type: 'slider', key: 'web.maxResults', ...SETTING_RANGES.webMaxResults, step: 1, defaultValue: DEFAULT_WEB.maxResults },
      },
      {
        name: t('settings.web.maxPageChars'),
        desc: t('settings.web.maxPageChars.description'),
        control: { type: 'number', key: 'web.maxPageChars', ...SETTING_RANGES.webMaxPageChars, step: 1, defaultValue: DEFAULT_WEB.maxPageChars },
      },
      { name: t('settings.web.default'), desc: t('settings.web.default.description'), control: { type: 'toggle', key: 'web.enabledByDefault' } },
    ];
    return { type: 'group', heading: t('settings.web'), items };
  }

  private safetyGroup(): SettingDefinitionItem<ControlKey> {
    const items: Item[] = [
      {
        name: t('settings.deletionRatio'),
        desc: t('settings.deletionRatio.description'),
        control: {
          type: 'slider',
          key: 'guard.deletionPercent',
          ...SETTING_RANGES.deletionPercent,
          step: 5,
          defaultValue: Math.round(DEFAULT_SETTINGS.guard.maxDeletionRatio * 100),
        },
      },
      {
        name: t('settings.deletedChars'),
        desc: t('settings.deletedChars.description'),
        control: { type: 'number', key: 'guard.maxDeletedChars', ...SETTING_RANGES.maxDeletedChars, step: 1, defaultValue: DEFAULT_SETTINGS.guard.maxDeletedChars },
      },
      { name: t('settings.confirmFrontmatter'), control: { type: 'toggle', key: 'guard.confirmFrontmatter' } },
      { name: t('settings.confirmLinks'), control: { type: 'toggle', key: 'guard.confirmLinkRemoval' } },
    ];
    return { type: 'group', heading: t('settings.security'), items };
  }

  private displayGroup(): SettingDefinitionItem<ControlKey> {
    const items: Item[] = [
      { name: t('settings.showChanges'), control: { type: 'toggle', key: 'showChanges' } },
      { name: t('settings.commentsExpanded'), desc: t('settings.commentsExpanded.description'), control: { type: 'toggle', key: 'commentsExpanded' } },
      {
        name: t('settings.pingSeconds'),
        control: { type: 'slider', key: 'pingSeconds', min: 10, max: 600, step: 10, defaultValue: DEFAULT_SETTINGS.pingSeconds },
      },
      {
        name: t('settings.agentName'),
        desc: t('settings.agentName.description'),
        control: { type: 'text', key: 'agentName', placeholder: t('common.agent') },
      },
      { name: t('settings.followAgent'), desc: t('settings.followAgent.description'), control: { type: 'toggle', key: 'followAgent' } },
      { name: t('settings.selectionButton'), desc: t('settings.selectionButton.description'), control: { type: 'toggle', key: 'selectionButton' } },
    ];
    return { type: 'group', heading: t('settings.display'), items };
  }

  private dataGroup(): SettingDefinitionItem<ControlKey> {
    const items: Item[] = [
      {
        name: t('settings.connected'),
        desc: t('settings.connected.description'),
        render: (setting) => {
          setting.settingEl.addClass('tephra-setting-wide');
          this.renderConnectedNotes(setting.controlEl);
        },
      },
      {
        name: t('settings.cleanup'),
        render: (setting) => {
          setting.addButton((buttonComponent) =>
            buttonComponent.setButtonText(t('settings.cleanup.button')).onClick(async () => {
              const orphans = this.services.sessions.all().filter((session) => !this.services.notes.getFile(session.originPath));
              for (const session of orphans) {
                await this.services.sessions.delete(session.id);
              }
              new Notice(t('settings.cleanup.done', { count: orphans.length }));
            }),
          );
        },
      },
      {
        name: t('settings.deleteAll'),
        desc: t('settings.deleteAll.description'),
        render: (setting) => {
          setting.addButton((buttonComponent) =>
            buttonComponent
              .setDestructive()
              .setCta()
              .setButtonText(t('settings.deleteAll.button'))
              .onClick(() => {
                new ConfirmModal(this.app, t('settings.deleteAll.confirmTitle'), t('settings.deleteAll.confirmText'), t('settings.deleteAll.button'), () => {
                  void (async () => {
                    for (const session of this.services.sessions.all()) {
                      this.services.runner.stop(session.id);
                      await this.services.sessions.delete(session.id);
                    }
                    // Also the drafts of new chats, which belong to no chat yet.
                    this.services.drafts.clear();
                    this.services.bridge.refreshAll();
                    new Notice(t('settings.deleteAll.done'));
                  })();
                }).open();
              }),
          );
        },
      },
    ];
    return { type: 'group', heading: t('settings.data'), items };
  }

  /** A text area as wide as the row, limited to the maximum length. */
  private renderInstructions(setting: Setting): void {
    setting.settingEl.addClass('tephra-setting-wide');
    setting.addTextArea((area) => {
      area.inputEl.rows = 6;
      area.inputEl.maxLength = MAX_PERSONAL_INSTRUCTIONS;
      area
        .setPlaceholder(t('settings.instructions.placeholder'))
        .setValue(this.services.settings().personalInstructions)
        .onChange(async (value) => {
          this.services.settings().personalInstructions = value.slice(0, MAX_PERSONAL_INSTRUCTIONS);
          await this.services.saveSettings();
        });
    });
  }

  /** Offers the profile presets in a menu below the add button. */
  private choosePreset(anchor: HTMLElement): void {
    const menu = new Menu();
    for (const preset of PRESETS) {
      menu.addItem((item) =>
        item.setTitle(preset.label()).onClick(() => {
          void this.addProfile(preset.make());
        }),
      );
    }
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 }, anchor.ownerDocument);
  }

  private async addProfile(preset: Omit<ProviderProfile, 'id'>): Promise<void> {
    const created: ProviderProfile = { ...preset, id: newId('profile'), apiKeySecret: '' };
    this.services.settings().profiles.push(created);
    // Created on this device: requests may go there.
    this.services.endpoints.approve(created);
    await this.services.saveSettings();
    this.update();
  }

  /** Rebuilds the list and leaves the page of a profile that was just deleted. */
  private closeDeletedProfile(): void {
    this.update();
    // The settings window has no public API to leave a page; without it the page says that the profile is gone.
    (this.app as unknown as { setting?: { closePage?: () => void } }).setting?.closePage?.();
  }

  /** Lists the notes that have a chat or are shared in one; a click opens the note. */
  private renderConnectedNotes(containerEl: HTMLElement): void {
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
}
