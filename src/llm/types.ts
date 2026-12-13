import type { ChatMessage, RawAssistantContent, ToolCall } from '../types';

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
}

/** Why the model stopped. */
export type StopKind = 'end' | 'tool_use' | 'max_tokens' | 'refusal' | 'other';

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
}

/** A configured model endpoint that can answer requests. */
export interface LlmProvider {
  /**
   * Sends one request and waits for the complete answer.
   *
   * @param request - System prompt, history and tools.
   * @returns The model's answer.
   * @throws {LlmError} With a user-facing German message on any failure.
   */
  complete(request: LlmRequest): Promise<LlmResult>;
}

/** Error with a message that can be shown to the user as-is. */
export class LlmError extends Error {
  /**
   * @param message - User-facing (German) message.
   * @param cause - Underlying error, logged to the console.
   */
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'LlmError';
  }
}
