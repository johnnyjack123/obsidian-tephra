import { Notice, PluginSettingTab, SecretComponent, Setting, type App, type Plugin } from 'obsidian';
import { newId } from '../core/session';
import { createProvider } from '../llm/factory';
import { isInsecureRemote } from '../llm/http';
import type { PluginServices } from '../services/PluginServices';
import { DEFAULT_PROFILES, type EffortSetting, type ProviderKind, type ProviderProfile, type ToolMode } from '../settings';
import type { SessionMode } from '../types';
import { ConfirmModal } from './modals';

const PRESETS: Array<{ id: string; label: string; make: () => Omit<ProviderProfile, 'id'> }> = [
  { id: 'llamacpp', label: 'llama.cpp (lokal)', make: () => ({ ...DEFAULT_PROFILES[0] }) },
  { id: 'anthropic', label: 'Anthropic', make: () => ({ ...DEFAULT_PROFILES[1] }) },
  { id: 'openrouter', label: 'OpenRouter', make: () => ({ ...DEFAULT_PROFILES[2] }) },
  {
    id: 'custom',
    label: 'OpenAI-kompatibel (Strata, LM Studio, Ollama, …)',
    make: () => ({ ...DEFAULT_PROFILES[0], name: 'Eigener Server', baseUrl: 'http://127.0.0.1:1234/v1' }),
  },
];

/** The plugin's settings tab. */
export class ScopedAgentSettingTab extends PluginSettingTab {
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
    containerEl.addClass('sa-settings');
    const settings = this.services.settings();
    const save = async (): Promise<void> => {
      await this.services.saveSettings();
    };

    new Setting(containerEl).setName('Modelle').setHeading();
    containerEl.createEl('p', {
      cls: 'setting-item-description',
      text: 'API-Schlüssel liegen im Schlüsselbund von Obsidian (Secret Storage), nicht in den Plugin-Daten. Der Agent erhält nur Notizen, die du ausdrücklich freigibst.',
    });

    for (const profile of settings.profiles) {
      this.renderProfile(containerEl, profile, save);
    }

