import { CONTINUE_AFTER_SUMMARY, lastSummaryIndex, summaryIntro } from '../core/compaction';
import type { ChatMessage, RawAssistantContent, SummaryMessage, ToolCall } from '../types';

/** Provider-neutral conversation turn. */
export type Turn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[]; raw?: RawAssistantContent }
  | { role: 'tool'; toolCallId: string; name: string; content: string; isError: boolean };

/** Options for {@link buildTurns}. */
export interface BuildTurnsOptions {
  /**
   * Replace older copies of a note with a short placeholder when a newer copy
   * follows. Saves context for small local models. Must stay off for
   * providers that require an append-only history (Anthropic with thinking).
   */
  pruneStaleNotes: boolean;
  /** The session's path-to-handle map, used to find embedded notes by handle. */
  handles: Record<string, string>;
}

/**
 * Converts the session history into model turns: drops UI-only entries,
 * merges the plugin context into user messages and guarantees that every
 * tool call is answered (an aborted run may have left calls without results).
 * When the conversation was compacted, only the entries after the latest
 * summary are used and the summary opens the first user turn.
 *
 * @param fullHistory - Session messages in order.
 * @param options - Conversion options.
 * @returns Turns ready for a provider-specific encoder.
 */
export function buildTurns(fullHistory: ChatMessage[], options: BuildTurnsOptions): Turn[] {
  const summaryIndex = lastSummaryIndex(fullHistory);
  const summary = summaryIndex >= 0 ? (fullHistory[summaryIndex] as SummaryMessage) : null;
  const history = summary ? fullHistory.slice(summaryIndex + 1) : fullHistory;
  const latestCopy = options.pruneStaleNotes ? latestFullCopyIndex(history, options.handles) : new Map<string, number>();
  const turns: Turn[] = [];
  const answered = new Set<string>();
  for (const message of history) {
    if (message.role === 'tool') {
      answered.add(message.toolCallId);
    }
  }

  history.forEach((message, index) => {
    switch (message.role) {
      case 'user': {
        let context = message.context;
        if (options.pruneStaleNotes) {
          for (const path of message.embeddedPaths) {
            const handle = options.handles[path];
            if (handle && (latestCopy.get(path) ?? index) > index) {
              const pattern = new RegExp(`<note handle="${handle}"[\\s\\S]*?</note>`, 'g');
              context = context.replace(pattern, staleNotice(handle));
            }
          }
        }
        const text = context ? `${context}\n\n${message.text}` : message.text;
        turns.push({ role: 'user', text });
        break;
      }
      case 'assistant': {
        turns.push({ role: 'assistant', text: message.text, toolCalls: message.toolCalls, raw: message.raw });
        for (const call of message.toolCalls) {
          if (!answered.has(call.id)) {
            // Answered right away so the provider never sees a dangling call.
            turns.push({ role: 'tool', toolCallId: call.id, name: call.name, content: 'Cancelled: the run was stopped before this tool ran.', isError: true });
            answered.add(call.id);
          }
        }
        break;
      }
      case 'tool': {
        let content = message.content;
        if (options.pruneStaleNotes && message.embeddedPath && (latestCopy.get(message.embeddedPath) ?? index) > index) {
          const handle = /<(?:note|outline|search) handle="([^"]+)"/.exec(content)?.[1] ?? '?';
          content = staleNotice(handle);
        }
        turns.push({ role: 'tool', toolCallId: message.toolCallId, name: message.name, content, isError: message.isError });
        break;
      }
      default:
        break;
    }
  });
  if (summary) {
    const intro = summaryIntro(summary.text);
    const first = turns[0];
    if (first?.role === 'user') {
      turns[0] = { role: 'user', text: `${intro}\n\n${first.text}` };
    } else {
      turns.unshift({ role: 'user', text: `${intro}\n\n${CONTINUE_AFTER_SUMMARY}` });
    }
  }
  return reorderToolResults(turns);
}

function staleNotice(handle: string): string {
  return `[Older copy of note ${handle} omitted to save space; a newer version appears later in the conversation.]`;
}

/**
 * Index of the latest complete copy of each note. Outlines and copies of a
 * single section or range do not count: they must not make an earlier full
 * copy look outdated.
 */
function latestFullCopyIndex(history: ChatMessage[], handles: Record<string, string>): Map<string, number> {
  const latest = new Map<string, number>();
  history.forEach((message, index) => {
    if (message.role === 'tool' && message.embeddedPath && isFullCopy(message.content, handles[message.embeddedPath])) {
      latest.set(message.embeddedPath, index);
    } else if (message.role === 'user') {
      for (const path of message.embeddedPaths) {
        if (isFullCopy(message.context, handles[path])) {
          latest.set(path, index);
        }
      }
    }
  });
  return latest;
}

