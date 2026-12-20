import Anthropic from '@anthropic-ai/sdk';
import { looksLikeContextOverflow } from '../core/compaction';
import { parseAnthropicModels, type ModelInfo } from '../core/models';
import { t } from '../i18n';
import { effectiveEffort, type ProviderProfile } from '../settings';
import type { ToolCall } from '../types';
import { extractResearch, joinTextBlocks } from './anthropicBlocks';
import { buildTurns, type Turn } from './history';
import { obsidianFetch } from './http';
import { createStreamingFetch, type FetchLike } from './transport';
import { buildStats, isAbortError, LlmError, type LlmProvider, type LlmRequest, type LlmResult, type StopKind } from './types';

type MessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type ContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type ToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

const FALLBACK_BETA = 'server-side-fallback-2026-07-01';

/** Maximum server-side searches or fetches per request, to bound cost. */
const WEB_MAX_USES = 5;

/**
 * Header names the SDK would add from the `ANTHROPIC_CUSTOM_HEADERS`
 * environment variable. On desktop the renderer process can see the shell
 * environment; those headers must not leak to an endpoint the user configured
 * in the plugin, so they are removed before the request leaves.
 */
function environmentHeaderNames(): Set<string> {
  // The Node process the SDK reads its environment from; missing on mobile.
  const env = typeof process === 'undefined' ? undefined : process.env;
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
 * Creates the fetch used by the SDK: the given transport without headers
 * that came from the environment instead of the plugin configuration. If the
 * environment tried to override the credential, the configured key is set again
 * in the header the SDK uses for it (`x-api-key`).
 *
 * @param apiKey - The key configured in the plugin, if any.
 * @param base - Underlying transport (streaming or buffered).
 * @returns A fetch-compatible function.
 */
export function createIsolatedFetch(apiKey: string | null, base: FetchLike): FetchLike {
  return async (input, init) => {
    const blocked = environmentHeaderNames();
    if (blocked.size === 0 || !init?.headers) {
      return base(input, init);
    }
    const headers = new Headers(init.headers);
    for (const name of blocked) {
      if (name !== 'anthropic-version' && name !== 'content-type') {
        headers.delete(name);
      }
    }
    if (apiKey && blocked.has('x-api-key')) {
      headers.set('x-api-key', apiKey);
    }
    return base(input, { ...init, headers });
  };
}

/**
 * Tells whether a model supports the web tool versions with dynamic
 * filtering (Claude 4.6 and later, Fable and Mythos).
 *
 * @param model - Model id.
 * @returns `true` for current models.
 */
function supportsDynamicWebTools(model: string): boolean {
  return /claude-(fable|mythos)/.test(model) || /claude-(opus|sonnet|haiku)-(4-[6-9]|[5-9])/.test(model);
}

/**
 * Talks to the Anthropic Messages API (or an Anthropic-compatible endpoint)
 * through the official SDK.
 *
 * The history is sent append-only and earlier assistant turns are replayed
 * with their original content blocks (including thinking and server tool
 * blocks), which current Claude models require. The prompt is cached with
 * automatic caching, so mode switches (which only change the new user
 * message) keep the cached prefix.
 */
export class AnthropicProvider implements LlmProvider {
  private readonly client: Anthropic;
  private readonly official: boolean;

  /**
   * @param profile - Endpoint configuration.
   * @param apiKey - API key; required by the official API.
   * @param streaming - Whether answers may be streamed.
   */
  constructor(private readonly profile: ProviderProfile, apiKey: string | null, private readonly streaming: boolean) {
    const baseURL = profile.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    this.official = /^https:\/\/api\.anthropic\.com$/i.test(baseURL);
    this.client = new Anthropic({
      // Always pass the key explicitly (even empty): then the SDK reads no
      // credential from the environment or from local CLI profiles.
      apiKey: apiKey ?? '',
      baseURL,
      dangerouslyAllowBrowser: true,
      fetch: createIsolatedFetch(apiKey, streaming ? createStreamingFetch() : obsidianFetch),
      maxRetries: 2,
    });
  }

  /**
   * Sends one Messages request, streaming the answer into `request.sink`
   * when possible.
   *
   * @param request - System prompt, history, tools, sink and abort signal.
   * @returns The parsed answer with statistics, the raw content kept for replay.
   * @throws {LlmError} With a user-facing message for API and connection errors.
   */
  async complete(request: LlmRequest): Promise<LlmResult> {
    const model = this.profile.model.trim();
    if (!model) {
      throw new LlmError(t('llm.anthropic.noModel'));
    }
    const turns = buildTurns(request.history, { pruneStaleNotes: false, handles: request.handles });
    const tools: NonNullable<CreateParams['tools']> = request.tools.map((tool) => ({ name: tool.name, description: tool.description, input_schema: tool.parameters }));
    if (request.nativeWeb && this.official) {
      // Only the server-side search: the server-side web_fetch would open any URL in the context,
      // including one the agent wrote into a note itself. The plugin's own web_fetch checks where a URL came from.
      if (supportsDynamicWebTools(model)) {
        tools.push({ type: 'web_search_20260318', name: 'web_search', max_uses: WEB_MAX_USES });
      } else {
        tools.push({ type: 'web_search_20250305', name: 'web_search', max_uses: WEB_MAX_USES });
      }
    }
    const params: CreateParams = {
      model,
      max_tokens: this.profile.maxTokens,
      system: request.system,
      messages: this.encode(turns, request.epoch),
      tools,
    };
    const effort = effectiveEffort('anthropic', request.effort ?? this.profile.effort);
    if (effort !== 'default' && effort !== 'none') {
      params.output_config = { effort };
    }
    if (request.container) {
      params.container = request.container;
    }
    if (this.official) {
      params.cache_control = { type: 'ephemeral' };
      if (this.profile.refusalFallback) {
        params.betas = [FALLBACK_BETA];
        params.fallbacks = 'default';
      }
    }

    const startedAt = Date.now();
    let firstTokenAt: number | null = null;
    let response: BetaMessage;
    const streamed = this.streaming && request.sink !== undefined;
    try {
      if (streamed && request.sink) {
        const sink = request.sink;
        const stream = this.client.beta.messages.stream(params, { signal: request.signal });
        let lastText = '';
        let lastResearch = '';
        stream.on('streamEvent', (event, snapshot) => {
          if (event.type === 'content_block_start') {
            firstTokenAt ??= Date.now();
            const type = event.content_block.type;
            if (type === 'thinking' || type === 'redacted_thinking') {
              sink.thinking();
            } else if (type === 'tool_use') {
              sink.tool(event.content_block.name);
            }
          } else if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            const text = joinTextBlocks(snapshot.content);
            if (text !== lastText) {
              lastText = text;
              sink.text(text);
            }
          } else if (event.type === 'content_block_stop') {
            const research = extractResearch(snapshot.content);
            const key = JSON.stringify(research);
            if (research.length > 0 && key !== lastResearch) {
              lastResearch = key;
              sink.research(research);
            }
          }
        });
        response = await stream.finalMessage();
      } else {
        response = await this.client.beta.messages.create(params, { signal: request.signal });
      }
    } catch (error) {
      if (isAbortError(error) || request.signal?.aborted) {
        throw new DOMException('The request was aborted.', 'AbortError');
      }
      throw toLlmError(error, this.profile.baseUrl);
    }
    const endedAt = Date.now();

    const content = response.content as unknown[];
    const text = joinTextBlocks(content);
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
      case 'pause_turn':
        stop = 'pause';
        break;
      case 'model_context_window_exceeded':
        stop = 'context';
        break;
      case 'refusal':
        stop = 'refusal';
        stopDetail = response.stop_details?.category ?? undefined;
        break;
      default:
        stop = toolCalls.length > 0 ? 'tool_use' : 'end';
    }

    const usage = response.usage;
    const cacheRead = usage.cache_read_input_tokens ?? 0;
    const cacheWrite = usage.cache_creation_input_tokens ?? 0;
    const inputTokens = usage.input_tokens + cacheRead + cacheWrite;
    const stats = buildStats({
      startedAt,
      firstTokenAt,
      endedAt,
      inputTokens,
      cachedTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: usage.output_tokens,
      streamed,
    });
    // With refusal fallbacks the answer may come from another model than the one requested.
    stats.model = typeof response.model === 'string' ? response.model : null;

    // A refusal or the token limit can cut a tool call off mid-input: never run
    // those, and do not replay the raw turn, which would contain an unanswered call.
    const truncated = stop === 'refusal' || stop === 'max_tokens' || stop === 'context';
    const research = extractResearch(content);
    return {
      text,
      toolCalls: truncated ? [] : toolCalls,
      stop,
      stopDetail,
      stats,
      contextTokens: inputTokens + usage.output_tokens,
      research: research.length > 0 ? research : undefined,
      container: response.container?.id ?? request.container,
      raw: truncated && toolCalls.length > 0 ? undefined : { provider: 'anthropic', model, epoch: request.epoch, content },
    };
  }

  /**
   * Reads the model's input window from the Models API.
   *
   * @returns Tokens, or `null` if the endpoint does not provide it.
   */
  async contextWindow(): Promise<number | null> {
    const model = this.profile.model.trim();
    if (!model) {
      return null;
    }
    try {
      const info = await this.client.models.retrieve(model);
      return typeof info.max_input_tokens === 'number' && info.max_input_tokens > 0 ? info.max_input_tokens : null;
    } catch {
      return null;
    }
  }

  /**
   * Lists the models of the Models API.
   *
   * @returns Active and deprecated models, newest first as the API returns them.
   * @throws {LlmError} When the list cannot be loaded.
   */
  async listModels(): Promise<ModelInfo[]> {
    try {
      const items: unknown[] = [];
      for await (const model of this.client.models.list({ limit: 100 })) {
        items.push(model);
        if (items.length >= 1000) {
          break;
        }
      }
      return parseAnthropicModels(items);
    } catch (error) {
      throw new LlmError(error instanceof Error && error.message ? error.message : t('llm.invalidResponse'), error);
    }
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
    return new LlmError(t('llm.anthropic.auth'), error);
  }
  if (error instanceof Anthropic.PermissionDeniedError) {
    return new LlmError(t('llm.anthropic.permission'), error);
  }
  if (error instanceof Anthropic.NotFoundError) {
    return new LlmError(t('llm.anthropic.notFound'), error);
  }
  if (error instanceof Anthropic.RateLimitError) {
    return new LlmError(t('llm.anthropic.rateLimit'), error);
  }
  if (error instanceof Anthropic.APIError && looksLikeContextOverflow(error.message)) {
    return new LlmError(t('llm.anthropic.badRequest', { detail: error.message }), error, 'context_overflow');
  }
  if (error instanceof Anthropic.BadRequestError) {
    return new LlmError(t('llm.anthropic.badRequest', { detail: error.message }), error);
  }
  if (error instanceof Anthropic.APIConnectionError) {
    return new LlmError(t('llm.noConnection', { url: baseUrl }), error);
  }
  if (error instanceof Anthropic.APIError) {
    return new LlmError(t('llm.anthropic.other', { status: typeof error.status === 'number' ? error.status : '?', detail: error.message }), error);
  }
  return new LlmError(t('llm.anthropic.unexpected'), error);
}
