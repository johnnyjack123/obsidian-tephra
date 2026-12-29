import { finishRenderMath, getLinkpath, MarkdownRenderer, Notice, renderMath, type App, type Component } from 'obsidian';
import type { CalcLine } from '../core/calculator';
import { lineDiff } from '../core/editValidator';
import { isLocalReference, isSafeLinkHref, isUnsafeAttribute, restoreNeutralized, sanitizeChatMarkdown, UNSAFE_ELEMENTS } from '../core/markdownSafety';
import { noteKindOf } from '../core/noteFiles';
import { summarizeCost } from '../core/models';
import { summarizeStats } from '../core/stats';
import { shorten } from '../core/text';
import { formatCost, formatDuration, formatNumber, formatTokens, t, tCount } from '../i18n';
import type { PluginServices } from '../services/PluginServices';
import type {
  AssistantMessage,
  CallStats,
  ChangeAnnotation,
  ChatMessage,
  ConsentMessage,
  ConsentStatus,
  EventMessage,
  PartialRead,
  ResearchItem,
  Session,
  SuggestionAnnotation,
  SummaryMessage,
  ToolMessage,
  UserMessage,
  WebLink,
} from '../types';
import { badge, button, formatTime, icon, noteTitle, noticeAccepted, windowOf } from './dom';

/** Context passed to the message renderers. */
export interface MessageRenderContext {
  /** Plugin services. */
  services: PluginServices;
  /** Session the messages belong to. */
  session: Session;
  /** Owner of rendered Markdown children. */
  component: Component;
  /** Statistics of the model calls behind each visible answer. */
  stats: Map<string, CallStats[]>;
  /** Opens the flashcards tab. */
  openCards?: () => void;
}

/**
 * Computes a key that changes whenever a message must be re-rendered.
 *
 * @param ctx - Render context.
 * @param message - Chat message.
 * @returns Render key.
 */
export function messageKey(ctx: MessageRenderContext, message: ChatMessage): string {
  switch (message.role) {
    case 'user':
      return `u:${message.text.length}`;
    case 'assistant':
      return `a:${message.text.length}:${message.research?.length ?? 0}:${message.partialReads?.length ?? 0}:${ctx.services.settings().showStats ? 's' : '-'}:${costKey(ctx.stats.get(message.id))}`;
    case 'tool':
      return `t:${message.summary}:${message.isError}:${toolState(ctx, message)}`;
    case 'event':
      return `e:${message.text}`;
    case 'consent':
      return `c:${message.status}`;
    case 'summary':
      return `s:${message.text.length}`;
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
    case 'summary':
      return renderSummary(ctx, message);
  }
}

/**
 * Renders model-written Markdown safely into an element.
 *
 * @param ctx - Render context.
 * @param markdown - Untrusted Markdown.
 * @param el - Target element (emptied first).
 * @param component - Owner of the rendered children.
 * @returns Resolves when rendering finished.
 */
export async function renderChatMarkdown(ctx: Pick<MessageRenderContext, 'services' | 'session'>, markdown: string, el: HTMLElement, component: Component): Promise<void> {
  await renderSafeMarkdown(ctx.services.app, markdown, el, ctx.session.originPath, component);
}

/**
 * Renders model-written Markdown (chat answers, flashcards) without
 * anything that could load remote content.
 *
 * @param app - The Obsidian app.
 * @param markdown - Markdown from the model.
 * @param el - Target element (emptied first).
 * @param sourcePath - Note that internal links resolve against.
 * @param component - Owner of rendered children.
 */
export async function renderSafeMarkdown(app: App, markdown: string, el: HTMLElement, sourcePath: string, component: Component): Promise<void> {
  el.empty();
  await MarkdownRenderer.render(app, sanitizeChatMarkdown(markdown), el, sourcePath, component);
  cleanRenderedMarkdown(el);
}

/**
 * Second line of defense after rendering (the sanitizer already keeps HTML,
 * images and plugin code out of the Markdown): removes elements and
 * attributes that could load remote content or run code, turns links with
 * other schemes than http(s), mailto and in-page anchors into plain text,
 * and removes the invisible neutralizers from the visible text.
 *
 * @param el - Element with rendered chat Markdown.
 */
