import Anthropic from '@anthropic-ai/sdk';
import type { ProviderProfile } from '../settings';
import type { ToolCall } from '../types';
import { buildTurns, type Turn } from './history';
import { obsidianFetch } from './http';
import { LlmError, type LlmProvider, type LlmRequest, type LlmResult, type StopKind } from './types';

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type ToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/**
 * Header names the SDK would add from the `ANTHROPIC_CUSTOM_HEADERS`
 * environment variable. On desktop the renderer process can see the shell
 * environment; those headers must not leak to an endpoint the user configured
 * in the plugin, so they are removed before the request leaves.
 */
function environmentHeaderNames(): Set<string> {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const raw = env?.ANTHROPIC_CUSTOM_HEADERS ?? '';
  const names = new Set<string>();
  for (const line of raw.split('\n')) {
    const colon = line.indexOf(':');
    if (colon > 0) {
      names.add(line.slice(0, colon).trim().toLowerCase());
    }
  }
  return names;
}

/**
 * Creates the fetch used by the SDK: Obsidian's transport without headers
 * that came from the environment instead of the plugin configuration. If the
 * environment tried to override the credential, the configured key is set again.
 *
 * @param apiKey - The key configured in the plugin, if any.
 * @returns A fetch-compatible function.
 */
function createIsolatedFetch(apiKey: string | null): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return async (input, init) => {
    const blocked = environmentHeaderNames();
    if (blocked.size === 0 || !init?.headers) {
      return obsidianFetch(input, init);
    }
    const headers = new Headers(init.headers);
    for (const name of blocked) {
      if (name !== 'anthropic-version' && name !== 'content-type') {
        headers.delete(name);
      }
    }
    if (apiKey && (blocked.has('authorization') || blocked.has('x-api-key'))) {
      headers.set('authorization', `Bearer ${apiKey}`);
    }
    return obsidianFetch(input, { ...init, headers });
  };
}

/**
 * Talks to the Anthropic Messages API (or an Anthropic-compatible endpoint)
 * through the official SDK. Requests go through Obsidian's `requestUrl` so
 * no CORS setup is needed.
 *
 * The history is sent append-only and earlier assistant turns are replayed
 * with their original content blocks (including thinking blocks), which
 * current Claude models require.
 */
export class AnthropicProvider implements LlmProvider {
  private readonly client: Anthropic;
  private readonly official: boolean;

  /**
   * @param profile - Endpoint configuration.
   * @param apiKey - API key; required by the official API.
   */
  constructor(private readonly profile: ProviderProfile, apiKey: string | null) {
    const baseURL = profile.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    this.official = /^https:\/\/api\.anthropic\.com$/i.test(baseURL);
    this.client = new Anthropic({
      // Always pass the key explicitly (even empty): then the SDK reads no
      // credential from the environment or from local CLI profiles.
      apiKey: apiKey ?? '',
      baseURL,
      dangerouslyAllowBrowser: true,
      fetch: createIsolatedFetch(apiKey),
      maxRetries: 2,
    });
  }

