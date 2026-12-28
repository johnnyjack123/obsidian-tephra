import { Events, type EventRef } from 'obsidian';
import { resolveAnchor } from '../core/anchor';
import { COMPACTION_REQUEST, lastSummaryIndex, slimHistory } from '../core/compaction';
import { estimateCost } from '../core/models';
import { outlineFor } from '../core/noteFiles';
import { readsBySection, summarizeCoverage } from '../core/outline';
import { buildReferenceContext, type ReferenceSource } from '../core/references';
import { grantAccess, newId, scopeEntryFor } from '../core/session';
import { locale, t } from '../i18n';
import { isAbortError, LlmError, type LlmProvider, type LlmResult, type StreamSink } from '../llm/types';
import { asAgent } from '../security/FileGuard';
import type { ModelCatalog } from '../services/ModelCatalog';
import type { ModelLists } from '../services/ModelLists';
import type { ProviderProfile } from '../settings';
import type { CallStats, ChatMessage, ConsentMessage, ConsentStatus, PartialRead, PassageReference, ResearchItem, Session, SummaryMessage, UserMessage } from '../types';
import { buildTurnContext } from './context';
import { buildSystemPrompt } from './prompt';
import { ToolExecutor, toolSpecs, type ToolContext } from './tools';

/** Result of resolving the provider for a session. */
export type ProviderResolution = { ok: true; provider: LlmProvider; profile: ProviderProfile; nativeWeb: boolean } | { ok: false; message: string };

/** Dependencies of the runner. */
export interface RunnerContext extends Omit<ToolContext, 'askConsent'> {
  /** Picks and configures the provider for a session. */
  providerFor: (session: Session) => ProviderResolution;
  /** models.dev lookup for servers that do not report their context window, and list prices. */
  catalog: ModelCatalog;
  /** Model lists of the endpoints, for list prices. */
  models: ModelLists;
}

/** Outcome of {@link AgentRunner.send}. */
export type SendResult = 'sent' | 'cancelled' | 'busy' | 'error';

/** Outcome of {@link AgentRunner.compact}. */
export type CompactResult = 'done' | 'nothing' | 'cancelled' | 'busy' | 'error';

/** What the agent is doing right now, for the live view in the chat. */
export interface LiveTurn {
  /** Current activity. */
  phase: 'waiting' | 'thinking' | 'writing' | 'tool' | 'researching' | 'compacting';
  /** Visible text of the answer being generated. */
  text: string;
  /** Tool being written or executed. */
  tool: string | null;
  /** Server-side research of the current model call. */
  research: ResearchItem[];
  /** Start of the current model call (epoch milliseconds). */
  callStartedAt: number;
}

/** How full the context window is. */
export interface ContextInfo {
  /** Tokens in use, or `null` if unknown. */
  used: number | null;
  /** Window size, or `null` if unknown. */
  window: number | null;
  /** `used` is an estimate (no measurement for this profile yet). */
  estimated: boolean;
  /** Where the window size comes from, or `null` while unknown. */
  source: WindowSource | null;
}

/** Origin of a context window size: set in the profile, reported by the server, or listed on models.dev. */
export type WindowSource = 'profile' | 'server' | 'models.dev';

interface RunState {
  stopped: boolean;
  controller: AbortController;
}

type ResolvedProvider = Extract<ProviderResolution, { ok: true }>;

/** Maximum resumes of a paused server-side tool loop per message. */
const MAX_PAUSE_RESUMES = 5;

/** Maximum compactions per message, so a context that stays too large cannot loop. */
const MAX_COMPACTIONS_PER_RUN = 2;

/** Delays before asking OpenRouter for a generation's price, which is settled shortly after the call. */
const GENERATION_LOOKUP_DELAYS_MS = [1500, 5000];

/** Sink for the summary request: keeps streaming on (no timeouts on long prompts) without showing the text. */
const SILENT_SINK: StreamSink = { text: () => undefined, thinking: () => undefined, tool: () => undefined, research: () => undefined };

