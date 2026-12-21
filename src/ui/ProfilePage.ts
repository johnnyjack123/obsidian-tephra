import { debounce, Notice, SecretComponent, SettingGroup, SettingPage, type App } from 'obsidian';
import { detectContextWindow } from '../agent/AgentRunner';
import { formatNumber, t, type MessageKey } from '../i18n';
import { createProvider } from '../llm/factory';
import { isInsecureRemote } from '../llm/http';
import type { PluginServices } from '../services/PluginServices';
import { effectiveEffort, effortLevels, type EffortSetting, type ProviderKind, type ProviderProfile, type ToolMode } from '../settings';
import { ConfirmModal } from './modals';

const EFFORT_KEYS: Record<EffortSetting, MessageKey> = {
  default: 'settings.profile.effort.default',
  none: 'effort.none',
  low: 'effort.low',
  medium: 'effort.medium',
  high: 'effort.high',
  xhigh: 'effort.xhigh',
  max: 'effort.max',
};

/** How the profile page tells the settings tab about changes. */
export interface ProfilePageHost {
  /** Rebuilds the profile list, whose entries show name, type, model and approval. */
  refreshList(): void;
  /** Leaves the page after its profile was deleted. */
  closeDeleted(): void;
}

/**
 * The settings of one model profile, opened from the profile list of the
 * settings tab. Rendered imperatively: the rows depend on the profile's type
 * and approval, and the page stays usable while its profile is renamed.
 */
export class ProfilePage extends SettingPage {
  private readonly refreshList: () => void;

  /**
   * @param app - The Obsidian app.
   * @param services - Plugin services.
   * @param profileId - Id of the profile shown; looked up again on every render.
   * @param host - The settings tab.
   */
  constructor(
    private readonly app: App,
    private readonly services: PluginServices,
    private readonly profileId: string,
    private readonly host: ProfilePageHost,
  ) {
    super();
    this.containerEl.addClass('tephra-settings');
    // Typing a name or model refreshes the list once the user pauses, not on every key.
    this.refreshList = debounce(() => host.refreshList(), 400, true);
  }

  /** Renders the profile's settings, or a note if it was deleted meanwhile. */
  display(): void {
    const el = this.containerEl;
    el.empty();
    const settings = this.services.settings();
    const profile = settings.profiles.find((candidate) => candidate.id === this.profileId);
    if (!profile) {
      el.createDiv({ cls: 'setting-item-description', text: t('settings.profile.deleted') });
      return;
    }
    const save = async (): Promise<void> => {
      await this.services.saveSettings();
      this.refreshList();
    };
    this.renderConnection(new SettingGroup(el), profile, save);
    this.renderBehavior(new SettingGroup(el), profile, save);
    this.renderActions(new SettingGroup(el), profile, save);
  }

