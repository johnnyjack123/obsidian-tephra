import { Events, type EventRef } from 'obsidian';
import { resolveAnchor } from '../core/anchor';
import { buildReferenceContext, type ReferenceSource } from '../core/references';
import { grantAccess, newId, scopeEntryFor } from '../core/session';
import { t } from '../i18n';
import { isAbortError, LlmError, type LlmProvider, type StreamSink } from '../llm/types';
import type { ProviderProfile } from '../settings';
import type { ChatMessage, ConsentMessage, ConsentStatus, PassageReference, ResearchItem, Session } from '../types';
import { buildTurnContext } from './context';
import { SYSTEM_PROMPT } from './prompt';
import { ToolExecutor, toolSpecs, type ToolContext } from './tools';

/** Result of resolving the provider for a session. */
export type ProviderResolution = { ok: true; provider: LlmProvider; profile: ProviderProfile; nativeWeb: boolean } | { ok: false; message: string };

/** Dependencies of the runner. */
export interface RunnerContext extends Omit<ToolContext, 'askConsent'> {
  /** Picks and configures the provider for a session. */
  providerFor: (session: Session) => ProviderResolution;
}

/** Outcome of {@link AgentRunner.send}. */
export type SendResult = 'sent' | 'cancelled' | 'busy' | 'error';

/** What the agent is doing right now, for the live view in the chat. */
export interface LiveTurn {
  /** Current activity. */
  phase: 'waiting' | 'thinking' | 'writing' | 'tool' | 'researching';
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
}

interface RunState {
  stopped: boolean;
  controller: AbortController;
}

/** Maximum resumes of a paused server-side tool loop per message. */
const MAX_PAUSE_RESUMES = 5;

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
  private readonly windows = new Map<string, number | null>();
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
      return { used: null, window: null, estimated: true };
    }
    const window = this.windowFor(resolved);
    const measured = session.usage && session.usage.profileId === resolved.profile.id ? session.usage : null;
    if (measured) {
      return { used: measured.tokens + this.estimateSince(session, measured.at), window, estimated: false };
    }
    return { used: this.estimate(session), window, estimated: true };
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
    this.trigger('running', session.id, true);
    let scopePaths: string[] = [];
    try {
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
      const { context, embeddedPaths } = await buildTurnContext(session, this.ctx.notes, settings, {
        enabled: session.web === true,
        problem: resolution.nativeWeb ? null : this.ctx.web.problem(),
      });
      const sources: ReferenceSource[] = [];
      for (const reference of references) {
        // Only shared notes are read; for other notes just the selected text is used.
        const entry = scopeEntryFor(session, reference.path);
        sources.push({ reference, handle: entry?.handle ?? null, doc: entry ? await this.ctx.notes.readContent(reference.path) : null });
      }
      const selections = buildReferenceContext(sources);
      this.push(session, {
        id: newId('m'),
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

      const tools = toolSpecs({ clientWebTools: !resolution.nativeWeb });
      let container: string | undefined;
      let resumes = 0;
      for (let step = 0; step < settings.maxSteps; step++) {
        if (run.stopped) {
          break;
        }
        this.setLive(session.id, { phase: 'waiting', text: '', tool: null, research: [], callStartedAt: Date.now() });
        const result = await resolution.provider.complete({
          system: SYSTEM_PROMPT,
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
        if (run.stopped) {
          break;
        }
        container = result.container;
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
        if (result.contextTokens !== null) {
          session.usage = { tokens: result.contextTokens, at: Date.now(), profileId: resolution.profile.id };
        }

        if (result.stop === 'refusal') {
          this.pushEvent(session, result.stopDetail ? t('run.refusalCategory', { category: result.stopDetail }) : t('run.refusal'), 'warning');
          break;
        }
        if (result.stop === 'max_tokens') {
          this.pushEvent(session, t('run.maxTokens'), 'warning');
        }
        if (result.stop === 'context') {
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
          });
          scopePaths = session.scope.map((entry) => entry.path);
          this.ctx.cursor.setRunning(scopePaths, true);
        }
        if (step === settings.maxSteps - 1) {
          this.pushEvent(session, t('run.stepLimit', { steps: settings.maxSteps }), 'warning');
        }
      }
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
        console.warn('[scoped-agent]', error.message, error.cause);
        this.pushEvent(session, error.message, 'error');
      } else {
        console.error('[scoped-agent] Run failed', error);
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

  private windowFor(resolution: Extract<ProviderResolution, { ok: true }>): number | null {
    const profile = resolution.profile;
    if (profile.contextWindow > 0) {
      return profile.contextWindow;
    }
    const key = `${profile.id}|${profile.baseUrl}|${profile.model}`;
    if (this.windows.has(key)) {
      return this.windows.get(key) ?? null;
    }
    if (!this.windowRequests.has(key)) {
      this.windowRequests.add(key);
      void resolution.provider
        .contextWindow()
        .catch(() => null)
        .then((size) => {
          this.windowRequests.delete(key);
          this.windows.set(key, size);
          this.trigger('context');
        });
    }
    return null;
  }

  /** Rough token estimate (about four characters per token) for sessions without a measurement. */
  private estimate(session: Session): number {
    let chars = SYSTEM_PROMPT.length + 6000;
    for (const message of session.messages) {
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

function messageChars(message: ChatMessage): number {
  switch (message.role) {
    case 'user':
      return message.text.length + message.context.length;
    case 'assistant':
      return message.text.length + JSON.stringify(message.toolCalls).length;
    case 'tool':
      return message.content.length;
    default:
      return 0;
  }
}