/**
 * Drives the conversation with the model for each session: asks for consent
 * to share the origin note, builds the per-turn context, runs the tool loop
 * with a step limit, streams the answer into a live view and keeps
 * everything in the session history.
 *
 * Events: `running` (sessionId, isRunning), `live` (sessionId), `context` ().
 */
export class AgentRunner extends Events {
  private readonly runs = new Map<string, RunState>();
  private readonly live = new Map<string, LiveTurn>();
  private readonly liveTimers = new Map<string, number>();
  private readonly consentWaiters = new Map<string, { sessionId: string; resolve: (status: ConsentStatus) => void }>();
  private readonly windows = new Map<string, { size: number; source: WindowSource } | null>();
  private readonly windowRequests = new Set<string>();
  private readonly tools: ToolExecutor;

  /**
   * @param ctx - Dependencies.
   */
  constructor(private readonly ctx: RunnerContext) {
    super();
    this.tools = new ToolExecutor({ ...ctx, askConsent: (session, card) => this.askConsent(session, card) });
  }

  /**
   * Subscribes to runs starting and ending.
   *
   * @param callback - Receives the session id and whether it is running.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onRunningChanged(callback: (sessionId: string, running: boolean) => void): EventRef {
    return this.on('running', (...data: unknown[]) => callback(data[0] as string, data[1] as boolean));
  }

  /**
   * Subscribes to updates of the live view (streamed text, current tool).
   *
   * @param callback - Receives the session id.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onLive(callback: (sessionId: string) => void): EventRef {
    return this.on('live', (...data: unknown[]) => callback(data[0] as string));
  }

  /**
   * Subscribes to newly detected context window sizes.
   *
   * @param callback - Called without arguments.
   * @returns Reference for `registerEvent` / `offref`.
   */
  onContextInfo(callback: () => void): EventRef {
    return this.on('context', () => callback());
  }

  /**
   * Tells whether the agent is working on a session.
   *
   * @param sessionId - Session id.
   * @returns `true` while a run is active.
   */
  isRunning(sessionId: string): boolean {
    return this.runs.has(sessionId);
  }

  /**
   * Returns what the agent is doing right now.
   *
   * @param sessionId - Session id.
   * @returns The live state, or `undefined` when idle.
   */
  liveTurn(sessionId: string): LiveTurn | undefined {
    return this.live.get(sessionId);
  }

  /**
   * Reports how full the context window of a session is. The window size is
   * taken from the profile or asked from the server once per profile; used
   * tokens come from the last model call or, before the first one, from a
   * rough estimate.
   *
   * @param session - The session.
   * @param resolution - The session's provider, if already resolved.
   * @returns Used and total tokens.
   */
  contextInfo(session: Session, resolution?: ProviderResolution): ContextInfo {
    const resolved = resolution ?? this.ctx.providerFor(session);
    if (!resolved.ok) {
      return { used: null, window: null, estimated: true, source: null };
    }
    const detected = this.windowFor(resolved);
    const window = detected?.size ?? null;
    const source = detected?.source ?? null;
    const usage = session.usage;
    const measured = usage && usage.profileId === resolved.profile.id && (usage.model === undefined || usage.model === resolved.profile.model) ? usage : null;
    if (measured) {
      return { used: measured.tokens + this.estimateSince(session, measured.at), window, estimated: false, source };
    }
    return { used: this.estimate(session), window, estimated: true, source };
  }

  /** Forgets detected context windows, e.g. after the profiles changed. */
  resetContextWindows(): void {
    this.windows.clear();
    this.trigger('context');
  }

