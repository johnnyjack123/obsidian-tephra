import { requestUrl } from 'obsidian';
import { newId } from '../core/session';
import type { ProviderProfile } from '../settings';
import type { ToolCall } from '../types';
import { buildTurns, jsonToolProtocol, parseJsonToolCalls, stripThinking, type Turn } from './history';
import { joinUrl } from './http';
import { LlmError, type LlmProvider, type LlmRequest, type LlmResult, type StopKind } from './types';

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

/**
 * Talks to any server with an OpenAI-compatible `/chat/completions` endpoint:
 * llama.cpp's `llama-server`, OpenRouter, LM Studio, Ollama, Strata and others.
 */
export class OpenAICompatibleProvider implements LlmProvider {
  /**
   * @param profile - Endpoint configuration.
   * @param apiKey - API key or `null` for servers without authentication.
   */
  constructor(private readonly profile: ProviderProfile, private readonly apiKey: string | null) {}

  /**
   * Sends one non-streaming chat completion request.
   *
   * @param request - System prompt, history and tools.
   * @returns The parsed answer.
   * @throws {LlmError} On network errors, HTTP errors or unreadable responses.
   */
  async complete(request: LlmRequest): Promise<LlmResult> {
    const jsonMode = this.profile.toolMode === 'json';
    const system = jsonMode && request.tools.length > 0 ? `${request.system}\n\n${jsonToolProtocol(request.tools)}` : request.system;
    const turns = buildTurns(request.history, { pruneStaleNotes: true, handles: request.handles });
    const messages: OpenAIMessage[] = [{ role: 'system', content: system }, ...encode(turns, jsonMode)];

    const body: Record<string, unknown> = { messages, max_tokens: this.profile.maxTokens, stream: false };
    if (this.profile.model.trim()) {
      body.model = this.profile.model.trim();
    }
    if (this.profile.temperature !== null) {
      body.temperature = this.profile.temperature;
    }
    if (!jsonMode && request.tools.length > 0) {
      body.tools = request.tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
      body.tool_choice = 'auto';
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    let status: number;
    let text: string;
    try {
      const response = await requestUrl({
        url: joinUrl(this.profile.baseUrl, '/chat/completions'),
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        throw: false,
      });
      status = response.status;
      text = response.text;
    } catch (error) {
      throw new LlmError(`Keine Verbindung zu ${this.profile.baseUrl}. Läuft der Server und stimmt die Adresse?`, error);
    }

    if (status >= 400) {
      throw new LlmError(describeHttpError(status, text), text);
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new LlmError('Die Antwort des Servers ist kein gültiges JSON.', error);
    }
    return parseResponse(json, jsonMode);
  }
}

function encode(turns: Turn[], jsonMode: boolean): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  for (const turn of turns) {
    if (turn.role === 'user') {
      out.push({ role: 'user', content: turn.text });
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
      out.push({ role: 'user', content: `TOOL RESULT for ${turn.name}${turn.isError ? ' (error)' : ''}:\n${turn.content}` });
    } else {
      out.push({ role: 'tool', tool_call_id: turn.toolCallId, content: turn.content });
    }
  }
  return out;
}

function parseResponse(json: unknown, jsonMode: boolean): LlmResult {
  const choice = (json as { choices?: Array<{ message?: { content?: unknown; tool_calls?: OpenAIToolCall[] }; finish_reason?: string }> }).choices?.[0];
  if (!choice?.message) {
    const errorMessage = (json as { error?: { message?: string } }).error?.message;
    throw new LlmError(errorMessage ? `Fehler vom Server: ${errorMessage}` : 'Die Antwort des Servers enthält keine Nachricht.');
  }
  const rawText = contentToText(choice.message.content);
  let text = stripThinking(rawText);
  let toolCalls: ToolCall[] = [];

  if (jsonMode) {
    const parsed = parseJsonToolCalls(text, () => newId('call'));
    text = parsed.text;
    toolCalls = parsed.toolCalls;
  } else {
    toolCalls = (choice.message.tool_calls ?? []).map((call) => {
      const name = call.function?.name ?? 'invalid_tool_call';
      const rawArgs = call.function?.arguments ?? '{}';
      let args: Record<string, unknown>;
      try {
        const parsed: unknown = rawArgs.trim() ? JSON.parse(rawArgs) : {};
        args = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : { __invalid: rawArgs };
      } catch {
        args = { __invalid: rawArgs };
      }
      return { id: call.id || newId('call'), name, arguments: args };
    });
  }

  const finish = choice.finish_reason ?? '';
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
  return { text, toolCalls, stop };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part: unknown) => (typeof part === 'object' && part !== null && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .join('');
  }
  return '';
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
      return `Zugriff verweigert (${status}). Ist der API-Schlüssel richtig hinterlegt?${suffix}`;
    case 404:
      return `Endpunkt oder Modell nicht gefunden (404). Prüfe Basis-URL und Modellnamen.${suffix}`;
    case 429:
      return `Zu viele Anfragen oder Kontingent erschöpft (429).${suffix}`;
    default:
      return `Der Server meldet einen Fehler (${status}).${suffix}`;
  }
}
