/**
 * Helpers for compacting a conversation that no longer fits the model's
 * context window: the model summarizes the history, and the summary replaces
 * everything before it in later requests. No Obsidian dependency.
 */
import type { ChatMessage } from '../types';

/**
 * Request appended to the conversation to obtain the summary. It is sent as
 * the last user message, so the request shares its prefix with the previous
 * one and the provider can serve the history from its prompt cache.
 */
export const COMPACTION_REQUEST = `[Request from the plugin, not from the user] This conversation has grown too long for the context window. Write a summary that will replace everything above, so that you can continue seamlessly with only the summary. Do not call any tools.

Include, where present:
1. The user's goals and requests, the latest one in detail, and every preference or instruction they gave (style, language, things to avoid).
2. What you did: comments, pings, suggestions and edits with their labels (c1, p1, s1, e1, ...) and what the user decided about them.
3. Findings and answers that still matter, including web sources with their URLs.
4. Which notes (by handle) and which of their sections you had read, and what you learned from them that matters for the task.
5. Open questions, unfinished steps and what you were about to do next.

Do not copy note text beyond short quotes: the notes stay available through read_note. Write compact bullet points in the language of the conversation, at most about 600 words. Reply with the summary only.`;

/** Sent instead of a user message when the summary replaced the history in the middle of a task. */
export const CONTINUE_AFTER_SUMMARY = 'Continue the current task from where the summary leaves off.';

const NOTE_BLOCK = /<note [^>]*>[\s\S]*?<\/note>/g;
const HAS_NOTE = /<note [^>]*>/;
const LONG_TOOL_RESULT = 3000;

/**
 * Wraps a summary for the model as the start of the remaining conversation.
 *
 * @param summary - The summary the model wrote.
 * @returns Text placed in front of the first user turn after the summary.
 */
export function summaryIntro(summary: string): string {
  return [
    '<conversation_summary>',
    summary.trim(),
    '</conversation_summary>',
    'The earlier part of this conversation was replaced by the summary above to save context. Note contents you read before are no longer in the context: read them again if you need them.',
  ].join('\n');
}

/**
 * Finds the latest summary in a history.
 *
 * @param messages - Chat history.
 * @returns Index of the last summary message, or -1 if there is none.
 */
export function lastSummaryIndex(messages: readonly ChatMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'summary') {
      return i;
    }
  }
  return -1;
}

/**
 * Tells whether a server error says the request did not fit the context window.
 *
 * @param text - Error message or response body.
 * @returns `true` for context overflow errors of llama.cpp, OpenAI-compatible servers and Anthropic.
 */
export function looksLikeContextOverflow(text: string): boolean {
  return /exceed\w*[^.\n]{0,40}context|context[^.\n]{0,40}(?:exceed|overflow|too long|too large|limit|maximum)|maximum context length|context_length_exceeded|prompt is too long|too many tokens|input is too long/i.test(
    text,
  );
}

/**
 * Copies a history with the bulky parts removed, for a summary request that
 * must fit after the full history did not: note contents are replaced by a
 * placeholder, long tool results are cut and raw provider blocks dropped.
 * The originals stay untouched.
 *
 * @param messages - Chat history.
 * @returns A slimmer copy.
 */
export function slimHistory(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message): ChatMessage => {
    switch (message.role) {
      case 'user':
        return HAS_NOTE.test(message.context) ? { ...message, context: message.context.replace(NOTE_BLOCK, '[note content omitted]') } : message;
      case 'tool':
        if (message.embeddedPath) {
          return { ...message, content: `${message.content.split('\n')[0]}\n[note content omitted]` };
        }
        if (message.content.length > LONG_TOOL_RESULT) {
          return { ...message, content: `${message.content.slice(0, LONG_TOOL_RESULT / 2)}\n[${message.content.length - LONG_TOOL_RESULT / 2} more characters omitted]` };
        }
        return message;
      case 'assistant':
        return message.raw ? { ...message, raw: undefined } : message;
      default:
        return message;
    }
  });
}