function isFullCopy(text: string, handle: string | undefined): boolean {
  if (!handle) {
    return false;
  }
  return new RegExp(`<note handle="${handle}"(?![^>]*\\s(?:section|range)=)[^>]*>`).test(text);
}

/**
 * Tool results must directly follow the assistant turn that requested them.
 * Moves any results that got separated (e.g. by a synthetic cancellation) back
 * behind their assistant turn and drops results without a matching call.
 */
function reorderToolResults(turns: Turn[]): Turn[] {
  const results = new Map<string, Turn>();
  for (const turn of turns) {
    if (turn.role === 'tool' && !results.has(turn.toolCallId)) {
      results.set(turn.toolCallId, turn);
    }
  }
  const ordered: Turn[] = [];
  for (const turn of turns) {
    if (turn.role === 'tool') {
      continue;
    }
    ordered.push(turn);
    if (turn.role === 'assistant') {
      for (const call of turn.toolCalls) {
        const result = results.get(call.id);
        if (result) {
          ordered.push(result);
        }
      }
    }
  }
  return ordered;
}

/**
 * A ```tool block at the very end of the text (only whitespace after it). The
 * body may not contain a line starting with a fence, so the match cannot
 * swallow an earlier block and the text between.
 */
const TRAILING_TOOL_BLOCK = /(?:^|\n)[ \t]*```tool[ \t]*\r?\n((?:(?!\n[ \t]*```)[\s\S])*?)\r?\n?[ \t]*```[ \t]*\s*$/;

/**
 * Extracts tool calls written as fenced ```tool blocks (JSON tool mode for
 * models without native tool calling). Only blocks at the end of the reply
 * count, as the protocol asks: a block quoted in the middle of an answer
 * (for example from a note or a web page) is never executed.
 *
 * @param text - Raw model output.
 * @param makeId - Generates ids for the parsed calls.
 * @returns The text without the trailing tool blocks plus the parsed calls.
 */
export function parseJsonToolCalls(text: string, makeId: () => string): { text: string; toolCalls: ToolCall[] } {
  const bodies: string[] = [];
  let rest = text;
  for (let match = TRAILING_TOOL_BLOCK.exec(rest); match; match = TRAILING_TOOL_BLOCK.exec(rest)) {
    bodies.unshift(match[1]);
    rest = rest.slice(0, match.index);
  }
  const toolCalls: ToolCall[] = bodies.map((body) => {
    try {
      const parsed: unknown = JSON.parse(body.trim());
      if (typeof parsed === 'object' && parsed !== null && typeof (parsed as { name?: unknown }).name === 'string') {
        const call = parsed as { name: string; arguments?: unknown };
        const args = typeof call.arguments === 'object' && call.arguments !== null ? (call.arguments as Record<string, unknown>) : {};
        return { id: makeId(), name: call.name, arguments: args };
      }
    } catch {
      // Reported to the model as an invalid call below.
    }
    return { id: makeId(), name: 'invalid_tool_call', arguments: { raw: body.trim() } };
  });
  return { text: rest.trim(), toolCalls };
}

/**
 * Instructions appended to the system prompt in JSON tool mode.
 *
 * @param tools - The tools to describe.
 * @returns English protocol description including every tool's schema.
 */
export function jsonToolProtocol(tools: Array<{ name: string; description: string; parameters: unknown }>): string {
  const list = tools.map((tool) => `- ${tool.name}: ${tool.description}\n  arguments schema: ${JSON.stringify(tool.parameters)}`).join('\n');
  return [
    '## Tool protocol',
    'You can call tools. To call one, reply with a fenced block and nothing after it:',
    '```tool',
    '{"name": "read_note", "arguments": {"note": "n1"}}',
    '```',
    'Call at most one tool per reply. The result arrives in the next user message starting with "TOOL RESULT". When you are done, answer normally without a tool block.',
    '',
    'Available tools:',
    list,
  ].join('\n');
}

/**
 * Removes `<think>…</think>` sections some local reasoning models put into their visible output.
 *
 * @param text - Model output.
 * @returns Text without reasoning sections.
 */
export function stripThinking(text: string): string {
  let result = text.replace(/<think>[\s\S]*?<\/think>/g, '');
  // Some models omit the opening tag: then the reasoning ends with a "</think>" line. A "</think>"
  // inside a sentence or after a code fence is part of the answer and must not cut it.
  const orphan = /^[ \t]*<\/think>[ \t]*$/m.exec(result);
  if (orphan && !result.slice(0, orphan.index).includes('```')) {
    result = result.slice(orphan.index + orphan[0].length);
  }
  return result.trim();
}