export function cleanRenderedMarkdown(el: HTMLElement): void {
  el.querySelectorAll(UNSAFE_ELEMENTS).forEach((node) => node.remove());
  el.querySelectorAll('use').forEach((node) => {
    if (!isLocalReference(node.getAttribute('href') ?? node.getAttribute('xlink:href') ?? '')) {
      node.remove();
    }
  });
  el.querySelectorAll('*').forEach((node) => {
    for (const attribute of Array.from(node.attributes)) {
      if (isUnsafeAttribute(attribute.name, attribute.value)) {
        node.removeAttribute(attribute.name);
      }
    }
  });
  el.querySelectorAll('a').forEach((anchor) => {
    if (anchor.classList.contains('internal-link')) {
      // Opened by wireInternalLinks, which only opens notes that exist.
      return;
    }
    if (!isSafeLinkHref(anchor.getAttribute('href') ?? '')) {
      const text = createSpan({ text: anchor.textContent ?? '' });
      anchor.replaceWith(text);
      return;
    }
    anchor.setAttribute('rel', 'noopener noreferrer');
    anchor.setAttribute('target', '_blank');
  });
  const walker = el.doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    const restored = restoreNeutralized(text.data);
    if (restored !== text.data) {
      text.data = restored;
    }
  }
}

let mathStylesQueued = false;

/**
 * Renders one formula from model-written text with Obsidian's MathJax, for
 * display only. The result is cleaned before it is attached anywhere, like
 * rendered chat Markdown: Obsidian's MathJax keeps `\style{cursor:url(…)}`,
 * which the browser would load. Links are unwrapped, so a formula cannot be
 * clicked through either.
 *
 * @param tex - Formula source without its delimiters.
 * @param display - Whether it is display math.
 * @returns The rendered formula, or `null` if MathJax is not available.
 */
export function renderSafeMath(tex: string, display: boolean): HTMLElement | null {
  let math: HTMLElement;
  try {
    math = renderMath(tex, display);
  } catch (error) {
    console.warn('[tephra] Formula could not be rendered', error);
    return null;
  }
  const holder = createSpan({ cls: `tephra-math${display ? ' tephra-math--display' : ''}` });
  holder.appendChild(math);
  cleanRenderedMarkdown(holder);
  holder.querySelectorAll('a').forEach((anchor) => anchor.replaceWith(...Array.from(anchor.childNodes)));
  if (!mathStylesQueued) {
    // MathJax adds the styles of all formulas rendered so far in one go.
    mathStylesQueued = true;
    window.setTimeout(() => {
      mathStylesQueued = false;
      finishRenderMath().catch((error: unknown) => console.warn('[tephra] MathJax styles could not be added', error));
    }, 0);
  }
  return holder;
}

/**
 * Opens internal links of rendered chat Markdown in Obsidian.
 *
 * @param ctx - Render context.
 * @param body - Element with rendered Markdown.
 */
export function wireInternalLinks(ctx: Pick<MessageRenderContext, 'services' | 'session'>, body: HTMLElement): void {
  body.addEventListener('click', (event) => {
    const win = windowOf(body);
    const target = event.target instanceof win.HTMLElement ? event.target.closest('a.internal-link') : null;
    if (target instanceof win.HTMLAnchorElement) {
      event.preventDefault();
      const href = target.getAttribute('data-href') ?? target.getAttribute('href') ?? '';
      // Only existing notes: following a link to a missing note would create it.
      if (!ctx.services.app.metadataCache.getFirstLinkpathDest(getLinkpath(href), ctx.session.originPath)) {
        new Notice(t('notice.linkMissing', { link: shorten(href, 60) }));
        return;
      }
      void ctx.services.bridge.openNote(href, ctx.session.originPath);
    }
  });
}

function renderUser(ctx: MessageRenderContext, message: UserMessage): HTMLElement {
  const el = createDiv({ cls: 'tephra-msg tephra-msg--user' });
  if (message.references && message.references.length > 0) {
    const list = el.createDiv({ cls: 'tephra-msg__refs', attr: { role: 'list', 'aria-label': t('composer.refs.aria') } });
    for (const reference of message.references) {
      const chip = list.createEl('button', { cls: 'tephra-chip tephra-chip--compact', attr: { type: 'button', role: 'listitem', title: t('common.showInNote') } });
      icon(chip, 'text-quote', 'tephra-chip__icon');
      chip.createSpan({ cls: 'tephra-chip__text', text: t('common.quoted', { text: shorten(reference.anchor.exact.replace(/\s+/g, ' ').trim(), 60) }) });
      if (reference.path !== ctx.session.originPath) {
        chip.createSpan({ cls: 'tephra-chip__meta', text: noteTitle(reference.path) });
      }
      chip.addEventListener('click', () => {
        void ctx.services.bridge.reveal({ path: reference.path, anchor: reference.anchor });
      });
    }
  }
  el.createDiv({ cls: 'tephra-msg__bubble', text: message.text });
  el.createDiv({ cls: 'tephra-msg__time', text: formatTime(message.createdAt) });
  return el;
}

