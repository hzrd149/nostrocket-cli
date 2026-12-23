/** Encode one JSON message as an NDJSON line. */
export function encodeLine(message: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(message) + "\n");
}

/** Split a byte stream into parsed JSON lines. Blank lines are skipped; a malformed line yields `undefined`. */
export async function* readLines(readable: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of readable) {
    buffer += decoder.decode(chunk, { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) yield parse(line);
    }
  }
  const rest = (buffer + decoder.decode()).trim();
  if (rest) yield parse(rest);
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

/** Most bytes (as many as a large answer) that wait for a peer that does not read. */
export const MAX_UNREAD = 16 * 1024 * 1024;

/** Serializes writes to one connection so concurrent responses and stream events never interleave. */
export class LineWriter {
  #tail: Promise<void> = Promise.resolve();
  #closed = false;
  #unread = 0;

  /** `overflow` is called once, when more than {@link MAX_UNREAD} waits; nothing is written after that. */
  constructor(
    private readonly writer: WritableStreamDefaultWriter<Uint8Array>,
    private readonly overflow: () => void = () => {},
  ) {}

  /** Queue one message; resolves when written. Writes after close are dropped. */
  write(message: unknown): Promise<void> {
    if (this.#closed) return this.#tail;
    // Measured before adding this message, so that one answer of any size can be sent.
    if (this.#unread > MAX_UNREAD) {
      this.#closed = true;
      this.overflow();
      return this.#tail;
    }
    const bytes = encodeLine(message);
    this.#unread += bytes.length;
    this.#tail = this.#tail.then(async () => {
      if (this.#closed) return;
      try {
        await this.writer.write(bytes);
        this.#unread -= bytes.length;
      } catch {
        this.#closed = true;
      }
    });
    return this.#tail;
  }

  /** Stop accepting writes and release the underlying writer. */
  async close(): Promise<void> {
    await this.#tail;
    if (this.#closed) return;
    this.#closed = true;
    await this.writer.close().catch(() => {});
  }
}