  private renderConnection(group: SettingGroup, profile: ProviderProfile, save: () => Promise<void>): void {
    if (!this.services.endpoints.isApproved(profile)) {
      // Changed outside the settings of this device: show where requests would go before anything is sent.
      group.addSetting((setting) => {
        setting
          .setName(t('settings.profile.unapproved.title'))
          .setDesc(t('settings.profile.unapproved', { url: profile.baseUrl || '—' }))
          .setClass('mod-warning')
          .addButton((buttonComponent) =>
            buttonComponent
              .setDestructive()
              .setCta()
              .setButtonText(t('settings.profile.approve'))
              .onClick(() => {
                this.services.endpoints.approve(profile);
                this.display();
                this.host.refreshList();
              }),
          );
      });
    }
    group.addSetting((setting) => {
      setting.setName(t('settings.profile.name')).addText((text) =>
        text.setValue(profile.name).onChange(async (value) => {
          profile.name = value.trim() || t('settings.profile.fallbackName');
          await save();
        }),
      );
    });
    group.addSetting((setting) => {
      setting.setName(t('settings.profile.kind')).addDropdown((dropdown) =>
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
    });
    group.addSetting((setting) => {
      setting
        .setName(t('settings.profile.url'))
        .setDesc(profile.kind === 'anthropic' ? t('settings.profile.url.anthropic') : t('settings.profile.url.openai'))
        .addText((text) =>
          text.setValue(profile.baseUrl).onChange(async (value) => {
            profile.baseUrl = value.trim();
            // Typed on this device: requests may go there.
            this.services.endpoints.approve(profile);
            setting.descEl.toggleClass('mod-warning', isInsecureRemote(profile.baseUrl));
            this.services.runner.resetContextWindows();
            await save();
          }),
        );
      if (isInsecureRemote(profile.baseUrl)) {
        setting.descEl.addClass('mod-warning');
        setting.setDesc(t('settings.profile.url.insecure'));
      }
    });
    group.addSetting((setting) => {
      setting
        .setName(t('settings.profile.model'))
        .setDesc(profile.kind === 'anthropic' ? t('settings.profile.model.anthropic') : t('settings.profile.model.openai'))
        .addText((text) =>
          text.setValue(profile.model).onChange(async (value) => {
            profile.model = value.trim();
            await save();
          }),
        );
    });
    group.addSetting((setting) => {
      setting
        .setName(t('settings.profile.key'))
        .setDesc(t('settings.profile.key.description'))
        .addComponent((el) =>
          new SecretComponent(this.app, el).setValue(profile.apiKeySecret).onChange(async (value) => {
            profile.apiKeySecret = value ?? '';
            this.services.endpoints.approve(profile);
            await save();
          }),
        );
    });
  }

  private renderBehavior(group: SettingGroup, profile: ProviderProfile, save: () => Promise<void>): void {
    group.addSetting((setting) => {
      setting.setName(t('settings.profile.maxTokens')).addText((text) =>
        text.setValue(String(profile.maxTokens)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed) && parsed >= 256) {
            profile.maxTokens = Math.min(parsed, 128000);
            await save();
          }
        }),
      );
    });
    group.addSetting((setting) => {
      setting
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
              setting.setDesc(`${t('settings.profile.context.description')} ${message}`);
            }),
        );
    });
    group.addSetting((setting) => {
      setting
        .setName(t('settings.profile.prune'))
        .setDesc(t('settings.profile.prune.description'))
        .addToggle((toggle) =>
          toggle.setValue(profile.pruneOldNotes).onChange(async (value) => {
            profile.pruneOldNotes = value;
            await save();
          }),
        );
    });
    group.addSetting((setting) => {
      setting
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
    });

    if (profile.kind === 'openai-compatible') {
      group.addSetting((setting) => {
        setting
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
      });
      group.addSetting((setting) => {
        setting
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
      });
    } else {
      group.addSetting((setting) => {
        setting
          .setName(t('settings.profile.fallback'))
          .setDesc(t('settings.profile.fallback.description'))
          .addToggle((toggle) =>
            toggle.setValue(profile.refusalFallback).onChange(async (value) => {
              profile.refusalFallback = value;
              await save();
            }),
          );
      });
      group.addSetting((setting) => {
        setting
          .setName(t('settings.profile.nativeWeb'))
          .setDesc(t('settings.profile.nativeWeb.description'))
          .addToggle((toggle) =>
            toggle.setValue(profile.nativeWebSearch).onChange(async (value) => {
              profile.nativeWebSearch = value;
              await save();
            }),
          );
      });
    }
  }

  private renderActions(group: SettingGroup, profile: ProviderProfile, save: () => Promise<void>): void {
    const settings = this.services.settings();
    group.addSetting((actions) => {
      if (settings.defaultProfileId !== profile.id) {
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
          buttonComponent
            .setDestructive()
            .setButtonText(t('settings.profile.delete'))
            .onClick(() => {
              new ConfirmModal(this.app, t('settings.profile.delete.confirmTitle', { name: profile.name }), t('settings.profile.delete.confirmText'), t('settings.profile.delete'), () => {
                void this.deleteProfile(profile, save);
              }).open();
            }),
        );
      }
    });
  }

  private async deleteProfile(profile: ProviderProfile, save: () => Promise<void>): Promise<void> {
    const settings = this.services.settings();
    settings.profiles = settings.profiles.filter((candidate) => candidate.id !== profile.id);
    if (settings.defaultProfileId === profile.id) {
      settings.defaultProfileId = settings.profiles[0].id;
    }
    await save();
    // Shows the deleted state in case the page cannot be left automatically.
    this.display();
    this.host.closeDeleted();
  }
}
