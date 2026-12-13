import { StateEffect, StateField, type Extension } from '@codemirror/state';
import { showPanel, type EditorView, type Panel } from '@codemirror/view';
import { setIcon } from 'obsidian';
import { t } from '../i18n';
import type { ScopeSource } from '../types';

/** A session of another note that can access the note shown in an editor. */
export interface ForeignAccess {
  /** Session id. */
  sessionId: string;
  /** Session title. */
  title: string;
  /** Note the session belongs to. */
  originTitle: string;
  /** How this note got into the session's scope. */
  source: ScopeSource;
  /** The agent is working in that session right now. */
  running: boolean;
}

/** Callbacks of the access banner. */
export interface AccessPanelActions {
  /** Shows the session in the chat. */
  openSession(sessionId: string): void;
  /** Removes the note from the session's scope. */
  revoke(sessionId: string, view: EditorView): void;
}

/** Replaces the list of foreign sessions shown in an editor. */
export const setForeignAccessEffect = StateEffect.define<ForeignAccess[]>();

const foreignAccessField = StateField.define<ForeignAccess[]>({
  create: () => [],
  update(value, tr) {
    for (const effect of tr.effects) {
      if (effect.is(setForeignAccessEffect)) {
        return effect.value;
      }
    }
    return value;
  },
});

/**
 * Tells whether two banner states are equal, so the bridge only dispatches real changes.
 *
 * @param a - Current list.
 * @param b - New list.
 * @returns `true` if nothing visible would change.
 */
export function sameForeignAccess(a: readonly ForeignAccess[], b: readonly ForeignAccess[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Reads the banner state of an editor.
 *
 * @param view - The editor.
 * @returns The sessions currently shown.
 */
export function foreignAccessOf(view: EditorView): ForeignAccess[] {
  return view.state.field(foreignAccessField, false) ?? [];
}

/**
 * A slim banner at the top of a note that another chat session can access
 * (shared via a link request or by the user). It names the session and
 * offers to open it or to revoke the access. Nothing is written to the note.
 *
 * @param actions - Button callbacks.
 * @returns The CodeMirror extension.
 */
export function foreignAccessPanel(actions: AccessPanelActions): Extension {
  return [
    foreignAccessField,
    showPanel.from(foreignAccessField, (entries) => (entries.length === 0 ? null : (view: EditorView): Panel => ({ dom: buildPanel(view, entries, actions), top: true }))),
  ];
}

function buildPanel(view: EditorView, entries: ForeignAccess[], actions: AccessPanelActions): HTMLElement {
  const dom = document.createElement('div');
  dom.className = 'sa-access-banner';
  dom.setAttribute('role', 'region');
  dom.setAttribute('aria-label', t('access.banner.aria'));
  for (const entry of entries) {
    const row = dom.createDiv({ cls: 'sa-access-banner__row' });
    setIcon(row.createSpan({ cls: 'sa-access-banner__icon', attr: { 'aria-hidden': 'true' } }), entry.running ? 'bot' : 'shield-check');
    const text = row.createDiv({ cls: 'sa-access-banner__text' });
    text.createSpan({ text: entry.running ? t('access.banner.running') : t('access.banner.has') });
    text.createEl('strong', { text: entry.originTitle });
    const how = entry.source === 'link-request' ? t('access.banner.viaLink') : t('access.banner.viaUser');
    text.createSpan({ cls: 'sa-access-banner__meta', text: ` · ${entry.title} · ${how}` });
    const buttons = row.createDiv({ cls: 'sa-access-banner__actions' });
    const open = buttons.createEl('button', { cls: 'sa-btn sa-btn--ghost sa-btn--small', attr: { type: 'button' } });
    setIcon(open.createSpan({ cls: 'sa-btn__icon' }), 'message-circle');
    open.createSpan({ cls: 'sa-btn__label', text: t('access.banner.open') });
    open.addEventListener('click', () => actions.openSession(entry.sessionId));
    const revoke = buttons.createEl('button', { cls: 'sa-btn sa-btn--ghost sa-btn--small', attr: { type: 'button', 'aria-label': t('access.banner.revokeAria', { title: entry.originTitle }) } });
    setIcon(revoke.createSpan({ cls: 'sa-btn__icon' }), 'shield-off');
    revoke.createSpan({ cls: 'sa-btn__label', text: t('access.banner.revoke') });
    revoke.addEventListener('click', () => actions.revoke(entry.sessionId, view));
  }
  return dom;
}