  /**
   * Sends a user message and lets the agent work until it answers, hits the
   * step limit, fails or is stopped. If the origin note is not shared yet,
   * the user is asked first; declining cancels the message.
   *
   * @param session - The session.
   * @param text - The user's message.
   * @param references - Passages the user selected and attached to the message.
   * @returns What happened.
   */
  async send(session: Session, text: string, references: PassageReference[] = []): Promise<SendResult> {
    if (this.runs.has(session.id)) {
      return 'busy';
    }
    const run: RunState = { stopped: false, controller: new AbortController() };
    this.runs.set(session.id, run);
    this.tools.beginRun(session.id);
    this.trigger('running', session.id, true);
    let scopePaths: string[] = [];
    try {
      // Notes the settings share with every chat, in case they changed since the chat was last shown.
      this.ctx.sessions.applyAlwaysShared(session);
      if (!scopeEntryFor(session, session.originPath)) {
        if (!this.ctx.notes.getFile(session.originPath)) {
          this.pushEvent(session, t('run.originMissing'), 'error');
          return 'error';
        }
        const decision = await this.askConsent(session, { kind: 'origin', path: session.originPath });
        if (decision !== 'granted') {
          return 'cancelled';
        }
        grantAccess(session, session.originPath, 'origin');
        this.ctx.sessions.touch(session);
      }

      const resolution = this.ctx.providerFor(session);
      if (!resolution.ok) {
        this.pushEvent(session, resolution.message, 'error');
        return 'error';
      }
      this.windowFor(resolution);

      const settings = this.ctx.settings();
      const runStart = session.messages.length;
      let compactions = 0;
      if (this.shouldCompact(session, resolution, text.length)) {
        compactions++;
        await this.compactNow(session, resolution, run, 'auto', session.messages.length, false);
      }
      const { context, embeddedPaths, attachedPaths } = await buildTurnContext(
        session,
        this.ctx.notes,
        settings,
        { enabled: session.web === true, problem: resolution.nativeWeb ? null : this.ctx.web.problem() },
        { now: new Date(), language: locale(), model: resolution.profile.model.trim() ? `${resolution.profile.model.trim()} via ${resolution.profile.name}` : resolution.profile.name },
        this.ctx.flashcards.stats(session.originPath),
        this.ctx.bases,
      );
      const sources: ReferenceSource[] = [];
      for (const reference of references) {
        // Only shared notes are read; for other notes just the selected text is used.
        const entry = scopeEntryFor(session, reference.path);
        sources.push({ reference, handle: entry?.handle ?? null, doc: entry ? await this.ctx.notes.readContent(reference.path, asAgent(session)) : null });
      }
      const selections = buildReferenceContext(sources);
      const userMessageId = newId('m');
      const readPaths = new Set<string>(attachedPaths);
      this.push(session, {
        id: userMessageId,
        createdAt: Date.now(),
        role: 'user',
        text,
        context: [context, selections.text].filter((part) => part.length > 0).join('\n\n'),
        embeddedPaths: [...new Set([...embeddedPaths, ...selections.embeddedPaths])],
        references: references.length > 0 ? references : undefined,
      });
      this.pointAtFirstReference(sources);

      scopePaths = session.scope.map((entry) => entry.path);
      this.ctx.cursor.setRunning(scopePaths, true);

      const tools = toolSpecs({ clientWebSearch: !resolution.nativeWeb });
      let container: string | undefined;
      let resumes = 0;
      for (let step = 0; step < settings.maxSteps; step++) {
        if (run.stopped) {
          break;
        }
        this.setLive(session.id, { phase: 'waiting', text: '', tool: null, research: [], callStartedAt: Date.now() });
        let result: LlmResult;
        try {
          result = await resolution.provider.complete({
            system: buildSystemPrompt(settings.personalInstructions),
            history: session.messages,
            tools,
            epoch: session.historyEpoch,
            handles: session.handles,
            sink: this.sinkFor(session.id),
            signal: run.controller.signal,
            nativeWeb: resolution.nativeWeb && session.web === true,
            container,
            effort: session.effort ?? undefined,
          });
        } catch (error) {
          if (!run.stopped && error instanceof LlmError && error.code === 'context_overflow' && compactions < MAX_COMPACTIONS_PER_RUN) {
            compactions++;
            // Nothing answered yet in this turn: summarize what came before the message and keep the message itself.
            const userIndex = session.messages.findIndex((m) => m.id === userMessageId);
            const answered = session.messages.slice(userIndex + 1).some((m) => m.role === 'assistant');
            if (await this.compactNow(session, resolution, run, 'overflow', answered || userIndex < 0 ? session.messages.length : userIndex, true)) {
              continue;
            }
          }
          throw error;
        }
        if (run.stopped) {
          break;
        }
        container = result.container;
        await this.priceCall(resolution, result.stats);
        this.push(session, {
          id: newId('m'),
          createdAt: Date.now(),
          role: 'assistant',
          text: result.text,
          toolCalls: result.toolCalls,
          raw: result.raw,
          stats: result.stats,
          research: result.research,
        });
        this.completeLater(session, resolution, result.stats, result.generationId);
        if (result.contextTokens !== null) {
          session.usage = { tokens: result.contextTokens, at: Date.now(), profileId: resolution.profile.id, model: resolution.profile.model };
        }

        if (result.stop === 'refusal') {
          this.pushEvent(session, result.stopDetail ? t('run.refusalCategory', { category: result.stopDetail }) : t('run.refusal'), 'warning');
          break;
        }
        if (result.stop === 'max_tokens') {
          this.pushEvent(session, t('run.maxTokens'), 'warning');
        }
        if (result.stop === 'context') {
          if (compactions < MAX_COMPACTIONS_PER_RUN) {
            compactions++;
            if (await this.compactNow(session, resolution, run, 'overflow', session.messages.length, true)) {
              continue;
            }
          }
          this.pushEvent(session, t('run.contextFull'), 'warning');
          break;
        }
        if (result.stop === 'pause' && result.toolCalls.length === 0) {
          // A server-side tool loop paused: send the turn back unchanged to continue.
          if (++resumes > MAX_PAUSE_RESUMES) {
            this.pushEvent(session, t('run.pauseLimit'), 'warning');
            break;
          }
          continue;
        }
        if (result.toolCalls.length === 0) {
          break;
        }
        for (const call of result.toolCalls) {
          if (run.stopped) {
            this.push(session, {
              id: newId('m'),
              createdAt: Date.now(),
              role: 'tool',
              toolCallId: call.id,
              name: call.name,
              content: 'Cancelled: the user stopped the run.',
              isError: true,
              summary: t('run.cancelledTool'),
              icon: 'circle-slash',
            });
            continue;
          }
          this.setLive(session.id, { ...this.liveOrDefault(session.id), phase: 'tool', tool: call.name, text: '' });
          const outcome = await this.tools.execute(session, call);
          this.push(session, {
            id: newId('m'),
            createdAt: Date.now(),
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: outcome.content,
            isError: outcome.isError,
            embeddedPath: outcome.embeddedPath,
            summary: outcome.summary,
            icon: outcome.icon,
            target: outcome.target,
            links: outcome.links,
            calculations: outcome.calculations,
          });
          if (outcome.readPath) {
            readPaths.add(outcome.readPath);
          }
          scopePaths = session.scope.map((entry) => entry.path);
          this.ctx.cursor.setRunning(scopePaths, true);
        }
        if (step === settings.maxSteps - 1) {
          this.pushEvent(session, t('run.stepLimit', { steps: settings.maxSteps }), 'warning');
        } else if (!run.stopped && compactions < MAX_COMPACTIONS_PER_RUN && this.shouldCompact(session, resolution, 0)) {
          // The task is not done yet but the window is filling up: summarize and carry on.
          compactions++;
          await this.compactNow(session, resolution, run, 'auto', session.messages.length, false);
        }
      }
      await this.notePartialReads(session, runStart, readPaths);
      if (run.stopped) {
        this.pushEvent(session, t('run.stopped'), 'info');
      }
      return 'sent';
    } catch (error) {
      if (run.stopped || isAbortError(error)) {
        this.pushEvent(session, t('run.stopped'), 'info');
        return 'sent';
      }
      if (error instanceof LlmError) {
        console.warn('[tephra]', error.message, error.cause);
        this.pushEvent(session, error.message, 'error');
      } else {
        console.error('[tephra] Run failed', error);
        this.pushEvent(session, t('run.unexpected'), 'error');
      }
      return 'error';
    } finally {
      this.runs.delete(session.id);
      this.clearLive(session.id);
      this.ctx.cursor.setRunning(scopePaths, false);
      this.ctx.sessions.touch(session);
      this.trigger('running', session.id, false);
    }
  }

