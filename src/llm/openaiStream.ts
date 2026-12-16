/**
 * Pure helpers for OpenAI-compatible chat completions: accumulating streamed
 * chunks and reading token counts and timings from `usage` and llama.cpp-style
 * `timings` objects (llama.cpp, Strata).
 */

/** A tool call being assembled from stream deltas. */
export interface PartialToolCall {
  /** Provider id (may arrive late or never). */
  id: string;
  /** Tool name. */
  name: string;
  /** Concatenated JSON argument fragments. */
  arguments: string;
}

/** Token counts and timings reported by the server. */
export interface ServerUsage {
  /** Prompt tokens including cached ones. */
  inputTokens: number | null;
  /** Prompt tokens reused from the cache. */
  cachedTokens: number | null;
  /** Generated tokens. */
  outputTokens: number | null;
  /** Prompt processing time reported by the server. */
  prefillMs: number | null;
  /** Generation time reported by the server. */
  generationMs: number | null;
  /** Output speed reported by the server. */
  tokensPerSecond: number | null;
  /** Price in US dollars (OpenRouter's `usage.cost`). */
  cost: number | null;
}

/** What changed with one chunk. */
export interface ChunkEffect {
  /** Visible text changed. */
  text: boolean;
  /** The chunk carried reasoning. */
  thinking: boolean;
  /** Name of a tool call that started with this chunk. */
  toolStarted: string | null;
}

/** Collects streamed chat completion chunks into one answer. */
export class ChatCompletionAccumulator {
  /** Raw content as streamed (may contain `<think>` sections or tool blocks). */
  content = '';
  /** Finish reason of the first choice. */
  finishReason = '';
  /** Error message sent inside the stream, if any. */
  error: string | null = null;
  /** Upstream provider named in the response (OpenRouter), if any. */
  provider: string | null = null;
  /** Model named in the response, if any. */
  model: string | null = null;
  /** Response id, if any (OpenRouter: the generation id). */
  id: string | null = null;
  private readonly calls = new Map<number, PartialToolCall>();
  private usage: Record<string, unknown> | null = null;
  private timings: Record<string, unknown> | null = null;

  /**
   * Adds one parsed chunk (or a complete non-streaming response).
   *
   * @param chunk - Parsed JSON of a `data:` line or a full response.
   * @returns What changed.
   */
  push(chunk: unknown): ChunkEffect {
    const effect: ChunkEffect = { text: false, thinking: false, toolStarted: null };
    if (typeof chunk !== 'object' || chunk === null) {
      return effect;
    }
    const record = chunk as Record<string, unknown>;
    if (isRecord(record.usage)) {
      this.usage = record.usage;
    }
    if (isRecord(record.timings)) {
      this.timings = record.timings;
    }
    if (typeof record.provider === 'string' && record.provider) {
      this.provider = record.provider;
    }
    if (typeof record.model === 'string' && record.model) {
      this.model = record.model;
    }
    if (typeof record.id === 'string' && record.id) {
      this.id = record.id;
    }
    if (isRecord(record.error)) {
      this.error = typeof record.error.message === 'string' ? record.error.message : 'error';
    } else if (typeof record.error === 'string') {
      this.error = record.error;
    }
    const choices = Array.isArray(record.choices) ? record.choices : [];
    const choice = choices.find((c: unknown) => isRecord(c) && (c.index === undefined || c.index === 0)) as Record<string, unknown> | undefined;
    if (!choice) {
      return effect;
    }
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
      this.finishReason = choice.finish_reason;
    }
    // Streaming chunks carry `delta`, complete responses carry `message`.
    const delta = isRecord(choice.delta) ? choice.delta : isRecord(choice.message) ? choice.message : null;
    if (!delta) {
      return effect;
    }
    const text = contentToText(delta.content);
    if (text) {
      this.content += text;
      effect.text = true;
    }
    if (hasText(delta.reasoning_content) || hasText(delta.reasoning) || hasText(delta.thinking)) {
      effect.thinking = true;
    }
    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((raw: unknown, position: number) => {
        if (!isRecord(raw)) {
          return;
        }
        const index = typeof raw.index === 'number' ? raw.index : position;
        const fn = isRecord(raw.function) ? raw.function : {};
        let call = this.calls.get(index);
        if (!call) {
          call = { id: '', name: '', arguments: '' };
          this.calls.set(index, call);
        }
        if (typeof raw.id === 'string' && raw.id) {
          call.id = raw.id;
        }
        if (typeof fn.name === 'string' && fn.name) {
          const started = call.name === '';
          call.name = started ? fn.name : call.name;
          if (started) {
            effect.toolStarted = fn.name;
          }
        }
        if (typeof fn.arguments === 'string') {
          call.arguments += fn.arguments;
        } else if (isRecord(fn.arguments)) {
          call.arguments = JSON.stringify(fn.arguments);
        }
      });
    }
    return effect;
  }

  /**
   * Returns the tool calls in index order.
   *
   * @returns Assembled calls.
   */
  toolCalls(): PartialToolCall[] {
    return [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);
  }

  /**
   * Reads token counts and timings from the collected `usage` and `timings`.
   *
   * @returns Normalized server usage.
   */
  serverUsage(): ServerUsage {
    return readUsage(this.usage, this.timings);
  }
}

/**
 * Normalizes OpenAI `usage` and llama.cpp `timings` objects.
 *
 * @param usage - `usage` object or `null`.
 * @param timings - `timings` object or `null`.
 * @returns Normalized values; `null` for anything not reported.
 */
export function readUsage(usage: Record<string, unknown> | null, timings: Record<string, unknown> | null): ServerUsage {
  const details = usage && isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : null;
  const promptN = num(timings?.prompt_n);
  const cacheN = num(timings?.cache_n);
  const predictedN = num(timings?.predicted_n);
  let inputTokens = num(usage?.prompt_tokens);
  if (inputTokens === null && promptN !== null) {
    inputTokens = promptN + (cacheN ?? 0);
  }
  let cachedTokens = num(details?.cached_tokens);
  if (cachedTokens === null) {
    cachedTokens = cacheN;
  }
  const outputTokens = num(usage?.completion_tokens) ?? predictedN;
  return {
    inputTokens,
    cachedTokens,
    outputTokens,
    prefillMs: num(timings?.prompt_ms),
    generationMs: num(timings?.predicted_ms),
    tokensPerSecond: num(timings?.predicted_per_second),
    cost: num(usage?.cost),
  };
}

/**
 * Removes reasoning sections and tool blocks from streamed text for display.
 * An unclosed `<think>` or ```tool block hides everything after it, because
 * its end has not arrived yet.
 *
 * @param raw - Raw streamed content.
 * @param hideToolBlocks - Also hide fenced ```tool blocks (JSON tool mode).
 * @returns Text safe to show while streaming.
 */
export function visibleStreamText(raw: string, hideToolBlocks: boolean): string {
  let text = raw.replace(/<think>[\s\S]*?<\/think>/g, '');
  const openThink = text.indexOf('<think>');
  if (openThink !== -1) {
    text = text.slice(0, openThink);
  } else {
    // Some servers drop the opening tag and only send the closing one.
    const close = text.indexOf('</think>');
    if (close !== -1) {
      text = text.slice(close + '</think>'.length);
    }
  }
  if (hideToolBlocks) {
    text = text.replace(/```tool\s*\n[\s\S]*?```/g, '');
    const openTool = text.indexOf('```tool');
    if (openTool !== -1) {
      text = text.slice(0, openTool);
    }
  }
  return text.replace(/^\s+/, '');
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((part: unknown) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('');
  }
  return '';
}

function hasText(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
