/** One server-sent event. */
export interface SseEvent {
  /** Value of the `event:` field, or `message` when absent. */
  event: string;
  /** Joined `data:` lines. */
  data: string;
}

/**
 * Incremental parser for a `text/event-stream` body. Feed it decoded text
 * chunks as they arrive; it returns the events that are complete so far.
 * Handles `\n`, `\r\n` and `\r` line endings and events split across chunks.
 */
export class SseParser {
  private buffer = '';
  private event = '';
  private data: string[] = [];

  /**
   * Adds a chunk of text and returns the events completed by it.
   *
   * @param chunk - Decoded text.
   * @returns Completed events in order.
   */
  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    let newline = this.nextLineBreak();
    while (newline !== null) {
      const line = this.buffer.slice(0, newline.index);
      this.buffer = this.buffer.slice(newline.index + newline.length);
      this.line(line, events);
      newline = this.nextLineBreak();
    }
    return events;
  }

  /**
   * Flushes a final event that was not terminated by an empty line.
   *
   * @returns The pending event, if any.
   */
  end(): SseEvent[] {
    const events: SseEvent[] = [];
    if (this.buffer.length > 0) {
      this.line(this.buffer, events);
      this.buffer = '';
    }
    this.line('', events);
    return events;
  }

  private nextLineBreak(): { index: number; length: number } | null {
    const match = /\r\n|\n|\r/.exec(this.buffer);
    if (!match) {
      return null;
    }
    // A lone \r at the very end may be the first half of \r\n: wait for more.
    if (match[0] === '\r' && match.index === this.buffer.length - 1) {
      return null;
    }
    return { index: match.index, length: match[0].length };
  }

  private line(line: string, events: SseEvent[]): void {
    if (line === '') {
      if (this.data.length > 0) {
        events.push({ event: this.event || 'message', data: this.data.join('\n') });
      }
      this.event = '';
      this.data = [];
      return;
    }
    if (line.startsWith(':')) {
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'data') {
      this.data.push(value);
    } else if (field === 'event') {
      this.event = value;
    }
  }
}

/**
 * Reads a streaming response body as server-sent events.
 *
 * @param body - The response body.
 * @param signal - Aborts reading.
 * @returns An async iterator over the events.
 */
export async function* readSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('The request was aborted.', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        yield event;
      }
    }
    for (const event of parser.push(decoder.decode())) {
      yield event;
    }
    for (const event of parser.end()) {
      yield event;
    }
  } finally {
    reader.releaseLock();
  }
}