  /**
   * Stops a running session: the current model request is cancelled (local
   * servers stop generating) and open consent cards are closed.
   *
   * @param sessionId - Session id.
   */
  stop(sessionId: string): void {
    const run = this.runs.get(sessionId);
    if (run) {
      run.stopped = true;
      run.controller.abort();
    }
    for (const [messageId, waiter] of this.consentWaiters) {
      if (waiter.sessionId === sessionId) {
        this.consentWaiters.delete(messageId);
        waiter.resolve('cancelled');
      }
    }
  }

  /**
   * Summarizes the conversation on request (the `/compact` command), so the
   * model sees the summary instead of the earlier messages from now on.
   *
   * @param session - The session.
   * @returns What happened.
   */
  async compact(session: Session): Promise<CompactResult> {
    if (this.runs.has(session.id)) {
      return 'busy';
    }
    const start = lastSummaryIndex(session.messages) + 1;
    if (session.messages.slice(start).filter((m) => m.role === 'user' || m.role === 'assistant').length < 2) {
      return 'nothing';
    }
    const resolution = this.ctx.providerFor(session);
    if (!resolution.ok) {
      this.pushEvent(session, resolution.message, 'error');
      return 'error';
    }
    const run: RunState = { stopped: false, controller: new AbortController() };
    this.runs.set(session.id, run);
    this.trigger('running', session.id, true);
    try {
      return (await this.compactNow(session, resolution, run, 'manual', session.messages.length, false)) ? 'done' : 'error';
    } catch (error) {
      if (run.stopped || isAbortError(error)) {
        this.pushEvent(session, t('run.stopped'), 'info');
        return 'cancelled';
      }
      console.error('[tephra] Compaction failed', error);
      this.pushEvent(session, error instanceof LlmError ? error.message : t('run.unexpected'), 'error');
      return 'error';
    } finally {
      this.runs.delete(session.id);
      this.clearLive(session.id);
      this.ctx.sessions.touch(session);
      this.trigger('running', session.id, false);
    }
  }

