import { MarkdownRenderer, type Component } from 'obsidian';
import { sanitizeChatMarkdown } from '../core/markdownSafety';
import { shorten } from '../core/text';
import type { AssistantMessage, ChatMessage, ConsentMessage, ConsentStatus, EventMessage, Session, ToolMessage, UserMessage } from '../types';
import type { PluginServices } from '../services/PluginServices';
import { badge, button, formatTime, icon, noteTitle } from './dom';

/** Context passed to the message renderers. */
export interface MessageRenderContext {
  /** Plugin services. */
  services: PluginServices;
  /** Session the messages belong to. */
  session: Session;
  /** Owner of rendered Markdown children. */
  component: Component;
}

/**
 * Computes a key that changes whenever a message must be re-rendered.
 *
 * @param message - Chat message.
 * @returns Render key.
 */
export function messageKey(message: ChatMessage): string {
  switch (message.role) {
    case 'user':
      return `u:${message.text.length}`;
    case 'assistant':
      return `a:${message.text.length}`;
    case 'tool':
      return `t:${message.summary}:${message.isError}`;
    case 'event':
      return `e:${message.text}`;
    case 'consent':
      return `c:${message.status}`;
  }
}

/**
 * Renders one chat entry into a new element.
 *
 * @param ctx - Render context.
 * @param message - The entry.
 * @returns The element, or `null` for entries without visible output.
 */
export function renderMessage(ctx: MessageRenderContext, message: ChatMessage): HTMLElement | null {
  switch (message.role) {
    case 'user':
      return renderUser(ctx, message);
    case 'assistant':
      return renderAssistant(ctx, message);
    case 'tool':
      return renderTool(ctx, message);
    case 'event':
      return renderEvent(message);
    case 'consent':
      return renderConsent(ctx, message);
  }
}

function renderUser(ctx: MessageRenderContext, message: UserMessage): HTMLElement {
  const el = createDiv({ cls: 'sa-msg sa-msg--user' });
  if (message.references && message.references.length > 0) {
    const list = el.createDiv({ cls: 'sa-msg__refs', attr: { role: 'list', 'aria-label': 'Angehängte Stellen' } });
    for (const reference of message.references) {
      const chip = list.createEl('button', { cls: 'sa-chip sa-chip--compact', attr: { type: 'button', role: 'listitem', title: 'In der Notiz zeigen' } });
      icon(chip, 'text-quote', 'sa-chip__icon');
      chip.createSpan({ cls: 'sa-chip__text', text: `„${shorten(reference.anchor.exact.replace(/\s+/g, ' ').trim(), 60)}“` });
      if (reference.path !== ctx.session.originPath) {
        chip.createSpan({ cls: 'sa-chip__meta', text: noteTitle(reference.path) });
      }
      chip.addEventListener('click', () => {
        void ctx.services.bridge.reveal({ path: reference.path, anchor: reference.anchor });
      });
    }
  }
  el.createDiv({ cls: 'sa-msg__bubble', text: message.text });
  el.createDiv({ cls: 'sa-msg__time', text: formatTime(message.createdAt) });
  return el;
}

function renderAssistant(ctx: MessageRenderContext, message: AssistantMessage): HTMLElement | null {
  if (!message.text.trim()) {
    return null;
  }
  const el = createDiv({ cls: 'sa-msg sa-msg--assistant' });
  const header = el.createDiv({ cls: 'sa-msg__header' });
  icon(header, 'bot', 'sa-msg__avatar');
  header.createSpan({ cls: 'sa-msg__author', text: ctx.services.settings().agentName || 'Agent' });
  header.createSpan({ cls: 'sa-msg__time', text: formatTime(message.createdAt) });
  const body = el.createDiv({ cls: 'sa-msg__body markdown-rendered' });
  void MarkdownRenderer.render(ctx.services.app, sanitizeChatMarkdown(message.text), body, ctx.session.originPath, ctx.component).then(() => {
    // Defense in depth: drop anything that could load remote content.
    body.querySelectorAll('img, iframe, video, audio, object, embed, script').forEach((node) => node.remove());
  });
  body.addEventListener('click', (event) => {
    const target = event.target instanceof HTMLElement ? event.target.closest('a.internal-link') : null;
    if (target instanceof HTMLAnchorElement) {
      event.preventDefault();
      const href = target.getAttribute('data-href') ?? target.getAttribute('href') ?? '';
      void ctx.services.app.workspace.openLinkText(href, ctx.session.originPath, false);
    }
  });
  return el;
}