function renderAssistant(ctx: MessageRenderContext, message: AssistantMessage): HTMLElement | null {
  const research = message.research ?? [];
  if (!message.text.trim() && research.length === 0) {
    return null;
  }
  const el = createDiv({ cls: 'tephra-msg tephra-msg--assistant' });
  if (research.length > 0) {
    renderResearch(el, research);
  }
  if (message.text.trim()) {
    const header = el.createDiv({ cls: 'tephra-msg__header' });
    icon(header, 'bot', 'tephra-msg__avatar');
    header.createSpan({ cls: 'tephra-msg__author', text: ctx.services.settings().agentName || t('common.agent') });
    header.createSpan({ cls: 'tephra-msg__time', text: formatTime(message.createdAt) });
    const body = el.createDiv({ cls: 'tephra-msg__body markdown-rendered' });
    void renderChatMarkdown(ctx, message.text, body, ctx.component);
    wireInternalLinks(ctx, body);
    if (message.partialReads && message.partialReads.length > 0) {
      renderPartialReads(el, message.partialReads);
    }
    const calls = ctx.stats.get(message.id);
    if (calls && calls.length > 0) {
      renderStats(el, calls, ctx.services.settings().showStats);
    }
  }
  return el;
}

/** Says under an answer which long notes the agent had read only in part. */
function renderPartialReads(parent: HTMLElement, reads: PartialRead[]): void {
  const box = parent.createDiv({ cls: 'tephra-partial', attr: { role: 'note' } });
  for (const read of reads) {
    const row = box.createDiv({ cls: 'tephra-partial__row' });
    icon(row, 'book-open', 'tephra-partial__icon');
    const main = row.createDiv({ cls: 'tephra-partial__main' });
    const title = noteTitle(read.path);
    let text: string;
    if (read.sections.length > 0) {
      text = t('partial.sections', { title, count: read.sections.length, total: read.sectionCount, percent: read.percent });
    } else if (read.percent > 0) {
      text = t('partial.percent', { title, percent: read.percent });
    } else {
      text = t('partial.none', { title });
    }
    main.createDiv({ cls: 'tephra-partial__text', text });
    if (read.sections.length > 0) {
      const shown = read.sections.slice(0, 4).map((section) => shorten(section, 40));
      const list = shown.join(', ') + (read.sections.length > shown.length ? ', …' : '');
      main.createDiv({ cls: 'tephra-partial__list', text: t('partial.list', { sections: list }), attr: { title: read.sections.join('\n') } });
    }
  }
}

/** Divider where the conversation was compacted, with the summary to expand. */
function renderSummary(ctx: MessageRenderContext, message: SummaryMessage): HTMLElement {
  const el = createDiv({ cls: 'tephra-summary', attr: { role: 'note' } });
  const details = el.createEl('details', { cls: 'tephra-summary__details' });
  const head = details.createEl('summary', { cls: 'tephra-summary__head' });
  icon(head, 'fold-vertical', 'tephra-summary__icon');
  head.createSpan({ cls: 'tephra-summary__title', text: t('summary.title') });
  const meta =
    message.tokensBefore !== null ? t('summary.metaTokens', { count: message.replaced, tokens: formatTokens(message.tokensBefore) }) : t('summary.meta', { count: message.replaced });
  head.createSpan({ cls: 'tephra-summary__meta', text: `${meta} · ${t(`summary.trigger.${message.trigger}`)}` });
  const content = details.createDiv({ cls: 'tephra-summary__content' });
  content.createDiv({ cls: 'tephra-summary__hint', text: t('summary.hint') });
  const body = content.createDiv({ cls: 'tephra-summary__body markdown-rendered' });
  void renderChatMarkdown(ctx, message.text, body, ctx.component);
  wireInternalLinks(ctx, body);
  return el;
}

function renderResearch(parent: HTMLElement, items: ResearchItem[]): void {
  const details = parent.createEl('details', { cls: 'tephra-research' });
  const summary = details.createEl('summary', { cls: 'tephra-research__summary' });
  icon(summary, 'globe', 'tephra-research__icon');
  const searches = items.filter((item) => item.kind === 'search').length;
  const pages = items.filter((item) => item.kind === 'fetch').length;
  summary.createSpan({ text: t('research.summary', { searches, pages }) });
  const list = details.createDiv({ cls: 'tephra-research__list' });
  for (const item of items) {
    const row = list.createDiv({ cls: `tephra-research__item${item.error ? ' is-error' : ''}` });
    icon(row, item.kind === 'search' ? 'search' : 'file-text', 'tephra-research__item-icon');
    const main = row.createDiv({ cls: 'tephra-research__main' });
    if (item.kind === 'search') {
      main.createDiv({ cls: 'tephra-research__query', text: t('common.quoted', { text: item.query ?? '' }) });
    }
    if (item.error) {
      main.createDiv({ cls: 'tephra-research__error', text: t('research.failed', { code: item.error }) });
    }
    renderLinks(main, item.kind === 'fetch' && item.results.length === 0 && item.url ? [{ title: item.url, url: item.url }] : item.results);
  }
}

