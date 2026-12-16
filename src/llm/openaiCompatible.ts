import { looksLikeContextOverflow } from '../core/compaction';
import { parseOpenAiModels, type ModelInfo } from '../core/models';
import { newId } from '../core/session';
import { t } from '../i18n';
import { effectiveEffort, type ProviderProfile } from '../settings';
import type { ToolCall } from '../types';
import { buildTurns, jsonToolProtocol, parseJsonToolCalls, stripThinking, type Turn } from './history';
import { BUFFERED_HEADER, joinUrl, obsidianFetch } from './http';
import { ChatCompletionAccumulator, visibleStreamText } from './openaiStream';
import { readSse } from './sse';
import { createStreamingFetch, type FetchLike } from './transport';
import { buildStats, isAbortError, LlmError, type GenerationInfo, type LlmProvider, type LlmRequest, type LlmResult, type StopKind } from './types';

interface OpenAIToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

const DISCOVERY_TIMEOUT_MS = 5000;

/** OpenRouter's list has hundreds of entries: give it more time. */
const MODEL_LIST_TIMEOUT_MS = 20000;

/**
 * Talks to any server with an OpenAI-compatible `/chat/completions` endpoint:
 * llama.cpp's `llama-server`, Strata, OpenRouter, LM Studio, Ollama and others.
 * Answers are streamed when enabled; token counts and llama.cpp-style
 * `timings` are read from the final chunk.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  private readonly streamingFetch: FetchLike = createStreamingFetch();

  /**
   * @param profile - Endpoint configuration.
   * @param apiKey - API key or `null` for servers without authentication.
   * @param streaming - Whether answers may be streamed.
   */
  constructor(private readonly profile: ProviderProfile, private readonly apiKey: string | null, private readonly streaming: boolean) {}

  /**
   * Sends one chat completion request.
   *
   * @param request - System prompt, history, tools, sink and abort signal.
   * @returns The parsed answer with statistics.
   * @throws {LlmError} On network errors, HTTP errors or unreadable responses.
   */
  async complete(request: LlmRequest): Promise<LlmResult> {
    const jsonMode = this.profile.toolMode === 'json';
    const system = jsonMode && request.tools.length > 0 ? `${request.system}\n\n${jsonToolProtocol(request.tools)}` : request.system;
    const turns = buildTurns(request.history, { pruneStaleNotes: this.profile.pruneOldNotes, handles: request.handles });
    const messages: OpenAIMessage[] = [{ role: 'system', content: system }, ...encode(turns, jsonMode)];
    const stream = this.streaming && request.sink !== undefined;

    const body: Record<string, unknown> = { messages, max_tokens: this.profile.maxTokens, stream };
    if (stream) {
      body.stream_options = { include_usage: true };
    }
    if (this.profile.model.trim()) {
      body.model = this.profile.model.trim();
    }
    if (this.profile.temperature !== null) {
      body.temperature = this.profile.temperature;
    }
    const effort = effectiveEffort('openai-compatible', request.effort ?? this.profile.effort);
    if (effort !== 'default') {
      // llama.cpp and Strata read `reasoning_effort` ("none" disables thinking); OpenRouter uses its `reasoning` object.
      if (/openrouter\.ai/i.test(this.profile.baseUrl)) {
        body.reasoning = { effort };
      } else {
        body.reasoning_effort = effort;
      }
    }
    if (!jsonMode && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
      body.tool_choice = 'auto';
    }

    const startedAt = Date.now();
    let response = await this.post(body, stream, request.signal);
    if (response.status === 400 && (body.reasoning_effort !== undefined || body.reasoning !== undefined)) {
      const text = await response.text().catch(() => '');
      if (!/reasoning|effort|thinking/i.test(text)) {
        throw httpError(response.status, text);
      }
      // The model's template rejects this level (llama.cpp answers 400): retry once with the server's default.
      delete body.reasoning_effort;
      delete body.reasoning;
      response = await this.post(body, stream, request.signal);
    }
    if (response.status >= 400) {
      const text = await response.text().catch(() => '');
      throw httpError(response.status, text);
    }

    const accumulator = new ChatCompletionAccumulator();
    let firstTokenAt: number | null = null;
    let lastVisible = '';
    const isJson = (response.headers.get('content-type') ?? '').includes('application/json');
    const streamed = stream && !isJson && !response.headers.has(BUFFERED_HEADER);

    try {
      if (!stream || isJson || !response.body) {
        accumulator.push(JSON.parse(await response.text()) as unknown);
      } else {
        for await (const event of readSse(response.body, request.signal)) {
          if (event.data === '[DONE]') {
            break;
          }
          let chunk: unknown;
          try {
            chunk = JSON.parse(event.data);
          } catch {
            continue;
          }
          const effect = accumulator.push(chunk);
          if ((effect.text || effect.thinking || effect.toolStarted) && firstTokenAt === null) {
            firstTokenAt = Date.now();
          }
          if (effect.thinking) {
            request.sink?.thinking();
          }
          if (effect.toolStarted) {
            request.sink?.tool(effect.toolStarted);
          }
          if (effect.text) {
            const visible = visibleStreamText(accumulator.content, jsonMode);
            if (visible !== lastVisible) {
              lastVisible = visible;
              request.sink?.text(visible);
            } else if (visible === '' && accumulator.content.includes('<think>')) {
              request.sink?.thinking();
            }
          }
        }
      }
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new LlmError(t('llm.invalidResponse'), error);
    }
    const endedAt = Date.now();

    if (accumulator.error && !accumulator.content && accumulator.toolCalls().length === 0) {
      throw new LlmError(t('llm.serverError', { detail: accumulator.error }), undefined, looksLikeContextOverflow(accumulator.error) ? 'context_overflow' : undefined);
    }
    if (!accumulator.finishReason && !accumulator.content && accumulator.toolCalls().length === 0) {
      throw new LlmError(t('llm.emptyResponse'));
    }

    let text = stripThinking(accumulator.content);
    let toolCalls: ToolCall[];
    if (jsonMode) {
      const parsed = parseJsonToolCalls(text, () => newId('call'));
      text = parsed.text;
      toolCalls = parsed.toolCalls;
    } else {
      toolCalls = accumulator.toolCalls().map((call) => ({ id: call.id || newId('call'), name: call.name || 'invalid_tool_call', arguments: parseArguments(call.arguments) }));
    }

    const finish = accumulator.finishReason;
    let stop: StopKind = 'other';
    if (toolCalls.length > 0) {
      stop = 'tool_use';
    } else if (finish === 'stop' || finish === 'end_turn' || finish === '') {
      stop = 'end';
    } else if (finish === 'length') {
      stop = 'max_tokens';
    } else if (finish === 'content_filter') {
      stop = 'refusal';
    }
    // A cut-off answer may contain an incomplete tool call: never run it.
    if (stop === 'max_tokens') {
      toolCalls = [];
    }

    const usage = accumulator.serverUsage();
    const stats = buildStats({
      startedAt,
      firstTokenAt,
      endedAt,
      inputTokens: usage.inputTokens,
      cachedTokens: usage.cachedTokens,
      outputTokens: usage.outputTokens,
      serverPrefillMs: usage.prefillMs,
      serverGenerationMs: usage.generationMs,
      serverTokensPerSecond: usage.tokensPerSecond,
      streamed,
    });
    stats.cost = usage.cost;
    stats.provider = accumulator.provider;
    stats.model = accumulator.model;
    const contextTokens = usage.inputTokens !== null ? usage.inputTokens + (usage.outputTokens ?? 0) : null;
    const generationId = accumulator.id && /^gen-[0-9A-Za-z-]+$/.test(accumulator.id) ? accumulator.id : undefined;
    return { text, toolCalls, stop, stats, contextTokens, generationId };
  }

  /**
   * Asks the server for its context window: llama.cpp and Strata report it
   * at `/props`, OpenRouter, Strata and others in the model list.
   *
   * @returns Tokens, or `null` if the server does not say.
   */
  async contextWindow(): Promise<number | null> {
    const root = this.profile.baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
    const props = await this.getJson(joinUrl(root, '/props'));
    const fromProps = pickNumber(props, ['default_generation_settings.n_ctx', 'n_ctx']);
    if (fromProps) {
      return fromProps;
    }
    const models = await this.getJson(joinUrl(this.profile.baseUrl, '/models'));
    const list = Array.isArray((models as { data?: unknown })?.data) ? ((models as { data: unknown[] }).data as Array<Record<string, unknown>>) : [];
    const wanted = this.profile.model.trim();
    const entry = (wanted ? list.find((model) => model.id === wanted) : undefined) ?? (list.length === 1 || !wanted ? list[0] : undefined);
    return entry ? pickNumber(entry, ['context_length', 'max_context_length', 'max_model_len', 'meta.n_ctx', 'top_provider.context_length', 'limit.context']) : null;
  }

  /**
   * Lists the models of the endpoint (`GET /models`).
   *
   * @returns The models, with names, context sizes and prices where the server lists them.
   * @throws {LlmError} When the server cannot be reached or answers with an error.
   */
  async listModels(): Promise<ModelInfo[]> {
    let response: Response | null;
    try {
      response = await withTimeout(obsidianFetch(joinUrl(this.profile.baseUrl, '/models'), { method: 'GET', headers: this.headers() }), MODEL_LIST_TIMEOUT_MS);
    } catch (error) {
      throw new LlmError(t('llm.noConnection', { url: this.profile.baseUrl }), error);
    }
    if (!response) {
      throw new LlmError(t('llm.noConnection', { url: this.profile.baseUrl }));
    }
    if (response.status >= 400) {
      throw httpError(response.status, await response.text().catch(() => ''));
    }
    try {
      return parseOpenAiModels(await response.json());
    } catch (error) {
      throw new LlmError(t('llm.invalidResponse'), error);
    }
  }

  /**
   * Asks OpenRouter for the price and upstream provider of a generation.
   *
   * @param id - Generation id (`gen-â€¦`).
   * @returns Price and provider, or `null` for other servers or while unknown.
   */
  async generationInfo(id: string): Promise<GenerationInfo | null> {
    if (!/openrouter\.ai/i.test(this.profile.baseUrl) || !/^gen-[0-9A-Za-z-]+$/.test(id)) {
      return null;
    }
    const raw = await this.getJson(`${joinUrl(this.profile.baseUrl, '/generation')}?id=${encodeURIComponent(id)}`);
    const data = typeof raw === 'object' && raw !== null ? (raw as { data?: Record<string, unknown> }).data : undefined;
    if (!data) {
      return null;
    }
    const cost = typeof data.total_cost === 'number' && Number.isFinite(data.total_cost) ? data.total_cost : null;
    const provider = typeof data.provider_name === 'string' && data.provider_name ? data.provider_name : null;
    return cost === null && provider === null ? null : { cost, provider };
  }

  private async post(body: Record<string, unknown>, stream: boolean, signal: AbortSignal | undefined): Promise<Response> {
    try {
      const fetcher = stream ? this.streamingFetch : obsidianFetch;
      return await fetcher(joinUrl(this.profile.baseUrl, '/chat/completions'), {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new LlmError(t('llm.noConnection', { url: this.profile.baseUrl }), error);
    }
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  private async getJson(url: string): Promise<unknown> {
    try {
      const response = await withTimeout(obsidianFetch(url, { method: 'GET', headers: this.headers() }), DISCOVERY_TIMEOUT_MS);
      if (!response || response.status >= 400) {
        return null;
      }
      return (await response.json()) as unknown;
    } catch {
      return null;
    }
  }
}

function encode(turns: Turn[], jsonMode: boolean): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  // Many chat templates reject two user messages in a row (e.g. after a run
  // that failed before the answer, or a JSON-mode tool result followed by a
  // user message), so consecutive user texts are joined.
  const pushUser = (content: string): void => {
    const last = out[out.length - 1];
    if (last && last.role === 'user' && typeof last.content === 'string') {
      last.content = `${last.content}\n\n${content}`;
    } else {
      out.push({ role: 'user', content });
    }
  };
  for (const turn of turns) {
    if (turn.role === 'user') {
      pushUser(turn.text);
    } else if (turn.role === 'assistant') {
      if (jsonMode) {
        const blocks = turn.toolCalls.map((call) => `\`\`\`tool\n${JSON.stringify({ name: call.name, arguments: call.arguments })}\n\`\`\``);
        out.push({ role: 'assistant', content: [turn.text, ...blocks].filter(Boolean).join('\n\n') || '…' });
      } else {
        out.push({
          role: 'assistant',
          content: turn.text || (turn.toolCalls.length > 0 ? null : '…'),
          tool_calls: turn.toolCalls.length > 0 ? turn.toolCalls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } })) : undefined,
        });
      }
    } else if (jsonMode) {
      pushUser(`TOOL RESULT for ${turn.name}${turn.isError ? ' (error)' : ''}:\n${turn.content}`);
    } else {
      out.push({ role: 'tool', tool_call_id: turn.toolCallId, content: turn.content });
    }
  }
  return out;
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : { __invalid: raw };
  } catch {
    return { __invalid: raw };
  }
}

function pickNumber(source: unknown, paths: string[]): number | null {
  for (const path of paths) {
    let value: unknown = source;
    for (const key of path.split('.')) {
      value = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
    }
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => resolve(null), ms);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      () => {
        window.clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function httpError(status: number, body: string): LlmError {
  const overflow = status === 413 || looksLikeContextOverflow(body);
  return new LlmError(describeHttpError(status, body), body, overflow ? 'context_overflow' : undefined);
}

function describeHttpError(status: number, body: string): string {
  let detail = '';
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } | string; message?: string };
    detail = typeof parsed.error === 'string' ? parsed.error : parsed.error?.message ?? parsed.message ?? '';
  } catch {
    detail = body.slice(0, 200);
  }
  const suffix = detail ? ` – ${detail}` : '';
  switch (status) {
    case 401:
    case 403:
      return t('llm.http.auth', { status }) + suffix;
    case 404:
      return t('llm.http.notFound') + suffix;
    case 429:
      return t('llm.http.rateLimit') + suffix;
    default:
      return t('llm.http.other', { status }) + suffix;
  }
}