  /**
   * Records the user's decision on a consent card.
   *
   * @param session - The session containing the card.
   * @param messageId - Id of the consent message.
   * @param status - The decision.
   */
  resolveConsent(session: Session, messageId: string, status: ConsentStatus): void {
    const card = session.messages.find((m): m is ConsentMessage => m.id === messageId && m.role === 'consent');
    if (!card || card.status !== 'pending') {
      return;
    }
    card.status = status;
    this.ctx.sessions.touch(session);
    const waiter = this.consentWaiters.get(messageId);
    if (waiter) {
      this.consentWaiters.delete(messageId);
      waiter.resolve(status);
    }
  }

  /** Whether the context, plus `extraChars` about to be added, has reached the compaction threshold. */
  private shouldCompact(session: Session, resolution: ResolvedProvider, extraChars: number): boolean {
    const settings = this.ctx.settings();
    if (!settings.autoCompact) {
      return false;
    }
    const info = this.contextInfo(session, resolution);
    if (info.used === null || !info.window) {
      return false;
    }
    return info.used + extraChars / 4 >= (info.window * settings.compactAt) / 100;
  }

  /**
   * Asks the model to summarize the conversation and inserts the summary at
   * `before`, so later requests start with it instead of the entries it
   * replaces. The request repeats the previous prompt and only appends the
   * summary instruction, so providers can serve it from their prompt cache;
   * after an overflow (`slim`), note contents and long tool results are left
   * out so the request fits.
   *
   * @returns `true` if a summary was inserted.
   * @throws The abort error when the run is stopped.
   */
  private async compactNow(session: Session, resolution: ResolvedProvider, run: RunState, trigger: SummaryMessage['trigger'], before: number, slim: boolean): Promise<boolean> {
    const start = lastSummaryIndex(session.messages.slice(0, before)) + 1;
    const segment = session.messages.slice(0, before);
    const replaced = segment.slice(start).filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool').length;
    if (replaced < 2) {
      return false;
    }
    const tokensBefore = this.contextInfo(session, resolution).used;
    const previous = this.live.get(session.id);
    this.setLive(session.id, { phase: 'compacting', text: '', tool: null, research: [], callStartedAt: Date.now() });
    const request: UserMessage = { id: newId('m'), createdAt: Date.now(), role: 'user', text: COMPACTION_REQUEST, context: '', embeddedPaths: [] };
    let text: string;
    let stats: CallStats | undefined;
    try {
      const result = await resolution.provider.complete({
        // Same system prompt as in chat turns, so the summary request reuses the cached history.
        system: buildSystemPrompt(this.ctx.settings().personalInstructions),
        history: [...(slim ? slimHistory(segment) : segment), request],
        tools: toolSpecs({ clientWebSearch: !resolution.nativeWeb }),
        epoch: session.historyEpoch,
        handles: session.handles,
        sink: SILENT_SINK,
        signal: run.controller.signal,
        nativeWeb: resolution.nativeWeb && session.web === true,
        effort: session.effort ?? undefined,
      });
      text = result.text.trim();
      stats = result.stats;
      await this.priceCall(resolution, stats);
      this.completeLater(session, resolution, stats, result.generationId);
    } catch (error) {
      if (run.stopped || isAbortError(error)) {
        throw error;
      }
      if (!slim && error instanceof LlmError && error.code === 'context_overflow') {
        return this.compactNow(session, resolution, run, trigger, before, true);
      }
      console.warn('[tephra] Compaction failed', error);
      this.pushEvent(session, t('compact.failed', { detail: error instanceof LlmError ? error.message : String(error) }), 'warning');
      return false;
    } finally {
      if (previous) {
        this.setLive(session.id, previous);
      }
    }
    if (!text) {
      this.pushEvent(session, t('compact.failed', { detail: t('llm.emptyResponse') }), 'warning');
      return false;
    }

    const summary: SummaryMessage = { id: newId('m'), createdAt: Date.now(), role: 'summary', text, replaced, tokensBefore, trigger, stats };
    session.messages.splice(before, 0, summary);
    // Note copies before the summary are gone for the model: forget what it read, except notes
    // attached to entries that stay after the summary (the current message when it was kept).
    const kept = new Set<string>();
    for (const message of session.messages.slice(before + 1)) {
      if (message.role === 'user') {
        message.embeddedPaths.forEach((path) => kept.add(path));
      } else if (message.role === 'tool' && message.embeddedPath) {
        kept.add(message.embeddedPath);
      }
    }
    session.lastSeen = Object.fromEntries(Object.entries(session.lastSeen).filter(([path]) => kept.has(path)));
    session.coverage = Object.fromEntries(Object.entries(session.coverage ?? {}).filter(([path]) => kept.has(path)));
    // Folder note lists before the summary are gone too: list them again.
    session.announcedFolders = undefined;
    session.usage = undefined;
    this.ctx.sessions.touch(session);
    this.trigger('context');
    return true;
  }

