import { Notice, setIcon } from 'obsidian';
import { locale, t } from '../i18n';
import type { BulkAcceptResult } from '../services/AnnotationService';

/**
 * The window a node lives in: a popout window's own for a node shown there.
 * `instanceof` against that window's constructors holds in popout windows on
 * every Obsidian version, unlike a check against the main window's classes.
 *
 * @param node - Any DOM node.
 * @returns The node's window, or the main window for a node without one.
 */
export function windowOf(node: Node): typeof window {
  return node.ownerDocument?.defaultView ?? window;
}

/** Visual variants of buttons, matching the classes in styles.css. */
export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'accept' | 'reject';

/** Options for {@link button}. */
export interface ButtonOptions {
  /** Visible label; omit for an icon-only button (then `ariaLabel` is required). */
  label?: string;
  /** Lucide icon name. */
  icon?: string;
  /** Accessible label (defaults to `label`). */
  ariaLabel?: string;
  /** Visual variant. */
  variant?: ButtonVariant;
  /** Extra CSS classes. */
  cls?: string;
  /** Tooltip. */
  title?: string;
  /** Initially disabled. */
  disabled?: boolean;
}

/**
 * Creates a design-system button.
 *
 * @param parent - Container element.
 * @param options - Label, icon and variant.
 * @param onClick - Click handler; not called while disabled.
 * @returns The button element.
 */
export function button(parent: HTMLElement, options: ButtonOptions, onClick: (event: MouseEvent) => void): HTMLButtonElement {
  const iconOnly = !options.label;
  const classes = ['tephra-btn', `tephra-btn--${options.variant ?? 'secondary'}`];
  if (iconOnly) {
    classes.push('tephra-btn--icon-only');
  }
  if (options.cls) {
    classes.push(options.cls);
  }
  const el = parent.createEl('button', { cls: classes.join(' '), attr: { type: 'button', 'aria-label': options.ariaLabel ?? options.label ?? '' } });
  if (options.title) {
    el.setAttr('title', options.title);
  }
  if (options.icon) {
    setIcon(el.createSpan({ cls: 'tephra-btn__icon' }), options.icon);
  }
  if (options.label) {
    el.createSpan({ cls: 'tephra-btn__label', text: options.label });
  }
  el.disabled = options.disabled ?? false;
  el.addEventListener('click', (event) => {
    if (!el.disabled) {
      onClick(event);
    }
  });
  return el;
}

/**
 * Creates an icon element.
 *
 * @param parent - Container element.
 * @param icon - Lucide icon name.
 * @param cls - Extra CSS classes.
 * @returns The icon wrapper.
 */
export function icon(parent: HTMLElement, icon: string, cls = ''): HTMLElement {
  const el = parent.createSpan({ cls: `tephra-icon ${cls}`.trim(), attr: { 'aria-hidden': 'true' } });
  setIcon(el, icon);
  return el;
}

/**
 * Creates a small badge.
 *
 * @param parent - Container element.
 * @param text - Badge text.
 * @param variant - Visual variant (`agent`, `neutral`, `warning`, `danger`, `success`).
 * @returns The badge element.
 */
export function badge(parent: HTMLElement, text: string, variant = 'neutral'): HTMLElement {
  return parent.createSpan({ cls: `tephra-badge tephra-badge--${variant}`, text });
}

/**
 * Returns the display name of a note path.
 *
 * @param path - Vault path.
 * @returns File name without `.md`.
 */
export function noteTitle(path: string): string {
  return path.split('/').pop()?.replace(/\.md$/, '') ?? path;
}

/**
 * Formats a timestamp as a short time or date in the UI language.
 *
 * @param timestamp - Epoch milliseconds.
 * @returns E.g. `14:05` today or `12.12., 14:05` on other days.
 */
export function formatTime(timestamp: number): string {
  const date = new Date(timestamp);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleString(locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/**
 * Reports the outcome of accepting several suggestions at once, including
 * the ones held back because they touch plugin code.
 *
 * @param result - Applied and held suggestions.
 */
export function noticeAccepted(result: BulkAcceptResult): void {
  const text = t('notice.accepted', { count: result.applied });
  new Notice(result.held > 0 ? `${text} ${t('notice.heldPluginCode', { count: result.held })}` : text);
}
