import { Events, type EventRef } from 'obsidian';
import { buildReferenceContext, type ReferenceSource } from '../core/references';
import { resolveAnchor } from '../core/anchor';
import { grantAccess, newId, scopeEntryFor } from '../core/session';
import { LlmError, type LlmProvider } from '../llm/types';
import type { ProviderProfile } from '../settings';
import type { ChatMessage, ConsentMessage, ConsentStatus, PassageReference, Session } from '../types';
import { buildTurnContext } from './context';
import { SYSTEM_PROMPT } from './prompt';
import { ToolExecutor, toolSpecs, type ToolContext } from './tools';

/** Result of resolving the provider for a session. */
export type ProviderResolution = { ok: true; provider: LlmProvider; profile: ProviderProfile } | { ok: false; message: string };

/** Dependencies of the runner. */
export interface RunnerContext extends Omit<ToolContext, 'askConsent'> {
  /** Picks and configures the provider for a session. */
  providerFor: (session: Session) => ProviderResolution;
}

/** Outcome of {@link AgentRunner.send}. */
export type SendResult = 'sent' | 'cancelled' | 'busy' | 'error';

interface RunState {
  stopped: boolean;
}

/**
 * Drives the conversation with the model for each session: asks for consent
 * to share the origin note, builds the per-turn context, runs the tool loop
 * with a step limit and keeps everything in the session history.
 *
 * Events: `running` (sessionId, isRunning).
 */
export class AgentRunner extends Events {
  private readonly runs = new Map<string, RunState>();
  private readonly consentWaiters = new Map<string, { sessionId: string; resolve: (status: ConsentStatus) => void }>();
  private readonly tools: ToolExecutor;

  /**
   * @param ctx - Dependencies.
   */
  constructor(private readonly ctx: RunnerContext) {
    super();
    this.tools = new ToolExecutor({ ...ctx, askConsent: (session, card) => this.askConsent(session, card) });
  }

  private pointAtFirstReference(sources: ReferenceSource[]): void {
    for (const source of sources) {
      if (!source.handle || source.doc === null) {
        continue;
      }
      const range = resolveAnchor(source.doc, source.reference.anchor);
      if (range) {
        this.ctx.cursor.moveTo(source.reference.path, source.doc, range.from, range.to, 'schaut hin', 'reading');
        return;
      }
    }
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
   * Tells whether the agent is working on a session.
   *
   * @param sessionId - Session id.
   * @returns `true` while a run is active.
   */
  isRunning(sessionId: string): boolean {
    return this.runs.has(sessionId);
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
    const run: RunState = { stopped: false };
    this.runs.set(session.id, run);
    this.trigger('running', session.id, true);
    let scopePaths: string[] = [];
    try {
      if (!scopeEntryFor(session, session.originPath)) {
        if (!this.ctx.notes.getFile(session.originPath)) {
          this.pushEvent(session, 'Die Notiz dieser Sitzung existiert nicht mehr.', 'error');
          return 'error';
        }
        const decision = await this.askConsent(session, { kind: 'origin', path: session.originPath });
        if (decision !== 'granted-read' && decision !== 'granted-write') {
          return 'cancelled';
        }
        grantAccess(session, session.originPath, decision === 'granted-write' ? 'write' : 'read', 'origin');
        this.ctx.sessions.touch(session);
      }

      const resolution = this.ctx.providerFor(session);
      if (!resolution.ok) {
        this.pushEvent(session, resolution.message, 'error');
        return 'error';
      }

      const settings = this.ctx.settings();
      const { context, embeddedPaths } = await buildTurnContext(session, this.ctx.notes, settings);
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

      for (let step = 0; step < settings.maxSteps; step++) {
        if (run.stopped) {
          break;
        }
        const result = await resolution.provider.complete({
          system: SYSTEM_PROMPT,
          history: session.messages,
          tools: toolSpecs(session),
          epoch: session.historyEpoch,
          handles: session.handles,
        });
        if (run.stopped) {
          break;
        }
        this.push(session, { id: newId('m'), createdAt: Date.now(), role: 'assistant', text: result.text, toolCalls: result.toolCalls, raw: result.raw });

        if (result.stop === 'refusal') {
          this.pushEvent(session, `Das Modell hat die Anfrage abgelehnt${result.stopDetail ? ` (Kategorie: ${result.stopDetail})` : ''}.`, 'warning');
          break;
        }
        if (result.stop === 'max_tokens') {
          this.pushEvent(session, 'Die Antwort wurde wegen des Token-Limits abgeschnitten. Erhöhe „Max. Ausgabe-Tokens“ im Profil.', 'warning');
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
              summary: 'Abgebrochen',
              icon: 'circle-slash',
            });
            continue;
          }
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
          });
          scopePaths = session.scope.map((entry) => entry.path);
          this.ctx.cursor.setRunning(scopePaths, true);
        }
        if (step === settings.maxSteps - 1) {
          this.pushEvent(session, `Schrittlimit erreicht (${settings.maxSteps}). Schreib „weiter“, damit der Agent fortfährt.`, 'warning');
        }
      }
      if (run.stopped) {
        this.pushEvent(session, 'Gestoppt.', 'info');
      }
      return 'sent';
    } catch (error) {
      if (error instanceof LlmError) {
        console.warn('[scoped-agent]', error.message, error.cause);
        this.pushEvent(session, error.message, 'error');
      } else {
        console.error('[scoped-agent] Run failed', error);
        this.pushEvent(session, 'Unerwarteter Fehler. Details stehen in der Entwicklerkonsole.', 'error');
      }
      return 'error';
    } finally {
      this.runs.delete(session.id);
      this.ctx.cursor.setRunning(scopePaths, false);
      this.ctx.sessions.touch(session);
      this.trigger('running', session.id, false);
    }
  }

  /**
   * Stops a running session. The current model request finishes in the
   * background but its answer is discarded; open consent cards are cancelled.
   *
   * @param sessionId - Session id.
   */
  stop(sessionId: string): void {
    const run = this.runs.get(sessionId);
    if (run) {
      run.stopped = true;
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