    let presetId = PRESETS[0].id;
    new Setting(containerEl)
      .setName('Profil hinzufügen')
      .addDropdown((dropdown) => {
        for (const preset of PRESETS) {
          dropdown.addOption(preset.id, preset.label);
        }
        dropdown.setValue(presetId).onChange((value) => {
          presetId = value;
        });
      })
      .addButton((buttonComponent) =>
        buttonComponent.setButtonText('Hinzufügen').onClick(async () => {
          const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0];
          settings.profiles.push({ ...preset.make(), id: newId('profile'), apiKeySecret: '' });
          await save();
          this.display();
        }),
      );

    new Setting(containerEl).setName('Sicherheit').setHeading();
    new Setting(containerEl)
      .setName('Standardmodus für neue Sitzungen')
      .setDesc('Feedback: nur lesen. Vorschläge: Änderungen musst du annehmen. Freizügig: Änderungen werden direkt übernommen und markiert.')
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ feedback: 'Feedback', propose: 'Vorschläge', permissive: 'Freizügig' })
          .setValue(settings.defaultMode)
          .onChange(async (value) => {
            settings.defaultMode = value as SessionMode;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName('Löschgrenze (Anteil)')
      .setDesc('Löscht eine Änderung mehr als diesen Anteil der Notiz, musst du sie im Chat bestätigen.')
      .addSlider((slider) =>
        slider
          .setLimits(5, 100, 5)
          .setValue(Math.round(settings.guard.maxDeletionRatio * 100))
          .setDynamicTooltip()
          .onChange(async (value) => {
            settings.guard.maxDeletionRatio = value / 100;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName('Löschgrenze (Zeichen)')
      .setDesc('Löscht eine Änderung mehr Zeichen, ist eine Bestätigung nötig.')
      .addText((text) =>
        text.setValue(String(settings.guard.maxDeletedChars)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed) && parsed >= 0) {
            settings.guard.maxDeletedChars = parsed;
            await save();
          }
        }),
      );
    new Setting(containerEl)
      .setName('Frontmatter-Änderungen bestätigen')
      .addToggle((toggle) =>
        toggle.setValue(settings.guard.confirmFrontmatter).onChange(async (value) => {
          settings.guard.confirmFrontmatter = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName('Entfernen von Links bestätigen')
      .addToggle((toggle) =>
        toggle.setValue(settings.guard.confirmLinkRemoval).onChange(async (value) => {
          settings.guard.confirmLinkRemoval = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName('Max. Schritte pro Nachricht')
      .setDesc('So oft darf der Agent pro Nachricht Werkzeuge aufrufen, bevor er anhält.')
      .addSlider((slider) =>
        slider
          .setLimits(1, 40, 1)
          .setValue(settings.maxSteps)
          .setDynamicTooltip()
          .onChange(async (value) => {
            settings.maxSteps = value;
            await save();
          }),
      );
    new Setting(containerEl)
      .setName('Ursprungsnotiz automatisch mitsenden')
      .setDesc('Sendet die freigegebene Notiz mit der Nachricht, wenn der Agent ihre aktuelle Fassung noch nicht kennt. Spart einen Schritt, besonders bei lokalen Modellen.')
      .addToggle((toggle) =>
        toggle.setValue(settings.autoAttachOrigin).onChange(async (value) => {
          settings.autoAttachOrigin = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName('Max. Zeichen pro Lesevorgang')
      .setDesc('Längere Notizen liest der Agent in Abschnitten.')
      .addText((text) =>
        text.setValue(String(settings.maxNoteChars)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          if (Number.isFinite(parsed) && parsed >= 2000) {
            settings.maxNoteChars = parsed;
            await save();
          }
        }),
      );

    new Setting(containerEl).setName('Anzeige').setHeading();
    new Setting(containerEl).setName('Änderungen des Agenten hervorheben').addToggle((toggle) =>
      toggle.setValue(settings.showChanges).onChange(async (value) => {
        settings.showChanges = value;
        await save();
      }),
    );
    new Setting(containerEl).setName('Kommentare ausgeklappt anzeigen').addToggle((toggle) =>
      toggle.setValue(settings.commentsExpanded).onChange(async (value) => {
        settings.commentsExpanded = value;
        await save();
      }),
    );
    new Setting(containerEl)
      .setName('Ping-Dauer (Sekunden)')
      .addSlider((slider) =>
        slider
          .setLimits(10, 600, 10)
          .setValue(settings.pingSeconds)
          .setDynamicTooltip()
          .onChange(async (value) => {
            settings.pingSeconds = value;
            await save();
          }),
      );
    new Setting(containerEl).setName('Name des Agenten').setDesc('Erscheint am Cursor und an Kommentaren.').addText((text) =>
      text.setValue(settings.agentName).onChange(async (value) => {
        settings.agentName = value.trim().slice(0, 30) || 'Agent';
        await save();
      }),
    );
    new Setting(containerEl)
      .setName('Ansicht folgt dem Agenten')
      .setDesc('Scrollt offene Notizen zum Cursor des Agenten.')
      .addToggle((toggle) =>
        toggle.setValue(settings.followAgent).onChange(async (value) => {
          settings.followAgent = value;
          await save();
        }),
      );
    new Setting(containerEl)
      .setName('Schaltfläche „Fragen“ an Markierungen')
      .setDesc('Zeigt neben markiertem Text eine Schaltfläche, die die Stelle an den Chat hängt. Alternativ: Rechtsklick → „Agent zu dieser Stelle fragen“ oder der Befehl dazu, dem du ein Tastenkürzel geben kannst.')
      .addToggle((toggle) =>
        toggle.setValue(settings.selectionButton).onChange(async (value) => {
          settings.selectionButton = value;
          await save();
        }),
      );

    new Setting(containerEl).setName('Daten').setHeading();
    new Setting(containerEl)
      .setName('Sitzungen gelöschter Notizen entfernen')
      .addButton((buttonComponent) =>
        buttonComponent.setButtonText('Aufräumen').onClick(async () => {
          const orphans = this.services.sessions.all().filter((session) => !this.services.notes.getFile(session.originPath));
          for (const session of orphans) {
            await this.services.sessions.delete(session.id);
          }
          new Notice(`${orphans.length} Sitzung(en) entfernt.`);
        }),
      );
    new Setting(containerEl)
      .setName('Alle Sitzungen löschen')
      .setDesc('Löscht Verläufe, Kommentare, Pings und Vorschläge. Notizen bleiben unverändert.')
      .addButton((buttonComponent) =>
        buttonComponent
          .setButtonText('Alle löschen')
          .setWarning()
          .onClick(() => {
            new ConfirmModal(this.app, 'Alle Sitzungen löschen?', 'Das lässt sich nicht rückgängig machen.', 'Alle löschen', () => {
              void (async () => {
                for (const session of this.services.sessions.all()) {
                  this.services.runner.stop(session.id);
                  await this.services.sessions.delete(session.id);
                }
                this.services.bridge.refreshAll();
                new Notice('Alle Sitzungen gelöscht.');
              })();
            }).open();
          }),
      );
  }

  private renderProfile(containerEl: HTMLElement, profile: ProviderProfile, save: () => Promise<void>): void {
    const settings = this.services.settings();
    const isDefault = settings.defaultProfileId === profile.id;
    const card = containerEl.createEl('details', { cls: 'sa-settings-profile' });
    const summary = card.createEl('summary');
    summary.createSpan({ cls: 'sa-settings-profile__name', text: profile.name });
    summary.createSpan({ cls: 'sa-badge sa-badge--neutral', text: profile.kind === 'anthropic' ? 'Anthropic' : 'OpenAI-kompatibel' });
    if (isDefault) {
      summary.createSpan({ cls: 'sa-badge sa-badge--agent', text: 'Standard' });
    }

    new Setting(card).setName('Name').addText((text) =>
      text.setValue(profile.name).onChange(async (value) => {
        profile.name = value.trim() || 'Profil';
        await save();
      }),
    );
    new Setting(card)
      .setName('Schnittstelle')
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ 'openai-compatible': 'OpenAI-kompatibel (llama.cpp, OpenRouter, Strata, …)', anthropic: 'Anthropic Messages API' })
          .setValue(profile.kind)
          .onChange(async (value) => {
            profile.kind = value as ProviderKind;
            await save();
            this.display();
          }),
      );
    const urlSetting = new Setting(card)
      .setName('Basis-URL')
      .setDesc(profile.kind === 'anthropic' ? 'Standard: https://api.anthropic.com' : 'Endpunkt mit /v1, z. B. http://127.0.0.1:8080/v1 (llama-server).')
      .addText((text) =>
        text.setValue(profile.baseUrl).onChange(async (value) => {
          profile.baseUrl = value.trim();
          urlSetting.descEl.toggleClass('mod-warning', isInsecureRemote(profile.baseUrl));
          await save();
        }),
      );
    if (isInsecureRemote(profile.baseUrl)) {
      urlSetting.descEl.addClass('mod-warning');
      urlSetting.setDesc('Achtung: unverschlüsselte Verbindung zu einem entfernten Server. Notizinhalte und Schlüssel wären mitlesbar.');
    }
    new Setting(card)
      .setName('Modell')
      .setDesc(profile.kind === 'anthropic' ? 'Z. B. claude-opus-5-5 oder claude-sonnet-5-5.' : 'Bei llama.cpp kann das Feld leer bleiben; bei OpenRouter z. B. „anbieter/modell“.')
      .addText((text) =>
        text.setValue(profile.model).onChange(async (value) => {
          profile.model = value.trim();
          await save();
        }),
      );
    new Setting(card)
      .setName('API-Schlüssel')
      .setDesc('Wähle oder erstelle einen Eintrag im Schlüsselbund. Leer lassen, wenn der Server keinen Schlüssel braucht.')
      .addComponent((el) =>
        new SecretComponent(this.app, el).setValue(profile.apiKeySecret).onChange(async (value) => {
          profile.apiKeySecret = value ?? '';
          await save();
        }),
      );
    new Setting(card).setName('Max. Ausgabe-Tokens').addText((text) =>
      text.setValue(String(profile.maxTokens)).onChange(async (value) => {
        const parsed = Number.parseInt(value, 10);
        if (Number.isFinite(parsed) && parsed >= 256) {
          profile.maxTokens = Math.min(parsed, 128000);
          await save();
        }
      }),
    );

    if (profile.kind === 'openai-compatible') {
      new Setting(card)
        .setName('Temperatur')
        .setDesc('Leer lassen für den Standard des Servers.')
        .addText((text) =>
          text.setValue(profile.temperature === null ? '' : String(profile.temperature)).onChange(async (value) => {
            const trimmed = value.trim().replace(',', '.');
            const parsed = Number.parseFloat(trimmed);
            profile.temperature = trimmed === '' || !Number.isFinite(parsed) ? null : Math.min(2, Math.max(0, parsed));
            await save();
          }),
        );
      new Setting(card)
        .setName('Werkzeugaufrufe')
        .setDesc('„Nativ“ nutzt Function Calling (llama-server mit --jinja). „JSON im Text“ ist ein Ersatz für Modelle ohne Werkzeugunterstützung.')
        .addDropdown((dropdown) =>
          dropdown
            .addOptions({ native: 'Nativ', json: 'JSON im Text' })
            .setValue(profile.toolMode)
            .onChange(async (value) => {
              profile.toolMode = value as ToolMode;
              await save();
            }),
        );
    } else {
      new Setting(card)
        .setName('Denkaufwand (effort)')
        .setDesc('Mehr Aufwand = gründlicher, aber langsamer und teurer.')
        .addDropdown((dropdown) =>
          dropdown
            .addOptions({ default: 'Modell-Standard', low: 'Niedrig', medium: 'Mittel', high: 'Hoch', xhigh: 'Sehr hoch', max: 'Maximal' })
            .setValue(profile.effort)
            .onChange(async (value) => {
              profile.effort = value as EffortSetting;
              await save();
            }),
        );
      new Setting(card)
        .setName('Ersatzmodell bei Ablehnung')
        .setDesc('Lehnt das Modell eine Anfrage aus Sicherheitsgründen ab, versucht die API es automatisch mit einem Ersatzmodell (nur api.anthropic.com).')
        .addToggle((toggle) =>
          toggle.setValue(profile.refusalFallback).onChange(async (value) => {
            profile.refusalFallback = value;
            await save();
          }),
        );
    }

    const actions = new Setting(card);
    if (!isDefault) {
      actions.addButton((buttonComponent) =>
        buttonComponent.setButtonText('Als Standard').onClick(async () => {
          settings.defaultProfileId = profile.id;
          await save();
          this.display();
        }),
      );
    }
    actions.addButton((buttonComponent) =>
      buttonComponent.setButtonText('Verbindung testen').onClick(async () => {
        buttonComponent.setDisabled(true);
        try {
          const provider = createProvider(this.app, profile);
          const result = await provider.complete({
            system: 'You are a connection test. Reply with the single word OK.',
            history: [{ id: 'test', createdAt: Date.now(), role: 'user', text: 'Connection test', context: '', embeddedPaths: [] }],
            tools: [],
            epoch: 0,
            handles: {},
          });
          new Notice(`Verbindung zu „${profile.name}“ funktioniert. Antwort: ${result.text.slice(0, 60) || '(leer)'}`);
        } catch (error) {
          new Notice(error instanceof Error ? error.message : 'Verbindung fehlgeschlagen.', 8000);
        } finally {
          buttonComponent.setDisabled(false);
        }
      }),
    );
    if (settings.profiles.length > 1) {
      actions.addButton((buttonComponent) =>
        buttonComponent
          .setButtonText('Löschen')
          .setWarning()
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