function renderTool(ctx: MessageRenderContext, message: ToolMessage): HTMLElement {
  const el = createDiv({ cls: `sa-activity${message.isError ? ' is-error' : ''}` });
  icon(el, message.icon || 'wrench', 'sa-activity__icon');
  el.createSpan({ cls: 'sa-activity__text', text: message.summary });
  const target = message.target;
  if (target) {
    button(el, { icon: 'arrow-up-right', ariaLabel: 'In der Notiz zeigen', variant: 'ghost', cls: 'sa-activity__jump', title: 'In der Notiz zeigen' }, () => {
      void ctx.services.bridge.reveal(target);
    });
  }
  return el;
}

function renderEvent(message: EventMessage): HTMLElement {
  const el = createDiv({ cls: `sa-notice sa-notice--${message.tone}`, attr: { role: message.tone === 'error' ? 'alert' : 'status' } });
  icon(el, message.tone === 'error' ? 'circle-alert' : message.tone === 'warning' ? 'triangle-alert' : 'info', 'sa-notice__icon');
  el.createSpan({ cls: 'sa-notice__text', text: message.text });
  return el;
}

function statusText(message: ConsentMessage): { text: string; tone: string; icon: string } {
  switch (message.status) {
    case 'granted-read':
      return { text: 'Freigegeben: nur lesen', tone: 'success', icon: 'eye' };
    case 'granted-write':
      return { text: 'Freigegeben: lesen & bearbeiten', tone: 'success', icon: 'pencil' };
    case 'approved':
      return { text: 'Zugelassen', tone: 'warning', icon: 'check' };
    case 'denied':
      return { text: 'Abgelehnt', tone: 'neutral', icon: 'x' };
    case 'cancelled':
      return { text: 'Abgebrochen', tone: 'neutral', icon: 'circle-slash' };
    default:
      return { text: 'Wartet auf deine Entscheidung', tone: 'agent', icon: 'hourglass' };
  }
}

