import type { CallStats, ChatMessage } from '../types';

/** Combined figures of the model calls behind one answer. */
export interface StatsSummary {
  /** Number of model calls. */
  calls: number;
  /** Prompt tokens of all calls, or `null` if no call reported them. */
  inputTokens: number | null;
  /** Prompt tokens served from the cache, or `null` if not reported. */
  cachedTokens: number | null;
  /** Generated tokens, or `null` if not reported. */
  outputTokens: number | null;
  /** Average output speed in tokens per second (weighted by generation time). */
  tokensPerSecond: number | null;
  /** Total prompt processing time in milliseconds. */
  prefillMs: number | null;
  /** Share of prompt tokens served from the cache (0–1). */
  cacheRatio: number | null;
  /** Total wall-clock time of all calls in milliseconds. */
  durationMs: number;
}

/**
 * Combines the statistics of several model calls (an answer usually needs a
 * few: read the note, comment, then reply).
 *
 * @param calls - Statistics of each call.
 * @returns The combined figures.
 */
export function summarizeStats(calls: readonly CallStats[]): StatsSummary {
  const sum = (pick: (stats: CallStats) => number | null): number | null => {
    let total: number | null = null;
    for (const stats of calls) {
      const value = pick(stats);
      if (value !== null && Number.isFinite(value)) {
        total = (total ?? 0) + value;
      }
    }
    return total;
  };
  const inputTokens = sum((s) => s.inputTokens);
  const cachedTokens = sum((s) => s.cachedTokens);
  const outputTokens = sum((s) => s.outputTokens);
  const prefillMs = sum((s) => s.prefillMs);

  // Speed: tokens over time of the calls that report both, so short tool-call
  // turns do not distort the average.
  let timedTokens = 0;
  let timedMs = 0;
  const speeds: number[] = [];
  for (const stats of calls) {
    if (stats.outputTokens !== null && stats.generationMs !== null && stats.generationMs > 0 && stats.outputTokens > 1) {
      timedTokens += stats.outputTokens;
      timedMs += stats.generationMs;
    }
    if (stats.tokensPerSecond !== null) {
      speeds.push(stats.tokensPerSecond);
    }
  }
  let tokensPerSecond: number | null = null;
  if (timedMs > 0) {
    tokensPerSecond = timedTokens / (timedMs / 1000);
  } else if (speeds.length > 0) {
    tokensPerSecond = speeds.reduce((a, b) => a + b, 0) / speeds.length;
  }

  return {
    calls: calls.length,
    inputTokens,
    cachedTokens,
    outputTokens,
    tokensPerSecond: tokensPerSecond !== null ? Math.round(tokensPerSecond * 10) / 10 : null,
    prefillMs,
    cacheRatio: inputTokens && cachedTokens !== null ? Math.min(1, cachedTokens / inputTokens) : null,
    durationMs: calls.reduce((total, stats) => total + stats.durationMs, 0),
  };
}

/**
 * Assigns model calls to the answers shown in the chat: every assistant
 * message with visible text gets the statistics of all calls since the
 * previous visible answer (including tool-only turns in between).
 *
 * @param messages - Chat history.
 * @returns Statistics per id of a visible assistant message.
 */
export function statsByAnswer(messages: readonly ChatMessage[]): Map<string, CallStats[]> {
  const result = new Map<string, CallStats[]>();
  let pending: CallStats[] = [];
  for (const message of messages) {
    if (message.role === 'user') {
      pending = [];
      continue;
    }
    if (message.role !== 'assistant') {
      continue;
    }
    if (message.stats) {
      pending.push(message.stats);
    }
    if (message.text.trim()) {
      result.set(message.id, pending);
      pending = [];
    }
  }
  return result;
}