  /**
   * Notes under the run's final answer which long notes the agent had read
   * only in part: every long note read in this run, and the chat's own note
   * whenever it is long and not completely read.
   */
  private async notePartialReads(session: Session, runStart: number, readPaths: Set<string>): Promise<void> {
    const answer = [...session.messages.slice(runStart)].reverse().find((m) => m.role === 'assistant' && m.text.trim());
    if (!answer || answer.role !== 'assistant') {
      return;
    }
    const settings = this.ctx.settings();
    const paths = new Set(readPaths);
    paths.add(session.originPath);
    const partial: PartialRead[] = [];
    for (const path of paths) {
      if (!scopeEntryFor(session, path)) {
        continue;
      }
      const content = await this.ctx.notes.readContent(path, asAgent(session));
      if (content === null) {
        continue;
      }
      const outline = outlineFor(path, content);
      if (!readsBySection(outline, settings.outlineThreshold) && content.length <= settings.maxNoteChars) {
        continue;
      }
      const coverage = summarizeCoverage(session.coverage?.[path], content, outline);
      if (coverage.complete) {
        continue;
      }
      partial.push({
        path,
        percent: Math.min(99, Math.round((coverage.readChars / Math.max(1, coverage.total)) * 100)),
        sections: coverage.readSections.map((section) => section.title || '…'),
        sectionCount: outline.sections.length,
      });
    }
    if (partial.length > 0) {
      answer.partialReads = partial;
      this.ctx.sessions.touch(session);
    }
  }