function renderConsent(ctx: MessageRenderContext, message: ConsentMessage): HTMLElement {
  const pending = message.status === 'pending';
  const el = createDiv({ cls: `sa-consent sa-consent--${message.kind}${pending ? ' is-pending' : ''}`, attr: { role: 'group' } });
  const header = el.createDiv({ cls: 'sa-consent__header' });
  const decide = (status: ConsentStatus): void => ctx.services.runner.resolveConsent(ctx.session, message.id, status);
  const title = noteTitle(message.path);

  if (message.kind === 'origin') {
    icon(header, 'shield-check', 'sa-consent__icon');
    header.createSpan({ cls: 'sa-consent__title', text: 'Notiz für den Agenten freigeben?' });
    const text = el.createDiv({ cls: 'sa-consent__text' });
    text.appendText('Der Agent erhält Zugriff auf ');
    text.createEl('strong', { text: title });
    text.appendText(' – und nur darauf. Weitere Notizen gibst du einzeln frei.');
    if (pending) {
      const actions = el.createDiv({ cls: 'sa-consent__actions' });
      const readFirst = ctx.session.mode === 'feedback';
      button(actions, { label: 'Lesen & bearbeiten', icon: 'pencil', variant: readFirst ? 'secondary' : 'primary' }, () => decide('granted-write'));
      button(actions, { label: 'Nur lesen', icon: 'eye', variant: readFirst ? 'primary' : 'secondary' }, () => decide('granted-read'));
      button(actions, { label: 'Abbrechen', variant: 'ghost' }, () => decide('cancelled'));
    }
  } else if (message.kind === 'link') {
    icon(header, 'link', 'sa-consent__icon');
    header.createSpan({ cls: 'sa-consent__title', text: 'Zugriff auf verlinkte Notiz?' });
    const text = el.createDiv({ cls: 'sa-consent__text' });
    text.appendText('Der Agent möchte ');
    text.createEl('strong', { text: title });
    text.appendText(message.requestedAccess === 'write' ? ' lesen und bearbeiten' : ' lesen');
    if (message.fromPath) {
      text.appendText(` (verlinkt in „${noteTitle(message.fromPath)}“)`);
    }
    text.appendText('.');
    if (message.reason) {
      el.createDiv({ cls: 'sa-consent__reason', text: message.reason });
    }
    button(el, { label: 'Notiz selbst ansehen', icon: 'file-search', variant: 'ghost', cls: 'sa-consent__peek' }, () => {
      void ctx.services.app.workspace.openLinkText(message.path, '', 'tab');
    });
    if (pending) {
      const actions = el.createDiv({ cls: 'sa-consent__actions' });
      const wantsWrite = message.requestedAccess === 'write';
      button(actions, { label: 'Nur lesen', icon: 'eye', variant: wantsWrite ? 'secondary' : 'primary' }, () => decide('granted-read'));
      button(actions, { label: 'Lesen & bearbeiten', icon: 'pencil', variant: wantsWrite ? 'primary' : 'secondary' }, () => decide('granted-write'));
      button(actions, { label: 'Ablehnen', icon: 'x', variant: 'ghost' }, () => decide('denied'));
    }
  } else if (message.edit) {
    const edit = message.edit;
    icon(header, 'triangle-alert', 'sa-consent__icon sa-consent__icon--warning');
    header.createSpan({ cls: 'sa-consent__title', text: 'Riskante Änderung bestätigen' });
    const text = el.createDiv({ cls: 'sa-consent__text' });
    text.appendText('Der Agent möchte ');
    text.createEl('strong', { text: noteTitle(edit.path) });
    text.appendText(' so ändern, dass eine Bestätigung nötig ist:');
    const list = el.createEl('ul', { cls: 'sa-consent__reasons' });
    for (const reason of edit.reasons) {
      list.createEl('li', { text: reason });
    }
    if (edit.summary) {
      el.createDiv({ cls: 'sa-consent__reason', text: edit.summary });
    }
    const details = el.createEl('details', { cls: 'sa-diff' });
    details.createEl('summary', { text: `${edit.hunks.length} ${edit.hunks.length === 1 ? 'Ersetzung' : 'Ersetzungen'} ansehen` });
    for (const hunk of edit.hunks) {
      const block = details.createDiv({ cls: 'sa-diff__hunk' });
      if (hunk.oldText) {
        block.createDiv({ cls: 'sa-diff__line sa-diff__line--delete', text: shorten(hunk.oldText, 1200) });
      }
      block.createDiv({ cls: 'sa-diff__line sa-diff__line--insert', text: hunk.newText ? shorten(hunk.newText, 1200) : '(nichts)' });
    }
    if (pending) {
      const actions = el.createDiv({ cls: 'sa-consent__actions' });
      button(actions, { label: 'Ablehnen', icon: 'x', variant: 'primary' }, () => decide('denied'));
      button(actions, { label: 'Trotzdem zulassen', icon: 'check', variant: 'danger' }, () => decide('approved'));
    }
  }

  if (!pending) {
    const status = statusText(message);
    const footer = el.createDiv({ cls: 'sa-consent__status' });
    icon(footer, status.icon);
    badge(footer, status.text, status.tone);
  }
  return el;
}
