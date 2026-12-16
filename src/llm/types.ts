import type { ModelInfo } from '../core/models';
import type { CallStats, ChatMessage, EffortSetting, RawAssistantContent, ResearchItem, ToolCall } from '../types';

/** JSON-schema description of a tool the model may call. */
export interface ToolSpec {
  /** Tool name. */
  name: string;
  /** When and how to use the tool (shown to the model). */
  description: string;
  /** JSON schema of the arguments object. */
  parameters: {
    type: 'object';
    properties: Record<string, unknown>;
    required: string[];
    additionalProperties?: boolean;
  };
}

/** Receives an answer while it is being generated. */
export interface StreamSink {
  /**
   * New visible text arrived.
   *
   * @param snapshot - All visible text of the answer so far.
   */
  text(snapshot: string): void;
  /** The model is reasoning before it answers. */
  thinking(): void;
  /**
   * The model started writing a tool call.
   *
   * @param name - Tool name.
   */
  tool(name: string): void;
  /**
   * The provider ran server-side research steps (Anthropic web tools).
   *
   * @param items - All steps of the answer so far.
   */
  research(items: ResearchItem[]): void;
}

/** One request to a model. */
export interface LlmRequest {
  /** Stable system prompt. */
  system: string;
  /** Session history; providers convert it to their own format. */
  history: ChatMessage[];
  /** Tools available in this turn. */
  tools: ToolSpec[];
  /** Current history epoch of the session (see {@link RawAssistantContent.epoch}). */
  epoch: number;
  /** The session's path-to-handle map. */
  handles: Record<string, string>;
  /** Stream the answer into this sink, if given and the profile allows it. */
  sink?: StreamSink;
  /** Cancels the request. */
  signal?: AbortSignal;
  /** Offer the provider's own server-side web tools (Anthropic only). */
  nativeWeb?: boolean;
  /** Container id from an earlier call of the same run (Anthropic web tools with dynamic filtering). */
  container?: string;
  /** Reasoning effort of this chat; overrides the profile's default. */
  effort?: EffortSetting;
}

/** Why the model stopped. `pause` means a server-side tool loop paused and the turn must be continued. */
export type StopKind = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause' | 'context' | 'other';

/** A model's answer in provider-neutral form. */
export interface LlmResult {
  /** Visible text. */
  text: string;
  /** Requested tool calls. */
  toolCalls: ToolCall[];
  /** Raw content for exact replay (Anthropic). */
  raw?: RawAssistantContent;
  /** Stop reason. */
  stop: StopKind;
  /** Extra detail for refusals. */
  stopDetail?: string;
  /** Token counts and timings. */
  stats: CallStats;
  /** Tokens in the context after this call, if the provider reported enough to know. */
  contextTokens: number | null;
  /** Server-side research steps (Anthropic web tools). */
  research?: ResearchItem[];
  /** Container the provider created for server-side tools, to pass on within the run. */
  container?: string;
  /** Id of the generation at the provider (OpenRouter `gen-â€¦`), for looking up its price later. */
  generationId?: string;
}

/** Price and upstream provider of a finished generation, looked up after the call. */
export interface GenerationInfo {
  /** US dollars, or `null` if not known (yet). */
  cost: number | null;
  /** Upstream provider that served it, or `null`. */
  provider: string | null;
}

/** A configured model endpoint that can answer requests. */
export interface LlmProvider {
  /**
   * Sends one request and waits for the complete answer, streaming it into
   * `request.sink` on the way when possible.
   *
   * @param request - System prompt, history, tools, sink and abort signal.
   * @returns The model's answer.
   * @throws {LlmError} With a user-facing message on any failure.
   * @throws {DOMException} `AbortError` when the request was cancelled.
   */
  complete(request: LlmRequest): Promise<LlmResult>;

  /**
   * Asks the server for the model's context window.
   *
   * @returns The window in tokens, or `null` if the server does not say.
   */
  contextWindow(): Promise<number | null>;

  /**
   * Lists the models the endpoint offers.
   *
   * @returns The models; empty if the endpoint has no model list.
   * @throws {LlmError} When the list cannot be loaded.
   */
  listModels(): Promise<ModelInfo[]>;

  /**
   * Looks up price and provider of a generation the response did not report
   * them for (OpenRouter's generation endpoint). Optional.
   *
   * @param id - The generation id from {@link LlmResult.generationId}.
   * @returns What the endpoint knows, or `null`.
   */
  generationInfo?(id: string): Promise<GenerationInfo | null>;
}

/** Machine-readable kind of an {@link LlmError}. `context_overflow`: the request did not fit the context window. */
export type LlmErrorCode = 'context_overflow';

/** Error with a message that can be shown to the user as-is. */
export class LlmError extends Error {
  /**
   * @param message - User-facing message in the UI language.
   * @param cause - Underlying error, logged to the console.
   * @param code - Kind of error the caller can react to, if known.
   */
  constructor(message: string, readonly cause?: unknown, readonly code?: LlmErrorCode) {
    super(message);
    this.name = 'LlmError';
  }
}

/**
 * Tells whether an error means the request was cancelled.
 *
 * @param error - Anything thrown.
 * @returns `true` for abort errors.
 */
export function isAbortError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const name = (error as { name?: unknown }).name;
  return name === 'AbortError' || name === 'APIUserAbortError';
}

/**
 * Builds call statistics from token counts and measured times.
 *
 * @param input - Counts reported by the provider and timestamps measured by the client.
 * @returns Normalized statistics.
 */
export function buildStats(input: {
  startedAt: number;
  firstTokenAt: number | null;
  endedAt: number;
  inputTokens: number | null;
  cachedTokens: number | null;
  cacheWriteTokens?: number | null;
  outputTokens: number | null;
  serverPrefillMs?: number | null;
  serverGenerationMs?: number | null;
  serverTokensPerSecond?: number | null;
  streamed: boolean;
}): CallStats {
  const ttft = input.firstTokenAt !== null ? input.firstTokenAt - input.startedAt : null;
  const prefillMs = input.serverPrefillMs ?? (input.streamed ? ttft : null);
  const measuredGeneration = input.firstTokenAt !== null ? Math.max(1, input.endedAt - input.firstTokenAt) : null;
  const generationMs = input.serverGenerationMs ?? (input.streamed ? measuredGeneration : null);
  let tokensPerSecond = input.serverTokensPerSecond ?? null;
  if (tokensPerSecond === null && input.outputTokens !== null && generationMs !== null && generationMs > 0 && input.outputTokens > 1) {
    tokensPerSecond = input.outputTokens / (generationMs / 1000);
  }
  return {
    inputTokens: input.inputTokens,
    cachedTokens: input.cachedTokens,
    cacheWriteTokens: input.cacheWriteTokens ?? null,
    outputTokens: input.outputTokens,
    prefillMs: prefillMs !== null && prefillMs !== undefined ? Math.max(0, Math.round(prefillMs)) : null,
    prefillSource: input.serverPrefillMs !== null && input.serverPrefillMs !== undefined ? 'server' : prefillMs !== null && prefillMs !== undefined ? 'ttft' : null,
    generationMs: generationMs !== null && generationMs !== undefined ? Math.round(generationMs) : null,
    tokensPerSecond: tokensPerSecond !== null ? Math.round(tokensPerSecond * 10) / 10 : null,
    durationMs: Math.max(0, input.endedAt - input.startedAt),
    streamed: input.streamed,
  };
}