  /**
   * Sends one non-streaming Messages request.
   *
   * @param request - System prompt, history and tools.
   * @returns The parsed answer, with the raw content kept for replay.
   * @throws {LlmError} With a user-facing message for API and connection errors.
   */
  async complete(request: LlmRequest): Promise<LlmResult> {
    const model = this.profile.model.trim();
    if (!model) {
      throw new LlmError('Im Anthropic-Profil ist kein Modell eingetragen.');
    }
    const turns = buildTurns(request.history, { pruneStaleNotes: false, handles: request.handles });
    const params: CreateParams = {
      model,
      max_tokens: this.profile.maxTokens,
      system: request.system,
      messages: this.encode(turns, request.epoch),
      tools: request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters })),
    };
    if (this.profile.effort !== 'default') {
      params.output_config = { effort: this.profile.effort };
    }
    if (this.official) {
      params.cache_control = { type: 'ephemeral' };
      if (this.profile.refusalFallback) {
        params.betas = [FALLBACK_BETA];
        params.fallbacks = 'default';
      }
    }

    let response: Anthropic.Beta.Messages.BetaMessage;
    try {
      response = await this.client.beta.messages.create(params);
    } catch (error) {
      throw toLlmError(error, this.profile.baseUrl);
    }

    const text = response.content
      .filter((block): block is Anthropic.Beta.Messages.BetaTextBlock => block.type === 'text')
      .map((block) => block.text)
      .join('\n')
      .trim();
    const toolCalls: ToolCall[] = response.content
      .filter((block): block is Anthropic.Beta.Messages.BetaToolUseBlock => block.type === 'tool_use')
      .map((block) => ({
        id: block.id,
        name: block.name,
        arguments: typeof block.input === 'object' && block.input !== null ? (block.input as Record<string, unknown>) : {},
      }));

    let stop: StopKind = 'other';
    let stopDetail: string | undefined;
    switch (response.stop_reason) {
      case 'end_turn':
      case 'stop_sequence':
        stop = 'end';
        break;
      case 'tool_use':
        stop = 'tool_use';
        break;
      case 'max_tokens':
        stop = 'max_tokens';
        break;
      case 'refusal':
        stop = 'refusal';
        stopDetail = response.stop_details?.category ?? undefined;
        break;
      default:
        stop = toolCalls.length > 0 ? 'tool_use' : 'end';
    }

    // A refusal or the token limit can cut a tool call off mid-input: never run
    // those, and do not replay the raw turn, which would contain an unanswered call.
    const truncated = stop === 'refusal' || stop === 'max_tokens';
    return {
      text,
      toolCalls: truncated ? [] : toolCalls,
      stop,
      stopDetail,
      raw: truncated && toolCalls.length > 0 ? undefined : { provider: 'anthropic', model, epoch: request.epoch, content: response.content as unknown[] },
    };
  }

  private encode(turns: Turn[], epoch: number): MessageParam[] {
    const model = this.profile.model.trim();
    const messages: MessageParam[] = [];
    let pendingResults: ToolResultBlockParam[] = [];

    const flushResults = (): void => {
      if (pendingResults.length > 0) {
        messages.push({ role: 'user', content: pendingResults });
        pendingResults = [];
      }
    };

    for (const turn of turns) {
      if (turn.role === 'tool') {
        pendingResults.push({ type: 'tool_result', tool_use_id: turn.toolCallId, content: turn.content, is_error: turn.isError || undefined });
        continue;
      }
      flushResults();
      if (turn.role === 'user') {
        messages.push({ role: 'user', content: turn.text });
        continue;
      }
      const replayable = turn.raw && turn.raw.provider === 'anthropic' && turn.raw.model === model && turn.raw.epoch === epoch;
      if (replayable && turn.raw) {
        messages.push({ role: 'assistant', content: turn.raw.content as ContentBlockParam[] });
        continue;
      }
      const content: ContentBlockParam[] = [];
      if (turn.text) {
        content.push({ type: 'text', text: turn.text });
      }
      for (const call of turn.toolCalls) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
      }
      if (content.length === 0) {
        content.push({ type: 'text', text: '…' });
      }
      messages.push({ role: 'assistant', content });
    }
    flushResults();
    return messages;
  }
}

function toLlmError(error: unknown, baseUrl: string): LlmError {
  if (error instanceof Anthropic.AuthenticationError) {
    return new LlmError('Der Anthropic-API-Schlüssel fehlt oder ist ungültig (401).', error);
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new LlmError('Keine Berechtigung für dieses Modell oder diese Funktion (403).', error);
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new LlmError('Modell oder Endpunkt nicht gefunden (404). Prüfe den Modellnamen.', error);
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new LlmError('Rate-Limit erreicht (429). Bitte kurz warten und erneut senden.', error);
  }
  if (error instanceof Anthropic.BadRequestError) {
    return new LlmError(`Die Anfrage wurde abgelehnt (400): ${error.message}`, error);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new LlmError(`Keine Verbindung zu ${baseUrl}.`, error);
  }
  if (error instanceof Anthropic.APIError) {
    return new LlmError(`Fehler der Anthropic-API (${error.status ?? '?'}): ${error.message}`, error);
  }
  return new LlmError('Unerwarteter Fehler bei der Anfrage an Anthropic.', error);
}