  /**
   * Fills in the price of a call the provider did not price itself, from the
   * endpoint's model list or models.dev. Such prices are marked as estimates.
   */
  private async priceCall(resolution: ResolvedProvider, stats: CallStats): Promise<void> {
    if (typeof stats.cost === 'number') {
      return;
    }
    const profile = resolution.profile;
    const listed = this.ctx.models.find(profile, stats.model ?? profile.model)?.prices ?? this.ctx.models.find(profile, profile.model)?.prices;
    const prices = listed ?? (await this.ctx.catalog.lookup(profile).catch(() => null))?.prices ?? null;
    if (!prices) {
      return;
    }
    const cost = estimateCost(stats, prices);
    if (cost !== null) {
      stats.cost = cost;
      stats.costEstimated = true;
    }
  }

  /**
   * Asks the provider for the exact price and upstream provider of a
   * generation whose response lacked them (OpenRouter), and updates the
   * stored statistics when the answer arrives.
   */
  private completeLater(session: Session, resolution: ResolvedProvider, stats: CallStats, generationId: string | undefined): void {
    const lookup = resolution.provider.generationInfo?.bind(resolution.provider);
    if (!lookup || !generationId || ((stats.cost ?? null) !== null && !stats.costEstimated && stats.provider)) {
      return;
    }
    const attempt = (index: number): void => {
      window.setTimeout(() => {
        void lookup(generationId).then((info) => {
          if (info && info.cost !== null) {
            stats.cost = info.cost;
            stats.costEstimated = false;
          }
          if (info?.provider) {
            stats.provider = info.provider;
          }
          if (info) {
            // The chat may have been deleted meanwhile: saving it would bring it back.
            if (this.ctx.sessions.get(session.id) === session) {
              this.ctx.sessions.touch(session);
            }
          } else if (index + 1 < GENERATION_LOOKUP_DELAYS_MS.length) {
            attempt(index + 1);
          }
        });
      }, GENERATION_LOOKUP_DELAYS_MS[index]);
    };
    attempt(0);
  }

  private pointAtFirstReference(sources: ReferenceSource[]): void {
    for (const source of sources) {
      if (!source.handle || source.doc === null) {
        continue;
      }
      const range = resolveAnchor(source.doc, source.reference.anchor);
      if (range) {
        this.ctx.cursor.moveTo(source.reference.path, source.doc, range.from, range.to, t('cursor.looking'), 'reading');
        return;
      }
    }
  }

  private windowFor(resolution: ResolvedProvider): { size: number; source: WindowSource } | null {
    const profile = resolution.profile;
    if (profile.contextWindow > 0) {
      return { size: profile.contextWindow, source: 'profile' };
    }
    const key = `${profile.id}|${profile.baseUrl}|${profile.model}`;
    if (this.windows.has(key)) {
      return this.windows.get(key) ?? null;
    }
    if (!this.windowRequests.has(key)) {
      this.windowRequests.add(key);
      void detectContextWindow(resolution.provider, profile, this.ctx.catalog).then((detected) => {
        this.windowRequests.delete(key);
        this.windows.set(key, detected);
        this.trigger('context');
      });
    }
    return null;
  }

  /** Rough token estimate (about four characters per token) for sessions without a measurement. */
  private estimate(session: Session): number {
    let chars = buildSystemPrompt(this.ctx.settings().personalInstructions).length + 6000;
    for (const message of session.messages.slice(Math.max(0, lastSummaryIndex(session.messages)))) {
      chars += messageChars(message);
    }
    return Math.round(chars / 4);
  }