/**
 * Renders a list of web links that open in the browser.
 *
 * @param parent - Container.
 * @param links - Links with http(s) URLs; others are skipped.
 */
export function renderLinks(parent: HTMLElement, links: WebLink[]): void {
  if (links.length === 0) {
    return;
  }
  const list = parent.createEl('ul', { cls: 'tephra-links' });
  for (const link of links) {
    let url: URL;
    try {
      url = new URL(link.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      continue;
    }
    const item = list.createEl('li', { cls: 'tephra-links__item' });
    const anchor = item.createEl('a', {
      cls: 'tephra-links__link external-link',
      text: shorten(link.title || link.url, 90),
      attr: { href: url.toString(), target: '_blank', rel: 'noopener noreferrer', title: url.toString() },
    });
    anchor.addEventListener('click', (event) => event.stopPropagation());
    item.createSpan({ cls: 'tephra-links__host', text: url.hostname.replace(/^www\./, '') });
  }
}

/** Changes when the price or provider of an answer's calls changes (they may arrive after the answer). */
function costKey(calls: CallStats[] | undefined): string {
  if (!calls || calls.length === 0) {
    return '0';
  }
  const cost = summarizeCost(calls);
  return `${calls.length}:${cost.total.toFixed(6)}:${cost.estimated}:${calls.map((stats) => stats.provider ?? '').join(',')}`;
}

/**
 * Footer under an answer: provider and price always (when known), token
 * speed, prefill, cache and a per-call table only when statistics are on.
 */
function renderStats(parent: HTMLElement, calls: CallStats[], detailed: boolean): void {
  const cost = summarizeCost(calls);
  const providers = [...new Set(calls.map((stats) => stats.provider).filter((name): name is string => !!name))];
  const models = [...new Set(calls.map((stats) => stats.model).filter((name): name is string => !!name))];
  if (!detailed && providers.length === 0 && cost.priced === 0) {
    return;
  }
  const details = parent.createEl(detailed ? 'details' : 'div', { cls: `tephra-stats${detailed ? '' : ' is-plain'}` });
  const line = details.createEl(detailed ? 'summary' : 'div', { cls: 'tephra-stats__summary' });
  if (detailed) {
    line.setAttr('aria-label', t('stats.aria'));
  }
  const part = (iconName: string, text: string, title: string): void => {
    const span = line.createSpan({ cls: 'tephra-stats__part', attr: { title } });
    icon(span, iconName, 'tephra-stats__icon');
    span.createSpan({ text });
  };
  if (providers.length > 0) {
    part('server', t('stats.via', { provider: providers.join(', ') }), models.length > 0 ? t('stats.viaTitle', { model: models.join(', ') }) : t('stats.viaTitleNoModel'));
  }
  if (cost.priced > 0) {
    part('coins', `${cost.estimated ? '~' : ''}${formatCost(cost.total)}`, cost.estimated ? t('stats.costEstimated') : t('stats.costTitle'));
  }
  if (!detailed) {
    return;
  }
  const summary = summarizeStats(calls);
  if (summary.tokensPerSecond !== null) {
    part('gauge', t('stats.tps', { value: formatNumber(summary.tokensPerSecond, 1) }), t('stats.tpsTitle'));
  }
  if (summary.prefillMs !== null) {
    part('timer', t('stats.prefill', { value: formatDuration(summary.prefillMs) }), t('stats.prefillTitle'));
  }
  if (summary.cacheRatio !== null) {
    part('database-zap', t('stats.cache', { value: formatNumber(summary.cacheRatio * 100) }), t('stats.cacheTitle', { cached: formatTokens(summary.cachedTokens ?? 0), total: formatTokens(summary.inputTokens ?? 0) }));
  }
  if (summary.outputTokens !== null) {
    part('arrow-down-to-line', t('stats.output', { value: formatTokens(summary.outputTokens) }), t('stats.outputTitle'));
  }
  if (line.childElementCount === 0) {
    part('clock', formatDuration(summary.durationMs), t('stats.durationTitle'));
  }

  const table = details.createEl('table', { cls: 'tephra-stats__table' });
  const head = table.createEl('thead').createEl('tr');
  const priced = cost.priced > 0;
  const columns = [t('stats.col.call'), t('stats.col.input'), t('stats.col.cached'), t('stats.col.output'), t('stats.col.prefill'), t('stats.col.speed'), t('stats.col.total')];
  if (priced) {
    columns.push(t('stats.col.cost'));
  }
  for (const label of columns) {
    head.createEl('th', { text: label, attr: { scope: 'col' } });
  }
  const body = table.createEl('tbody');
  const dash = '–';
  calls.forEach((stats, index) => {
    const row = body.createEl('tr');
    row.createEl('td', { text: String(index + 1) });
    row.createEl('td', { text: stats.inputTokens !== null ? formatNumber(stats.inputTokens) : dash });
    row.createEl('td', { text: stats.cachedTokens !== null ? formatNumber(stats.cachedTokens) : dash });
    row.createEl('td', { text: stats.outputTokens !== null ? formatNumber(stats.outputTokens) : dash });
    const prefill = stats.prefillMs !== null ? formatDuration(stats.prefillMs) + (stats.prefillSource === 'ttft' ? '*' : '') : dash;
    row.createEl('td', { text: prefill });
    row.createEl('td', { text: stats.tokensPerSecond !== null ? formatNumber(stats.tokensPerSecond, 1) : dash });
    row.createEl('td', { text: formatDuration(stats.durationMs) });
    if (priced) {
      row.createEl('td', { text: typeof stats.cost === 'number' ? `${stats.costEstimated ? '~' : ''}${formatCost(stats.cost)}` : dash });
    }
  });
  if (calls.some((stats) => stats.prefillSource === 'ttft')) {
    details.createDiv({ cls: 'tephra-stats__note', text: t('stats.ttftNote') });
  }
  if (calls.some((stats) => !stats.streamed)) {
    details.createDiv({ cls: 'tephra-stats__note', text: t('stats.bufferedNote') });
  }
}

/** State of the annotations a tool line refers to, so the line re-renders when the user decides. */
function toolState(ctx: MessageRenderContext, message: ToolMessage): string {
  const id = message.target?.annotationId;
  if (!id) {
    return '';
  }
  const owned = ctx.services.annotations.find(id);
  if (!owned) {
    return 'gone';
  }
  const annotation = owned.annotation;
  if (annotation.kind === 'suggestion') {
    const status = ctx.services.annotations.batchStatus(annotation.batchId);
    return `s${status.pending}/${status.accepted}/${status.rejected}/${status.replaced}/${status.outdated}`;
  }
  return annotation.kind === 'change' || annotation.kind === 'comment' ? annotation.status : '';
}

function renderTool(ctx: MessageRenderContext, message: ToolMessage): HTMLElement {
  const wrapper = createDiv({ cls: `tephra-activity-wrap${message.isError ? ' is-error' : ''}` });
  const el = wrapper.createDiv({ cls: `tephra-activity${message.isError ? ' is-error' : ''}` });
  icon(el, message.icon || 'wrench', 'tephra-activity__icon');
  el.createSpan({ cls: 'tephra-activity__text', text: message.summary });
  const target = message.target;
  const owned = target?.annotationId ? ctx.services.annotations.find(target.annotationId) : null;
  if (owned && owned.annotation.kind === 'suggestion') {
    const batchId = owned.annotation.batchId;
    const status = ctx.services.annotations.batchStatus(batchId);
    if (status.pending > 0) {
      const actions = el.createDiv({ cls: 'tephra-activity__actions' });
      const many = status.pending > 1;
      button(actions, { icon: 'check', label: many ? t('activity.acceptAll', { count: status.pending }) : t('activity.accept'), variant: 'accept', cls: 'tephra-btn--small' }, () => {
        void ctx.services.annotations.acceptBatch(batchId).then((result) => {
          if (result.held > 0) {
            noticeAccepted(result);
          }
        });
      });
      button(actions, { icon: 'x', ariaLabel: many ? t('activity.rejectAll') : t('activity.reject'), title: many ? t('activity.rejectAll') : t('activity.reject'), variant: 'reject', cls: 'tephra-btn--small' }, () => {
        ctx.services.annotations.rejectBatch(batchId);
      });
    } else if (status.accepted > 0 || status.rejected > 0) {
      const text = status.rejected === 0 ? t('activity.accepted') : status.accepted === 0 ? t('activity.rejected') : t('activity.partly', { accepted: status.accepted, rejected: status.rejected });
      badge(el, text, status.rejected === 0 ? 'success' : status.accepted === 0 ? 'neutral' : 'warning');
    } else if (status.replaced > 0) {
      badge(el, t('activity.replaced'), 'neutral');
    }
  } else if (owned && owned.annotation.kind === 'change' && owned.annotation.status !== 'open') {
    badge(el, owned.annotation.status === 'reverted' ? t('activity.reverted') : t('activity.kept'), 'neutral');
  }
  if (owned && (owned.annotation.kind === 'suggestion' || owned.annotation.kind === 'change') && noteKindOf(owned.annotation.path) !== 'markdown') {
    // A canvas or base has no editor to show the change in: the chat shows it.
    renderFileChange(ctx, wrapper, el, owned.annotation);
  }
  if (message.name === 'create_flashcards' && !message.isError && ctx.openCards) {
    const openCards = ctx.openCards;
    const actions = el.createDiv({ cls: 'tephra-activity__actions' });
    button(actions, { icon: 'graduation-cap', label: t('activity.study'), variant: 'secondary', cls: 'tephra-btn--small' }, () => openCards());
  }
  if (target) {
    button(el, { icon: 'arrow-up-right', ariaLabel: t('common.showInNote'), variant: 'ghost', cls: 'tephra-activity__jump', title: t('common.showInNote') }, () => {
      void ctx.services.bridge.reveal(target);
    });
  }
  if (message.links && message.links.length > 0) {
    if (message.links.length === 1) {
      renderLinks(wrapper, message.links);
    } else {
      const details = wrapper.createEl('details', { cls: 'tephra-activity__links' });
      details.createEl('summary', { text: t('activity.results', { count: message.links.length }) });
      renderLinks(details, message.links);
    }
  }
  if (message.calculations && message.calculations.length > 0) {
    renderCalculations(wrapper, message.calculations);
  }
  return wrapper;
}

/** Most calculations shown under the activity line before they fold away. */
const VISIBLE_CALCULATIONS = 3;

/**
 * Lists what the calculator evaluated, so the user sees which numbers the
 * agent's answer rests on. A few lines stay visible; more fold into a list.
 */
function renderCalculations(wrapper: HTMLElement, lines: CalcLine[]): void {
  let parent: HTMLElement;
  if (lines.length <= VISIBLE_CALCULATIONS) {
    parent = wrapper.createDiv({ cls: 'tephra-calc tephra-activity__calc' });
  } else {
    parent = wrapper.createEl('details', { cls: 'tephra-calc tephra-activity__calc' });
    parent.createEl('summary', { text: t('activity.calcAll') });
  }
  const list = parent.createEl('ul', { cls: 'tephra-calc__list' });
  for (const line of lines) {
    const failed = line.error !== undefined || line.result === undefined;
    const item = list.createEl('li', { cls: `tephra-calc__line${failed ? ' is-error' : ''}` });
    item.createSpan({ cls: 'tephra-calc__expr', text: line.expression });
    if (failed) {
      item.createSpan({ cls: 'tephra-calc__result', text: `→ ${t('activity.calcError')}` });
      continue;
    }
    item.createSpan({ cls: 'tephra-calc__result', text: `${line.approximate ? '≈' : '='} ${line.result ?? ''}` });
    if (line.uncertainty) {
      item.createSpan({ cls: 'tephra-calc__exact', text: t('activity.calcUncertain', { error: line.uncertainty }) });
    } else if (line.fraction) {
      item.createSpan({ cls: 'tephra-calc__exact', text: t('activity.calcExact', { fraction: line.fraction }) });
    }
  }
}

function renderEvent(message: EventMessage): HTMLElement {
  const el = createDiv({ cls: `tephra-notice tephra-notice--${message.tone}`, attr: { role: message.tone === 'error' ? 'alert' : 'status' } });
  icon(el, message.tone === 'error' ? 'circle-alert' : message.tone === 'warning' ? 'triangle-alert' : 'info', 'tephra-notice__icon');
  el.createSpan({ cls: 'tephra-notice__text', text: message.text });
  return el;
}

function statusText(message: ConsentMessage): { text: string; tone: string; icon: string } {
  switch (message.status) {
    case 'granted':
      return { text: t('consent.status.granted'), tone: 'success', icon: 'check' };
    case 'approved':
      return { text: t('consent.status.approved'), tone: 'warning', icon: 'check' };
    case 'denied':
      return { text: t('consent.status.denied'), tone: 'neutral', icon: 'x' };
    case 'cancelled':
      return { text: t('consent.status.cancelled'), tone: 'neutral', icon: 'circle-slash' };
    default:
      return { text: t('consent.status.pending'), tone: 'agent', icon: 'hourglass' };
  }
}

function modeHint(session: Session): string {
  switch (session.mode) {
    case 'feedback':
      return t('consent.mode.feedback');
    case 'propose':
      return t('consent.mode.propose');
    case 'edit':
      return t('consent.mode.edit');
  }
}

/**
 * Writes an address in full, nothing shortened, with its host in bold:
 * everything in it goes to that server.
 */
function renderFullUrl(el: HTMLElement, url: string): void {
  let parsed: URL | null = null;
  try {
    parsed = new URL(url);
  } catch {
    parsed = null;
  }
  if (!parsed) {
    el.setText(url);
    return;
  }
  const start = url.indexOf(parsed.host);
  if (start < 0) {
    el.setText(url);
    return;
  }
  el.appendText(url.slice(0, start));
  el.createEl('strong', { text: parsed.host });
  el.appendText(url.slice(start + parsed.host.length));
}

/** Most unchanged lines shown around a change before the rest is folded away. */
const DIFF_CONTEXT_LINES = 1;

/**
 * Shows what a suggestion or change does to a canvas or base, line by line,
 * and offers to undo an applied change.
 */
function renderFileChange(ctx: MessageRenderContext, wrapper: HTMLElement, line: HTMLElement, annotation: SuggestionAnnotation | ChangeAnnotation): void {
  const batch = ctx.session.annotations.filter(
    (item): item is SuggestionAnnotation | ChangeAnnotation => (item.kind === 'suggestion' || item.kind === 'change') && item.kind === annotation.kind && item.batchId === annotation.batchId,
  );
  const open = batch.filter((item): item is ChangeAnnotation => item.kind === 'change' && item.status === 'open');
  if (open.length > 0) {
    const actions = line.createDiv({ cls: 'tephra-activity__actions' });
    button(actions, { icon: 'undo-2', label: t('activity.revert'), variant: 'reject', cls: 'tephra-btn--small' }, () => {
      void (async () => {
        for (const change of [...open].reverse()) {
          await ctx.services.annotations.revertChange(change.id);
        }
      })();
    });
  }
  const warnings = [...new Set(batch.flatMap((item) => (item.kind === 'suggestion' ? (item.warnings ?? []) : [])))];
  if (warnings.length > 0) {
    // What the raw JSON or YAML hides: web addresses, files, images, and what a base shows to the agent.
    const list = wrapper.createEl('ul', { cls: 'tephra-activity__warnings' });
    for (const warning of warnings) {
      const item = list.createEl('li', { cls: 'tephra-activity__warning' });
      icon(item, 'triangle-alert', 'tephra-activity__warning-icon');
      item.createSpan({ text: warning });
    }
  }
  const details = wrapper.createEl('details', { cls: 'tephra-diff tephra-activity__diff' });
  // Open while the user still decides, so the change is seen before it is accepted.
  details.open = batch.some((item) => item.kind === 'suggestion' && item.status === 'pending');
  details.createEl('summary', { text: t('activity.diff') });
  for (const item of batch) {
    const block = details.createDiv({ cls: 'tephra-diff__hunk' });
    for (const part of lineDiff(item.oldText, item.newText)) {
      if (part.op !== 'same') {
        block.createDiv({ cls: `tephra-diff__line tephra-diff__line--${part.op}`, text: part.text.replace(/\n$/, '') });
        continue;
      }
      const lines = part.text.replace(/\n$/, '').split('\n');
      if (lines.length <= DIFF_CONTEXT_LINES * 2 + 1) {
        block.createDiv({ cls: 'tephra-diff__line', text: lines.join('\n') });
        continue;
      }
      block.createDiv({ cls: 'tephra-diff__line', text: lines.slice(0, DIFF_CONTEXT_LINES).join('\n') });
      block.createDiv({ cls: 'tephra-diff__fold', text: tCount('activity.diffSame', lines.length - DIFF_CONTEXT_LINES * 2) });
      block.createDiv({ cls: 'tephra-diff__line', text: lines.slice(-DIFF_CONTEXT_LINES).join('\n') });
    }
  }
}

function renderConsent(ctx: MessageRenderContext, message: ConsentMessage): HTMLElement {
  const pending = message.status === 'pending';
  const el = createDiv({ cls: `tephra-consent tephra-consent--${message.kind}${pending ? ' is-pending' : ''}`, attr: { role: 'group' } });
  const header = el.createDiv({ cls: 'tephra-consent__header' });
  const decide = (status: ConsentStatus): void => ctx.services.runner.resolveConsent(ctx.session, message.id, status);
  const title = noteTitle(message.path);

  if (message.kind === 'origin') {
    icon(header, 'shield-check', 'tephra-consent__icon');
    header.createSpan({ cls: 'tephra-consent__title', text: t('consent.origin.title') });
    const text = el.createDiv({ cls: 'tephra-consent__text' });
    text.appendText(t('consent.origin.before'));
    text.createEl('strong', { text: title });
    // A base also shows the agent the names and columns of the notes it lists.
    text.appendText(noteKindOf(message.path) === 'base' ? t('consent.origin.afterBase') : t('consent.origin.after'));
    el.createDiv({ cls: 'tephra-consent__reason', text: modeHint(ctx.session) });
    if (pending) {
      const actions = el.createDiv({ cls: 'tephra-consent__actions' });
      button(actions, { label: t('consent.share'), icon: 'shield-check', variant: 'primary' }, () => decide('granted'));
      button(actions, { label: t('common.cancel'), variant: 'ghost' }, () => decide('cancelled'));
    }
  } else if (message.kind === 'link') {
    icon(header, 'link', 'tephra-consent__icon');
    header.createSpan({ cls: 'tephra-consent__title', text: t('consent.link.title') });
    const text = el.createDiv({ cls: 'tephra-consent__text' });
    text.appendText(t('consent.link.before'));
    text.createEl('strong', { text: title });
    text.appendText(message.fromPath ? t('consent.link.from', { from: noteTitle(message.fromPath) }) : t('consent.link.after'));
    // The full vault path: two notes can share a name in different folders.
    el.createDiv({ cls: 'tephra-consent__path', text: message.path });
    if (message.agentLink) {
      el.createDiv({ cls: 'tephra-consent__warning', text: t('consent.link.agentLink') });
    }
    if (noteKindOf(message.path) === 'base') {
      el.createDiv({ cls: 'tephra-consent__hint', text: t('consent.link.base') });
    }
    if (message.reason) {
      el.createDiv({ cls: 'tephra-consent__reason', text: message.reason });
    }
    el.createDiv({ cls: 'tephra-consent__hint', text: modeHint(ctx.session) });
    button(el, { label: t('consent.link.peek'), icon: 'file-search', variant: 'ghost', cls: 'tephra-consent__peek' }, () => {
      void ctx.services.bridge.openNote(message.path, '', true);
    });
    if (pending) {
      const actions = el.createDiv({ cls: 'tephra-consent__actions' });
      button(actions, { label: t('consent.share'), icon: 'shield-check', variant: 'primary' }, () => decide('granted'));
      button(actions, { label: t('consent.decline'), icon: 'x', variant: 'ghost' }, () => decide('denied'));
    }
  } else if (message.kind === 'url' && message.url) {
    icon(header, 'globe', 'tephra-consent__icon tephra-consent__icon--warning');
    header.createSpan({ cls: 'tephra-consent__title', text: t('consent.url.title') });
    el.createDiv({ cls: 'tephra-consent__text', text: t('consent.url.text') });
    renderFullUrl(el.createDiv({ cls: 'tephra-consent__url' }), message.url);
    if (message.reason) {
      el.createDiv({ cls: 'tephra-consent__reason', text: message.reason });
    }
    el.createDiv({ cls: 'tephra-consent__hint', text: t('consent.url.hint') });
    if (pending) {
      const actions = el.createDiv({ cls: 'tephra-consent__actions' });
      button(actions, { label: t('consent.decline'), icon: 'x', variant: 'primary' }, () => decide('denied'));
      button(actions, { label: t('consent.url.allow'), icon: 'globe', variant: 'secondary' }, () => decide('approved'));
    }
  } else if (message.edit) {
    const edit = message.edit;
    icon(header, 'triangle-alert', 'tephra-consent__icon tephra-consent__icon--warning');
    header.createSpan({ cls: 'tephra-consent__title', text: t('consent.risky.title') });
    const text = el.createDiv({ cls: 'tephra-consent__text' });
    text.appendText(t('consent.risky.before'));
    text.createEl('strong', { text: noteTitle(edit.path) });
    text.appendText(ctx.session.mode === 'propose' ? t('consent.risky.afterPropose') : t('consent.risky.afterEdit'));
    const list = el.createEl('ul', { cls: 'tephra-consent__reasons' });
    for (const reason of edit.reasons) {
      list.createEl('li', { text: reason });
    }
    if (edit.summary) {
      el.createDiv({ cls: 'tephra-consent__reason', text: edit.summary });
    }
    const details = el.createEl('details', { cls: 'tephra-diff' });
    // Open while the decision is pending, so the text is seen before it is allowed.
    details.open = pending;
    details.createEl('summary', { text: t('consent.risky.hunks', { count: edit.hunks.length }) });
    for (const hunk of edit.hunks) {
      const block = details.createDiv({ cls: 'tephra-diff__hunk' });
      if (hunk.oldText) {
        // The full text: the user must see everything they approve (the block scrolls).
        block.createDiv({ cls: 'tephra-diff__line tephra-diff__line--delete', text: hunk.oldText });
      }
      block.createDiv({ cls: 'tephra-diff__line tephra-diff__line--insert', text: hunk.newText ? hunk.newText : t('consent.risky.nothing') });
    }
    if (pending) {
      const actions = el.createDiv({ cls: 'tephra-consent__actions' });
      button(actions, { label: t('consent.decline'), icon: 'x', variant: 'primary' }, () => decide('denied'));
      button(actions, { label: t('consent.risky.allow'), icon: 'check', variant: 'danger' }, () => decide('approved'));
    }
  }

  if (!pending) {
    const status = statusText(message);
    const footer = el.createDiv({ cls: 'tephra-consent__status' });
    icon(footer, status.icon);
    badge(footer, status.text, status.tone);
  }
  return el;
}