  private estimateSince(session: Session, since: number): number {
    let chars = 0;
    for (const message of session.messages) {
      if (message.createdAt > since) {
        chars += messageChars(message);
      }
    }
    return Math.round(chars / 4);
  }

  private sinkFor(sessionId: string): StreamSink {
    return {
      text: (snapshot) => this.setLive(sessionId, { ...this.liveOrDefault(sessionId), phase: 'writing', text: snapshot }),
      thinking: () => {
        const current = this.liveOrDefault(sessionId);
        if (current.phase === 'waiting') {
          this.setLive(sessionId, { ...current, phase: 'thinking' });
        }
      },
      tool: (name) => this.setLive(sessionId, { ...this.liveOrDefault(sessionId), phase: 'tool', tool: name }),
      research: (items) => this.setLive(sessionId, { ...this.liveOrDefault(sessionId), phase: 'researching', research: items }),
    };
  }

  private liveOrDefault(sessionId: string): LiveTurn {
    return this.live.get(sessionId) ?? { phase: 'waiting', text: '', tool: null, research: [], callStartedAt: Date.now() };
  }

  private setLive(sessionId: string, turn: LiveTurn): void {
    this.live.set(sessionId, turn);
    // Coalesce bursts of stream events into at most one UI update per frame.
    if (!this.liveTimers.has(sessionId)) {
      this.liveTimers.set(
        sessionId,
        window.setTimeout(() => {
          this.liveTimers.delete(sessionId);
          this.trigger('live', sessionId);
        }, 40),
      );
    }
  }

  private clearLive(sessionId: string): void {
    this.live.delete(sessionId);
    const timer = this.liveTimers.get(sessionId);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      this.liveTimers.delete(sessionId);
    }
    this.trigger('live', sessionId);
  }

  private askConsent(session: Session, card: Omit<ConsentMessage, 'id' | 'createdAt' | 'role' | 'status'>): Promise<ConsentStatus> {
    const message: ConsentMessage = { ...card, id: newId('m'), createdAt: Date.now(), role: 'consent', status: 'pending' };
    return new Promise<ConsentStatus>((resolve) => {
      this.consentWaiters.set(message.id, {
        sessionId: session.id,
        resolve: (status) => {
          if (message.status === 'pending') {
            message.status = status;
            this.ctx.sessions.touch(session);
          }
          resolve(status);
        },
      });
      this.push(session, message);
    });
  }

  private push(session: Session, message: ChatMessage): void {
    session.messages.push(message);
    this.ctx.sessions.touch(session);
  }

  private pushEvent(session: Session, text: string, tone: 'info' | 'warning' | 'error'): void {
    this.push(session, { id: newId('m'), createdAt: Date.now(), role: 'event', text, tone });
  }
}

/**
 * Finds a profile's context window: asks the server first (llama.cpp and
 * Strata via `/props`, OpenRouter and Anthropic via their model lists) and
 * falls back to models.dev for servers that do not say.
 *
 * @param provider - The profile's provider.
 * @param profile - The profile.
 * @param catalog - models.dev lookup.
 * @returns The window and where it came from, or `null` if nobody knows.
 */
export async function detectContextWindow(provider: LlmProvider, profile: ProviderProfile, catalog: ModelCatalog): Promise<{ size: number; source: WindowSource } | null> {
  const reported = await provider.contextWindow().catch(() => null);
  if (reported) {
    return { size: reported, source: 'server' };
  }
  const listed = await catalog.lookup(profile).catch(() => null);
  return listed ? { size: listed.window, source: 'models.dev' } : null;
}

function messageChars(message: ChatMessage): number {
  switch (message.role) {
    case 'user':
      return message.text.length + message.context.length;
    case 'assistant':
      return message.text.length + JSON.stringify(message.toolCalls).length;
    case 'tool':
      return message.content.length;
    case 'summary':
      return message.text.length + 300;
    default:
      return 0;
  }
}
